/**
 * Stage 1 — deterministic noise gate. No network, no LLM, no randomness: the same diff
 * always yields the same DiffSummary.
 *
 * Detectors:
 *   D0  Ripple's own declaration, and diffs too large to read in full
 *   D1  schema / migration files        (path)
 *   D2  API contract specifications     (path)
 *   D3  auth, token and session code    (path)
 *   D4  config / environment contracts  (path)
 *   D5  shared library public surface   (path)
 *   D6  contract-level content signals  (changed lines, all files):
 *         D6a destructive SQL, D6b removed API contract elements, D6c token/claim shape
 *
 * A diff with zero findings has no blast radius and never leaves Gate.
 */
import {
  MAX_EXCERPT_CHARS,
  MAX_FINDINGS,
  type DiffSummary,
  type Severity,
  type SurfaceFinding,
  type SurfaceKind,
} from '@ripple/contracts';
import { CAPSULE_HARNESS_FILE, CAPSULE_HARNESS_RULE, isHarnessPath } from './capsule-gate.ts';

export interface FileChange {
  readonly path: string;
  /** Set when the file was renamed or copied: rules apply to where it came from as well. */
  readonly previousPath?: string;
  /** Changed in a way that carries no lines (pure rename, binary, mode change), so content rules cannot run. */
  readonly opaque?: boolean;
  readonly added: readonly string[];
  readonly removed: readonly string[];
}

const SEVERITY_RANK: Record<Severity, number> = { LOW: 0, MEDIUM: 1, HIGH: 2, CRITICAL: 3 };

const C_ESCAPES: Record<string, number> = { a: 7, b: 8, t: 9, n: 10, v: 11, f: 12, r: 13 };

/** Undoes git's C-style quoting, used for paths with non-ASCII or special characters. */
function unquotePath(raw: string): string {
  const quoted = /^"(.*)"$/.exec(raw)?.[1];
  if (quoted === undefined) return raw;
  const bytes: Buffer[] = [];
  for (const [token] of quoted.matchAll(/\\[0-7]{3}|\\.|[^\\]+/g)) {
    if (!token.startsWith('\\')) bytes.push(Buffer.from(token));
    else if (/^\\[0-7]{3}$/.test(token)) bytes.push(Buffer.from([parseInt(token.slice(1), 8)]));
    else bytes.push(Buffer.from([C_ESCAPES[token.slice(1)] ?? token.charCodeAt(1)]));
  }
  return Buffer.concat(bytes).toString('utf8');
}

