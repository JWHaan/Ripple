/**
 * What a change reaches: the one classification behind both a real evaluation (intake.ts) and a
 * simulated one (agent-routes.ts). Pure, so the same diff and declaration can only ever get the
 * same answer, whoever asks.
 *
 *   readDiff   the text alone: files and built-in findings (D0-D6)
 *   impactOf   plus a declaration: declared paths (R1), the spaces reached, and through which files
 */
import type { DiffSummary, SurfaceFinding } from '@ripple/contracts';
import { globMatches } from './glob.ts';
import { detectFindings, parseUnifiedDiff, RIPPLE_CONFIG_RULE, sortFindings, summaryOf, UNREAD_DIFF_RULE, type FileChange } from './noise-gate.ts';
import type { DownstreamRule } from './ripple-yml.ts';

/** Rule id of the finding a touched declared path adds. */
export const DECLARED_PATH_RULE = 'R1.declared-path';

/** Diffs larger than this are classified on their first N characters and marked truncated. */
export const MAX_DIFF_CHARS = 2_000_000;

/** Bounds on the files listed per space. They are for display: no decision reads them. */
export const MAX_TOUCHED_FILES = 20;
/** In UTF-8: the list is stored inside the analysis record, which has to fit into 240 KiB. */
export const MAX_TOUCHED_BYTES = 8_000;
export const MAX_TOUCHED_PATH_BYTES = 400;

/** Glob steps (pattern length times path length) one evaluation may take: a few seconds' worth. */
export const MAX_GLOB_STEPS = 80_000_000;

export interface DiffReading {
  readonly files: readonly FileChange[];
  readonly builtin: readonly SurfaceFinding[];
  /** The diff was too large to read in full. */
  readonly truncated: boolean;
}

export interface Impact {
  /** Every finding, built-in and declared, most severe first. Never capped. */
  readonly findings: readonly SurfaceFinding[];
  /** The bounded summary Brain receives. */
  readonly diff: DiffSummary;
  /** The declared spaces this change reaches, in declaration order. */
  readonly affected: readonly DownstreamRule[];
  /** Files that made each space affected, for display. A space with none to list is absent. */
  readonly touched: Readonly<Record<string, readonly string[]>>;
}

export function readDiff(text: string): DiffReading {
  const truncated = text.length > MAX_DIFF_CHARS;
  const files = parseUnifiedDiff(truncated ? text.slice(0, MAX_DIFF_CHARS) : text);
  return { files, builtin: detectFindings(files, truncated), truncated };
}

/** Both old and new names of every changed file: a rename is judged by both, and so is a docs or comment-only change. */
export function touchedPaths(files: readonly FileChange[]): string[] {
  const paths = new Set<string>();
  for (const file of files) {
    if (file.path !== '') paths.add(file.path);
    if (file.previousPath !== undefined && file.previousPath !== '') paths.add(file.previousPath);
  }
  return [...paths];
}

/** Which touched paths each path-scoped rule matches. Computed once: every question below is a lookup. */
type Matches = ReadonlyMap<DownstreamRule, ReadonlySet<string>>;

/** Null when it would take too long; the caller then treats every space as affected. */
function matchPaths(rules: readonly DownstreamRule[], paths: readonly string[]): Matches | null {
  const scoped = rules.flatMap((rule) => (rule.paths === null ? [] : [{ rule, globs: rule.paths }]));
  const patternSteps = scoped.reduce((sum, { globs }) => sum + globs.reduce((length, glob) => length + glob.tokens.length, 0), 0);
  if (patternSteps * paths.reduce((sum, path) => sum + path.length, 0) > MAX_GLOB_STEPS) return null;
  return new Map(scoped.map(({ rule, globs }) => [rule, new Set(paths.filter((path) => globs.some((glob) => globMatches(glob, path))))]));
}

/** One R1 finding per file that touches a declared path of any space that declares paths. */
function declaredPathFindings(files: readonly FileChange[], matches: Matches): SurfaceFinding[] {
  const findings: SurfaceFinding[] = [];
  for (const file of files) {
    const paths = [file.path, file.previousPath].filter((path): path is string => path !== undefined && path !== '');
    const names = [...matches].filter(([, matched]) => paths.some((path) => matched.has(path))).map(([rule]) => rule.spaceKey);
    if (names.length === 0) continue;
    const moved = file.previousPath !== undefined && file.previousPath !== file.path ? `${file.previousPath} → ` : '';
    findings.push({
      ruleId: DECLARED_PATH_RULE,
      kind: 'DECLARED_PATH',
      method: 'PATH_PATTERN',
      severity: 'HIGH',
      filePath: file.path,
      statement: `Declared path changed: ${moved}${file.path} is in the scope of ${names.join(', ')}`,
      excerpt: '',
      breaking: null,
    });
  }
  return findings;
}

const UNMATCHED: SurfaceFinding = {
  ruleId: UNREAD_DIFF_RULE,
  kind: 'CONFIG_CONTRACT',
  method: 'PATH_PATTERN',
  severity: 'CRITICAL',
  filePath: '(diff)',
  statement: 'The declared paths are too many and too complex to match against this diff, so every space is treated as affected',
  excerpt: '',
  breaking: null,
};

/**
 * Which declared spaces this change reaches. `everything` (an unread diff, a ripple.yml edit,
 * or a truncated summary) reaches all of them. Otherwise a space without paths is reached by any
 * built-in finding, and a space with paths by any touched path that matches.
 */
function affectedRules(rules: readonly DownstreamRule[], matches: Matches, sensitive: boolean, everything: boolean): DownstreamRule[] {
  if (everything) return [...rules];
  return rules.filter((rule) => (rule.paths === null ? sensitive : (matches.get(rule)?.size ?? 0) > 0));
}

/**
 * The files that made each affected space affected. Sorted, so the same change always lists the
 * same ones. The budget is spent one file per space at a time, so a space that comes
 * late in the declaration still has something to show.
 */
function touchedBySpace(affected: readonly DownstreamRule[], { files, builtin }: DiffReading, matches: Matches, everything: boolean): Record<string, string[]> {
  const changed = touchedPaths(files);
  const flagged = [...new Set(builtin.map((finding) => finding.filePath))];
  const lists = affected.map((rule) => {
    const causes = everything ? changed : rule.paths === null ? flagged : [...(matches.get(rule) ?? [])];
    const listable = causes.filter((path) => path !== '' && Buffer.byteLength(path) <= MAX_TOUCHED_PATH_BYTES);
    return { spaceKey: rule.spaceKey, paths: listable.sort().slice(0, MAX_TOUCHED_FILES) };
  });
  const touched: Record<string, string[]> = {};
  let budget = MAX_TOUCHED_BYTES;
  for (let rank = 0; rank < MAX_TOUCHED_FILES; rank += 1) {
    for (const { spaceKey, paths } of lists) {
      const path = paths[rank];
      if (path === undefined || Buffer.byteLength(path) > budget) continue;
      budget -= Buffer.byteLength(path);
      (touched[spaceKey] ??= []).push(path);
    }
  }
  return touched;
}

/** `rules` is empty when there is no usable declaration: findings still exist, but reach nobody. */
export function impactOf(reading: DiffReading, rules: readonly DownstreamRule[]): Impact {
  const { files, builtin, truncated } = reading;
  const matched = matchPaths(rules, touchedPaths(files));
  const matches: Matches = matched ?? new Map();
  const hasUnread = builtin.some((finding) => finding.ruleId === UNREAD_DIFF_RULE);
  const findings = sortFindings([...builtin, ...(matched === null && !hasUnread ? [UNMATCHED] : []), ...declaredPathFindings(files, matches)]);
  const diff = summaryOf(files, findings, truncated);
  // Computed from the complete findings, never from the capped list, so the cap cannot change who is affected.
  const everything = diff.truncated || findings.some((finding) => finding.ruleId === RIPPLE_CONFIG_RULE || finding.ruleId === UNREAD_DIFF_RULE);
  const affected = affectedRules(rules, matches, builtin.length > 0, everything);
  return { findings, diff, affected, touched: touchedBySpace(affected, reading, matches, everything) };
}