/** Path from a `---` / `+++` line or one side of a `diff --git` header; null for /dev/null. */
function sidePath(raw: string): string | null {
  const path = unquotePath(raw.replace(/\t.*$/, '').trimEnd());
  return path === '/dev/null' ? null : path.replace(/^[ab]\//, '');
}

/**
 * Both paths of a `diff --git` header. ` b/` may also be part of a path, so the first one need not be
 * where they meet. Only a rename or a copy names two of them, and has lines of its own to say which:
 * everything else names one path twice, so they meet in the middle.
 */
function headerPaths(header: string): readonly [before: string, after: string] {
  const middle = (header.length - 1) / 2;
  const split = header[middle] === ' '
    ? ['', header.slice(0, middle), header.slice(middle + 1)]
    : /^("(?:\\.|[^"\\])*"|a\/.+?) ("(?:\\.|[^"\\])*"|b\/.+)$/.exec(header);
  return [sidePath(split?.[1] ?? '') ?? '', sidePath(split?.[2] ?? '') ?? ''];
}

/** Splits a unified diff into per-file added/removed lines. Binary hunks carry no lines. */
export function parseUnifiedDiff(diff: string): FileChange[] {
  const files: { path: string; previousPath?: string; opaque?: boolean; added: string[]; removed: string[] }[] = [];
  let current: (typeof files)[number] | null = null;
  // `---` / `+++` are file headers only before the first hunk; inside one they are content.
  let inHunk = false;
  for (const line of diff.split('\n')) {
    if (line.startsWith('diff --git ')) {
      const [before, after] = headerPaths(line.slice('diff --git '.length));
      current = { path: after || before, added: [], removed: [] };
      if (before !== '' && before !== current.path) current.previousPath = before;
      files.push(current);
      inHunk = false;
      continue;
    }
    if (current === null) continue;
    if (line.startsWith('@@')) {
      inHunk = true;
      continue;
    }
    if (!inHunk) {
      const named = /^(---|\+\+\+|rename from|rename to|copy from|copy to) (.+)$/.exec(line);
      if (named !== null) {
        // These lines name one path each, so they override the ambiguous `diff --git` header.
        const raw = named[2] ?? '';
        const marker = named[1] ?? '';
        const path = marker === '---' || marker === '+++' ? sidePath(raw) : unquotePath(raw);
        if (path !== null && path !== '') {
          if (marker === '+++' || marker.endsWith(' to')) current.path = path;
          else current.previousPath = path;
        }
        if (marker.startsWith('rename') || marker.startsWith('copy')) current.opaque = true;
        continue;
      }
      // A mode change (chmod +x, a file turned into a symlink) changes the file with or without lines to show.
      if (/^(Binary files .* differ|GIT binary patch|old mode \d+$|new mode \d+$)/.test(line)) current.opaque = true;
      continue;
    }
    if (line.startsWith('+')) current.added.push(line.slice(1));
    else if (line.startsWith('-')) current.removed.push(line.slice(1));
  }
  return files;
}

// --- noise filters ---------------------------------------------------------

const IGNORED_PATH = [
  /(^|\/)(__tests__|__mocks__|tests?|spec|specs|fixtures|testdata|docs?|examples?)\//i,
  /\.(test|spec)\.[a-z]+$/i,
  /_test\.(go|py|rb)$/i,
  /\.(md|mdx|txt|rst|snap|png|jpe?g|gif|svg|ico|lock)$/i,
  /(^|\/)(package-lock\.json|yarn\.lock|pnpm-lock\.yaml|CHANGELOG[^/]*|LICENSE[^/]*)$/i,
];

/**
 * Contract files stay sensitive under these directories: specifications are often published
 * from them, so "it is only documentation" does not hold for an OpenAPI or protobuf file.
 */
const DOC_DIRECTORY = /(^|\/)(?:(?:docs?|specs?|examples?)\/)+/gi;

function isIgnoredPath(path: string): boolean {
  if (RIPPLE_CONFIG_FILE.test(path) || isHarnessPath(path)) return false;
  const considered = CONTRACT_FILE.some((pattern) => pattern.test(path)) ? path.replace(DOC_DIRECTORY, '$1') : path;
  return IGNORED_PATH.some((pattern) => pattern.test(considered));
}

/**
 * Lines that are only a comment. A comment that closes and is followed by code is not one,
 * nor are `#field`, `#define`, `#[attr]`, `--i` or `*ptr = x`.
 */
const COMMENT_OR_BLANK =
  /^\s*($|\/\/|#($|[\s#!])|--($|[\s-])|\/\*(?!.*\*\/\s*\S)|\*($|\s|\/\s*$)(?!.*\*\/\s*\S)|<!--(?!.*-->\s*\S))/;

function isSubstantive(lines: readonly string[]): boolean {
  return lines.some((line) => !COMMENT_OR_BLANK.test(line));
}

// --- D1–D5: path detectors -------------------------------------------------

export const RIPPLE_CONFIG_RULE = 'D0.ripple-config';
/** A directory of that name counts too: it would stand in the declaration's place. */
const RIPPLE_CONFIG_FILE = /^ripple\.ya?ml(\/|$)/;
export const UNREAD_DIFF_RULE = 'D0.unread-diff';
/** D7: Reprobase's capsule harness. Defined with the capsule check, which is what it protects. */
export { CAPSULE_HARNESS_RULE };

interface PathRule {
  readonly id: string;
  readonly kind: SurfaceKind;
  readonly severity: Severity;
  readonly label: string;
  readonly patterns: readonly RegExp[];
}

const PATH_RULES: readonly PathRule[] = [
  {
    // Editing the declaration changes who must sign for every later PR, so the owners it
    // currently names (destination branch) have to agree to it.
    id: RIPPLE_CONFIG_RULE,
    kind: 'CONFIG_CONTRACT',
    severity: 'CRITICAL',
    label: 'Ripple downstream declaration',
    patterns: [RIPPLE_CONFIG_FILE],
  },
  {
    id: CAPSULE_HARNESS_RULE,
    kind: 'CONFIG_CONTRACT',
    severity: 'CRITICAL',
    label: 'Reprobase capsule harness',
    patterns: CAPSULE_HARNESS_FILE,
  },
  {
    id: 'D1.schema-migration',
    kind: 'SCHEMA_MIGRATION',
    severity: 'HIGH',
    label: 'Database schema or migration',
    patterns: [
      /(^|\/)(migrations?|db\/migrate|alembic\/versions|flyway|liquibase)\/.+/i,
      /(^|\/)schema\.(prisma|sql|rb|graphqls?)$/i,
      /\.sql$/i,
    ],
  },
  {
    id: 'D2.api-contract',
    kind: 'API_CONTRACT',
    severity: 'HIGH',
    label: 'API contract specification',
    patterns: [/(^|\/)[^/]*(openapi|swagger)[^/]*\.(ya?ml|json)$/i, /\.(graphql|gql|proto|avsc|thrift)$/i],
  },
  {
    id: 'D3.auth-token',
    kind: 'AUTH_TOKEN',
    severity: 'HIGH',
    label: 'Authentication, token or session code',
    patterns: [/(^|\/)(auth|authn|authz|oauth2?|sessions?|tokens?|jwt|security|identity)(\/|[._-])/i],
  },
  {
    id: 'D4.config-contract',
    kind: 'CONFIG_CONTRACT',
    severity: 'MEDIUM',
    label: 'Configuration or environment contract',
    patterns: [
      /(^|\/)\.env\.(example|sample|template|defaults)$/i,
      /(^|\/)config\/.+\.(json|ya?ml|toml)$/i,
      /(^|\/)(helm|charts)\/.+values[^/]*\.ya?ml$/i,
    ],
  },
  {
    id: 'D5.shared-library',
    kind: 'SHARED_LIBRARY',
    severity: 'MEDIUM',
    label: 'Shared library public surface',
    patterns: [
      /(^|\/)(shared|common|sdk|contracts|idl)\/.+\.[a-z]+$/i,
      /(^|\/)(libs?|packages)\/[^/]+\/(src\/)?index\.[a-z]+$/i,
    ],
  },
];

// --- D6: content detectors -------------------------------------------------

const DESTRUCTIVE_SQL =
  /\b(DROP\s+(TABLE|COLUMN|INDEX|CONSTRAINT)|ALTER\s+TABLE\s+\S+\s+(DROP|RENAME|ALTER\s+COLUMN)|RENAME\s+(TABLE|COLUMN)|TRUNCATE\s+TABLE)\b/i;

/** Lines that declare a contract element, with the element's identifier in group 1. */
const CONTRACT_ELEMENT: readonly RegExp[] = [
  /^\s{0,4}(\/[\w{}./-]+):\s*$/, // OpenAPI path
  /^\s*"(\/[\w{}./-]+)"\s*:/, // OpenAPI path (JSON)
  /^\s*rpc\s+(\w+)\s*\(/, // protobuf rpc
  /^\s*(?:repeated\s+|optional\s+|required\s+)?[\w.]+\s+(\w+)\s*=\s*\d+\s*[;[]/, // protobuf field
  /^\s*(\w+)\s*(?:\([^)]*\)\s*)?:\s*\[?\w+!?\]?!?\s*$/, // GraphQL field
];

const TOKEN_SHAPE =
  /\b(jwt\.(sign|verify|decode)|jsonwebtoken|jose\b|claims?\b|expiresIn|token_?type|access_?token|refresh_?token|audience\b|issuer\b|set-?cookie|session\.(cookie|secret)|signing_?key)/i;

/** Removes every closed block comment in one pass. Written out, so a line full of unclosed `/*` stays linear. */
function withoutBlockComments(line: string): string {
  let out = '';
  let from = 0;
  for (;;) {
    const open = line.indexOf('/*', from);
    if (open === -1) return out + line.slice(from);
    const close = line.indexOf('*/', open + 2);
    if (close === -1) return out + line.slice(from);
    out += `${line.slice(from, open)} `;
    from = close + 2;
  }
}

/**
 * The spelling the content rules (D6a, D6c) read: the same code with the cloaking taken out. Inline
 * block comments and the whitespace escapes of a string literal become spaces, `jwt  .sign` and
 * `jwt?.sign` become `jwt.sign`, and `jwt['sign']` becomes `jwt.sign`. Excerpts show the line as written.
 */
function contentForm(line: string): string {
  return withoutBlockComments(line)
    .replace(/\\[tnrfv]/g, ' ')
    // One space at most from here on, so no pattern below can rescan a run of whitespace.
    .replace(/\s+/g, ' ')
    .replace(/ ?\[ ?(['"`])([\w$-]+)\1 ?\]/g, '.$2')
    .replace(/ ?\??\. ?/g, '.');
}

/** A content rule holds for the line as written or for its content form, so normalising can only add matches. */
function matchesContent(pattern: RegExp, line: string): boolean {
  return pattern.test(line) || pattern.test(contentForm(line));
}

const CONTRACT_FILE = PATH_RULES.find((rule) => rule.kind === 'API_CONTRACT')?.patterns ?? [];

function removedContractElements(file: FileChange): string[] {
  const identify = (line: string): string | null => {
    for (const pattern of CONTRACT_ELEMENT) {
      const match = pattern.exec(line);
      if (match?.[1] !== undefined) return match[1];
    }
    return null;
  };
  const stillPresent = new Set(file.added.map(identify).filter((id): id is string => id !== null));
  const removed = file.removed.map(identify).filter((id): id is string => id !== null);
  return [...new Set(removed.filter((id) => !stillPresent.has(id)))];
}

// --- assembly --------------------------------------------------------------

/** Anything assigned to a secret-looking name, quoted or not, wherever it sits on the line. Starts at the telling part of the name: what precedes it stays anyway. */
const SECRET_ASSIGNMENT = /((?:key|secret|token|password|passwd|credential)[\w.-]*["'`\]]*\s*\??(?:=>|:=|[=:])\s*)(\S.*)$/i;
/** Values that are secrets whatever they are called. */
const SECRET_VALUES: readonly (readonly [RegExp, string])[] = [
  [/\b(bearer|basic)\s+[\w.~+/=-]{8,}/gi, '$1 <redacted>'],
  [/:\/\/[^\s/:@]*:[^\s/@]+@/g, '://<redacted>@'],
  [/\b(?:sk|pk|rk|ghp|gho|ghs|xox[abp]|glpat|ATATT|AKIA)[-_]?[\w-]{12,}/g, '<redacted>'],
  [/\beyJ[\w-]{8,}\.[\w-]+(?:\.[\w-]*)?/g, '<redacted>'],
  [/^\s*[A-Za-z0-9+/=]{40,}\s*$/, '<redacted>'],
];
/** Only the start of a line can reach an excerpt; bounds regex work on minified files. */
const MAX_EXCERPT_LINE = 1000;

function redact(line: string): string {
  const masked = line.slice(0, MAX_EXCERPT_LINE).replace(SECRET_ASSIGNMENT, '$1<redacted>');
  return SECRET_VALUES.reduce((text, [pattern, replacement]) => text.replace(pattern, replacement), masked);
}

function excerptOf(file: FileChange, prefer: RegExp | null): string {
  const tag = (sign: string, lines: readonly string[]) => lines.map((line) => ({ sign, line }));
  const all = [...tag('-', file.removed), ...tag('+', file.added)];
  const preferred = (line: string): boolean => prefer !== null && matchesContent(prefer, line);
  const chosen = prefer === null ? all : [...all.filter((l) => preferred(l.line)), ...all.filter((l) => !preferred(l.line))];
  // No more lines than can show: each one costs.
  let text = '';
  for (const [index, { sign, line }] of chosen.entries()) {
    if (text.length > MAX_EXCERPT_CHARS) break;
    text += (index === 0 ? '' : '\n') + sign + redact(line);
  }
  return text.length <= MAX_EXCERPT_CHARS ? text : `${text.slice(0, MAX_EXCERPT_CHARS - 1)}…`;
}

function finding(
  file: FileChange,
  ruleId: string,
  kind: SurfaceKind,
  method: SurfaceFinding['method'],
  severity: Severity,
  statement: string,
  prefer: RegExp | null,
): SurfaceFinding {
  return { ruleId, kind, method, severity, filePath: file.path, statement, excerpt: excerptOf(file, prefer), breaking: null };
}

function detect(file: FileChange): SurfaceFinding[] {
  // A rename is judged by both ends, so moving a file cannot take it out of scope.
  const paths = [file.path, file.previousPath].filter((path) => path !== undefined && !isIgnoredPath(path)) as string[];
  if (paths.length === 0) return [];
  const changed = [...file.added, ...file.removed];
  const renamed = file.previousPath !== undefined && file.previousPath !== file.path;
  // What looks like a comment in code need not be one in YAML: a line of dashes breaks the declaration.
  // Nor in a pipeline: a `# ...` line inside a block scalar is a shell line that runs.
  const isDeclaration = RIPPLE_CONFIG_FILE.test(file.path) || paths.some(isHarnessPath);
  if (!isDeclaration && !isSubstantive(changed) && !renamed && file.opaque !== true) return [];

  const counts = `(+${file.added.length} −${file.removed.length})`;
  const findings: SurfaceFinding[] = [];

  for (const rule of PATH_RULES) {
    if (paths.some((path) => rule.patterns.some((pattern) => pattern.test(path)))) {
      findings.push(
        finding(file, rule.id, rule.kind, 'PATH_PATTERN', rule.severity, `${rule.label} changed: ${renamed ? `${file.previousPath} → ` : ''}${file.path} ${counts}`, null),
      );
    }
  }

  if (file.added.some((line) => !COMMENT_OR_BLANK.test(line) && matchesContent(DESTRUCTIVE_SQL, line))) {
    findings.push(
      finding(file, 'D6a.destructive-sql', 'SCHEMA_MIGRATION', 'CONTENT_PATTERN', 'CRITICAL',
        `Destructive schema statement added in ${file.path}`, DESTRUCTIVE_SQL),
    );
  }

  if (paths.some((path) => CONTRACT_FILE.some((pattern) => pattern.test(path)))) {
    const removed = removedContractElements(file);
    if (removed.length > 0) {
      const shown = removed.slice(0, 5).join(', ');
      const more = removed.length > 5 ? ` and ${removed.length - 5} more` : '';
      findings.push(
        finding(file, 'D6b.contract-element-removed', 'API_CONTRACT', 'CONTENT_PATTERN', 'CRITICAL',
          `Contract element(s) removed from ${file.path}: ${shown}${more}`, null),
      );
    }
  }

  if (changed.some((line) => !COMMENT_OR_BLANK.test(line) && matchesContent(TOKEN_SHAPE, line))) {
    findings.push(
      finding(file, 'D6c.token-shape', 'AUTH_TOKEN', 'CONTENT_PATTERN', 'HIGH',
        `Token, claim or session handling changed in ${file.path} ${counts}`, TOKEN_SHAPE),
    );
  }

  // One finding per (file, kind): keep the most severe.
  const strongest = new Map<SurfaceKind, SurfaceFinding>();
  for (const candidate of findings) {
    const existing = strongest.get(candidate.kind);
    if (existing === undefined || SEVERITY_RANK[candidate.severity] > SEVERITY_RANK[existing.severity]) {
      strongest.set(candidate.kind, candidate);
    }
  }
  return [...strongest.values()];
}

/** Every built-in finding, uncapped, most severe first. Callers that need the complete picture use this. */
export function detectFindings(files: readonly FileChange[], inputTruncated = false): SurfaceFinding[] {
  // Nothing can be said about the part that was not read, so it needs sign-off like a finding.
  const unread: SurfaceFinding[] = inputTruncated
    ? [finding({ path: '(diff)', added: [], removed: [] }, UNREAD_DIFF_RULE, 'CONFIG_CONTRACT', 'PATH_PATTERN', 'CRITICAL',
        'The diff is too large to classify in full; the unread part is treated as sensitive', null)]
    : [];
  return sortFindings([...unread, ...files.flatMap(detect)]);
}

export function sortFindings(findings: readonly SurfaceFinding[]): SurfaceFinding[] {
  return [...findings].sort((a, b) => SEVERITY_RANK[b.severity] - SEVERITY_RANK[a.severity] || a.filePath.localeCompare(b.filePath));
}

/**
 * A finding's path and statement are only displayed from here on. The contract allows 1000 characters;
 * this is less, because fifty findings have to fit into one stored value of 240 KiB.
 */
const MAX_TEXT = 300;

/** The bounded summary Brain receives. `findings` may be a superset of what is kept; the cap applies here only. */
export function summaryOf(files: readonly FileChange[], findings: readonly SurfaceFinding[], inputTruncated = false): DiffSummary {
  return {
    filesChanged: files.length,
    linesAdded: files.reduce((sum, file) => sum + file.added.length, 0),
    linesRemoved: files.reduce((sum, file) => sum + file.removed.length, 0),
    // Cut to what the contract allows: one very long path must not make the whole request undecodable.
    findings: findings.slice(0, MAX_FINDINGS).map((found) => ({ ...found, filePath: found.filePath.slice(0, MAX_TEXT), statement: found.statement.slice(0, MAX_TEXT) })),
    truncated: inputTruncated || findings.length > MAX_FINDINGS,
  };
}

export function classifyFiles(files: readonly FileChange[], inputTruncated = false): DiffSummary {
  return summaryOf(files, detectFindings(files, inputTruncated), inputTruncated);
}

export function classifyDiff(diff: string, inputTruncated = false): DiffSummary {
  return classifyFiles(parseUnifiedDiff(diff), inputTruncated);
}
