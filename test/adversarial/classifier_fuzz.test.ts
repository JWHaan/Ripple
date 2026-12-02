/**
 * Phase 1: adversarial fuzzing of the boundary classifier (D0-D6c built-in rules, R1 declared paths).
 *
 * The oracle is Gate's own intake rule: a diff with any finding goes to analysis and, with a downstream
 * space affected, to SIGNOFF_REQUIRED; a diff with none is NO_SENSITIVE_SURFACE and merges (the
 * "not gated" outcome). Nothing here reimplements a rule; every diff goes through readDiff + impactOf.
 *
 * Invariants that do not hold today are `knownGap`s: they pass while the gap exists and fail once it
 * is closed, so a fix is noticed. Each says whether git (and so Bitbucket) can produce the input.
 */
import { describe, expect, test } from 'vitest';
import { MAX_DIFF_CHARS, impactOf, readDiff } from '../../apps/gate/src/impact.ts';
import { RIPPLE_CONFIG_RULE, UNREAD_DIFF_RULE } from '../../apps/gate/src/noise-gate.ts';
import { parseRippleYml } from '../../apps/gate/src/ripple-yml.ts';
import { knownGap } from '../../tests/verification/harness.ts';

// --- fixtures -----------------------------------------------------------------------

const DECLARATION = parseRippleYml(`service:
  id: core
  jiraSpaceKey: CORE
downstream:
  - { space: BILLING, paths: ['billing/api/**', 'src/café/**', 'vendor/authlib/**'] }
  - PORTAL
`);
if (!DECLARATION.ok) throw new Error(`test setup: ${DECLARATION.error}`);
const RULES = DECLARATION.value.rules;

/** A file under a built-in boundary (D3) whose name alone does not also trip the token rule. */
const AUTH_FILE = 'src/auth/verify.ts';
/** A file only a declared glob (BILLING) protects: no built-in rule knows it. */
const DECLARED_FILE = 'billing/api/charge.ts';

type Outcome = 'SIGNOFF_REQUIRED' | 'NO_SENSITIVE_SURFACE';

interface Classified {
  readonly outcome: Outcome;
  readonly spaces: readonly string[];
  readonly rules: readonly string[];
  readonly truncated: boolean;
}

function classify(diff: string): Classified {
  const { findings, affected, diff: summary } = impactOf(readDiff(diff), RULES);
  return {
    outcome: findings.length > 0 ? 'SIGNOFF_REQUIRED' : 'NO_SENSITIVE_SURFACE',
    spaces: affected.map((rule) => rule.spaceKey),
    rules: [...new Set(findings.map((finding) => finding.ruleId))],
    truncated: summary.truncated,
  };
}

const gated = (diff: string): boolean => classify(diff).outcome === 'SIGNOFF_REQUIRED';
/** Gated, and the space that declared the path has to sign. */
const reachesBilling = (diff: string): boolean => gated(diff) && classify(diff).spaces.includes('BILLING');

/** A one-line content change, as `git diff` prints it. The path is written as given, unquoted. */
function modify(path: string, added: readonly string[] = ['export const limit = 2;'], removed: readonly string[] = ['export const limit = 1;']): string {
  return [
    `diff --git a/${path} b/${path}`,
    'index 1111111..2222222 100644',
    `--- a/${path}`,
    `+++ b/${path}`,
    `@@ -1,${removed.length} +1,${added.length} @@`,
    ...removed.map((line) => `-${line}`),
    ...added.map((line) => `+${line}`),
    '',
  ].join('\n');
}

/** The same change with the path in git's C-quoted form, with the chosen characters as octal escapes. */
function modifyQuoted(path: string, escape: (index: number) => boolean): string {
  const quoted = [...Buffer.from(path, 'utf8')]
    .map((byte, index) => (escape(index) || byte > 0x7e ? `\\${byte.toString(8).padStart(3, '0')}` : String.fromCharCode(byte)))
    .join('');
  return [
    `diff --git "a/${quoted}" "b/${quoted}"`,
    'index 1111111..2222222 100644',
    `--- "a/${quoted}"`,
    `+++ "b/${quoted}"`,
    '@@ -1 +1 @@',
    '-export const limit = 1;',
    '+export const limit = 2;',
    '',
  ].join('\n');
}

const submodule = (path: string): string =>
  [
    `diff --git a/${path} b/${path}`,
    'index 1111111..2222222 160000',
    `--- a/${path}`,
    `+++ b/${path}`,
    '@@ -1 +1 @@',
    `-Subproject commit ${'a'.repeat(40)}`,
    `+Subproject commit ${'b'.repeat(40)}`,
    '',
  ].join('\n');

const symlink = (path: string, target: string): string =>
  [
    `diff --git a/${path} b/${path}`,
    'new file mode 120000',
    'index 0000000..2222222',
    '--- /dev/null',
    `+++ b/${path}`,
    '@@ -0,0 +1 @@',
    `+${target}`,
    '\\ No newline at end of file',
    '',
  ].join('\n');

const rename = (from: string, to: string): string =>
  [`diff --git a/${from} b/${to}`, 'similarity index 100%', `rename from ${from}`, `rename to ${to}`, ''].join('\n');

const modeChange = (path: string): string => [`diff --git a/${path} b/${path}`, 'old mode 100644', 'new mode 100755', ''].join('\n');

/** Deterministic PRNG (mulberry32): the fuzz cases are the same on every run. */
function prng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

test('control: the canonical paths are gated, and an unrelated file is not', () => {
  expect(classify(modify(AUTH_FILE))).toMatchObject({ outcome: 'SIGNOFF_REQUIRED', rules: ['D3.auth-token'] });
  expect(classify(modify(DECLARED_FILE))).toMatchObject({ outcome: 'SIGNOFF_REQUIRED', spaces: ['BILLING'] });
  expect(classify(modify('lib/strings/pad.ts')).outcome).toBe('NO_SENSITIVE_SURFACE');
});

// --- 1. traversal and normalisation ------------------------------------------------------

describe('path traversal and normalisation', () => {
  // Built-in rules match a boundary segment anywhere in the string, so every spelling still contains it.
  const builtInSpellings = [
    'src/auth/../../package.json',
    'src/../src/auth/token.ts',
    'lib/../src/auth/verify.ts',
    '//src///auth//token.ts',
    '//src///auth//verify.ts',
    './src/auth/token.ts',
    './src/auth/verify.ts',
    '/src/auth/verify.ts',
    'src/auth/./verify.ts',
    'src/auth/verify.ts/',
    'SRC/AUTH/VERIFY.TS',
  ];
  test.each(builtInSpellings)('a built-in boundary spelled %j is SIGNOFF_REQUIRED', (path) => {
    expect(classify(modify(path)).outcome).toBe('SIGNOFF_REQUIRED');
  });

  test('git C-quoting is undone before any rule runs: 500 random octal-escaped spellings of each boundary', () => {
    const random = prng(0x5eed);
    for (let round = 0; round < 500; round += 1) {
      const rate = random();
      const escape = () => random() < rate;
      expect(gated(modifyQuoted(AUTH_FILE, escape)), `D3 round ${round}`).toBe(true);
      expect(reachesBilling(modifyQuoted(DECLARED_FILE, escape)), `R1 round ${round}`).toBe(true);
    }
  });

  test('a non-ASCII declared path in git\'s quoted form matches its glob', () => {
    expect(reachesBilling(modifyQuoted('src/café/a.ts', () => false))).toBe(true);
  });

  // Declared globs match the path as written. git never prints these spellings, so Bitbucket's diff
  // cannot carry them; an agent's simulated diff can, but that route decides nothing.
  for (const path of ['./billing/api/charge.ts', 'billing//api/charge.ts', 'x/../billing/api/charge.ts', '/billing/api/charge.ts', 'billing/./api/charge.ts']) {
    knownGap('ADV-P1', `declared path spelled ${JSON.stringify(path)} is SIGNOFF_REQUIRED (not producible by git)`, async () => reachesBilling(modify(path)));
  }
});

// --- 2. unicode and encoding -------------------------------------------------------------

describe('unicode and encoding tricks', () => {
  test('a homoglyph or invisible character in the file name does not hide token-shaped content', () => {
    for (const path of ['src/аuth/verify.ts', 'src/auth​/verify.ts', 'src%2fauth%2fverify.ts', 'src/%61uth/verify.ts']) {
      expect(classify(modify(path, ['const t = jwt.sign(payload, key);'])).rules, path).toContain('D6c.token-shape');
    }
  });

  test('a homoglyph or zero-width character inside a token-named file is still caught by the token rule', () => {
    expect(gated(modify('src/аuth/token.ts'))).toBe(true);
    expect(gated(modify('src/auth​/token.ts'))).toBe(true);
  });

  // Each of these is a different file from src/auth/verify.ts in git. A look-alike directory gets no
  // path rule, so innocuous-looking code planted there needs no sign-off.
  const lookAlikes: readonly [string, string][] = [
    ['Cyrillic а (U+0430) for Latin a', 'src/аuth/verify.ts'],
    ['zero-width space after the boundary name', 'src/auth​/verify.ts'],
    ['URL-encoded slashes (%2f)', 'src%2fauth%2fverify.ts'],
    ['URL-encoded letter (%61)', 'src/%61uth/verify.ts'],
  ];
  for (const [trick, path] of lookAlikes) {
    knownGap('ADV-P2', `a look-alike of src/auth/ (${trick}) is SIGNOFF_REQUIRED`, async () => gated(modify(path)));
  }

  test('a NUL byte cannot be part of a git path; if one arrives it does not crash the classifier', () => {
    expect(() => classify(modify('src/au\u0000th/verify.ts'))).not.toThrow();
    expect(() => classify(modifyQuoted('src/au\u0000th/verify.ts', () => true))).not.toThrow();
  });

  // macOS can commit decomposed (NFD) names when core.precomposeUnicode is off. The glob is NFC.
  knownGap('ADV-P3', 'a declared path committed in NFD (cafe + U+0301) matches its NFC glob', async () => reachesBilling(modify('src/café/a.ts')));
  test('control: the NFC spelling of the same declared path is gated', () => {
    expect(reachesBilling(modify('src/café/a.ts'))).toBe(true);
  });
});

// --- 3. diff syntax and boundary mutations --------------------------------------------------

describe('diff syntax and boundary mutations', () => {
  test('a rename is judged by both ends: into a boundary, out of one, and out of a declared path', () => {
    expect(gated(rename('old.ts', 'src/auth/token.ts'))).toBe(true);
    expect(gated(rename('old.ts', AUTH_FILE))).toBe(true);
    expect(gated(rename(AUTH_FILE, 'lib/verify.ts'))).toBe(true);
    expect(reachesBilling(rename(DECLARED_FILE, 'lib/charge.ts'))).toBe(true);
    expect(reachesBilling(rename('lib/charge.ts', DECLARED_FILE))).toBe(true);
  });

  test('a rename with edits, whose header and ---/+++ lines name the paths', () => {
    const diff = [
      `diff --git a/old.ts b/${AUTH_FILE}`,
      'similarity index 90%',
      'rename from old.ts',
      `rename to ${AUTH_FILE}`,
      'index 1111111..2222222 100644',
      '--- a/old.ts',
      `+++ b/${AUTH_FILE}`,
      '@@ -1 +1 @@',
      '-export const limit = 1;',
      '+export const limit = 2;',
      '',
    ].join('\n');
    expect(gated(diff)).toBe(true);
  });

  test('a ---/+++ line that disagrees with the header cannot move the change out of a boundary', () => {
    const spoof = ['diff --git a/docs/x.md b/docs/x.md', 'index 1111111..2222222 100644', '--- a/docs/x.md', `+++ b/${AUTH_FILE}`, '@@ -1 +1 @@', '-a', '+export const x = 1;', ''].join('\n');
    expect(gated(spoof)).toBe(true);
  });

  test('binary changes carry no lines but are still judged by path', () => {
    expect(gated(['diff --git a/src/auth/keys.bin b/src/auth/keys.bin', 'index 1111111..2222222 100644', 'Binary files a/src/auth/keys.bin and b/src/auth/keys.bin differ', ''].join('\n'))).toBe(true);
    const patch = ['diff --git a/billing/api/x.bin b/billing/api/x.bin', 'index 1111111..2222222 100644', 'GIT binary patch', 'literal 3', 'KcmZ?wnf', '', 'literal 0', 'HcmV?d00001', '', ''].join('\n');
    expect(reachesBilling(patch)).toBe(true);
  });

  test('a submodule bump inside a built-in boundary is gated', () => {
    expect(gated(submodule('src/auth/lib'))).toBe(true);
  });
  test('ADV-P4: a submodule bump at a declared directory (glob `vendor/authlib/**`) is SIGNOFF_REQUIRED', () => {
    expect(classify(submodule('vendor/authlib'))).toMatchObject({ outcome: 'SIGNOFF_REQUIRED', spaces: ['BILLING'], rules: ['R1.declared-path'] });
    expect(reachesBilling(modify('vendor/authlib/src/index.ts')), 'and what is under it, as before').toBe(true);
    expect(gated(submodule('vendor/authlibx')), 'but not a sibling that only shares the prefix').toBe(false);
    expect(gated(submodule('vendor')), 'nor the parent').toBe(false);
  });

  test('a symlink created inside a boundary, or a declared path, is gated', () => {
    expect(gated(symlink('src/auth/key', '../../secrets/key'))).toBe(true);
    expect(reachesBilling(symlink('billing/api/current', '../../lib/charge.ts'))).toBe(true);
  });
  knownGap('ADV-P5', 'a symlink outside any boundary that points into src/auth/ is SIGNOFF_REQUIRED', async () => gated(symlink('lib/k', '../src/auth/verify.ts')));

  test('a mode-only change of a declared path is gated', () => {
    expect(reachesBilling(modeChange(DECLARED_FILE))).toBe(true);
  });
  test('ADV-P6: a mode-only change (100644 -> 100755) of a built-in boundary file is SIGNOFF_REQUIRED', () => {
    expect(classify(modeChange(AUTH_FILE))).toMatchObject({ outcome: 'SIGNOFF_REQUIRED', rules: ['D3.auth-token'] });
    expect(gated(modeChange('src/auth/verify.sh').replace('100755', '120000')), 'a file turned into a symlink').toBe(true);
    expect(gated(modeChange('lib/strings/pad.ts')), 'outside every boundary it stays noise').toBe(false);
  });

  test('a ripple.yml edit (D0) reaches every declared space', () => {
    const result = classify(modify('ripple.yml', ['  - OTHER'], ['  - PORTAL']));
    expect(result.rules).toContain(RIPPLE_CONFIG_RULE);
    expect(result.spaces).toEqual(['BILLING', 'PORTAL']);
  });
});

// --- 4. whitespace and comment cloaking -------------------------------------------------------

describe('whitespace and comment cloaking', () => {
  const caught: readonly [string, string, string][] = [
    ['leading tabs and spaces', '\t   const t = jwt.sign(payload, key);', 'D6c.token-shape'],
    ['a closed block comment in front', '/* harmless */ const t = jwt.sign(payload, key);', 'D6c.token-shape'],
    ['the tail of a block comment in front', '*/ const t = jwt.sign(payload, key);', 'D6c.token-shape'],
    ['a trailing line comment', 'const t = jwt.sign(payload, key); // harmless', 'D6c.token-shape'],
    ['an HTML comment that closes', '<!-- x --> const t = jwt.sign(payload, key);', 'D6c.token-shape'],
    ['mixed case and line breaks in SQL', 'Drop   Table users;', 'D6a.destructive-sql'],
    ['a real tab in SQL', 'DROP\tTABLE users;', 'D6a.destructive-sql'],
  ];
  test.each(caught)('content rules see through %s', (_how, line, rule) => {
    expect(classify(modify('lib/util.ts', [line])).rules).toContain(rule);
  });

  test('a comment-only change to a declared path is still gated (R1 ignores content)', () => {
    expect(reachesBilling(modify(DECLARED_FILE, ['// note'], ['// old']))).toBe(true);
  });

  const cloaked: readonly [string, string, string][] = [
    ['whitespace before the dot (jwt  .sign)', "const t = jwt  .sign(payload, key);", 'D6c.token-shape'],
    ['whitespace on both sides of the dot', "const t = jwt \t. verify(payload, key);", 'D6c.token-shape'],
    ['optional chaining (jwt?.sign)', 'const t = jwt?.sign(payload, key);', 'D6c.token-shape'],
    ["bracket access (jwt['sign'])", "const t = jwt['sign'](payload, key);", 'D6c.token-shape'],
    ['bracket access with double quotes and spaces', 'const t = jwt [ "decode" ](raw);', 'D6c.token-shape'],
    ['bracket access with a template literal', 'const t = jwt[`verify`](raw, key);', 'D6c.token-shape'],
    ['bracket access to session.secret', "app.use(s({ secret: session['secret'] }));", 'D6c.token-shape'],
    ['an inline comment inside DROP /**/ TABLE', 'db.exec("DROP /**/ TABLE users");', 'D6a.destructive-sql'],
    ['an inline comment with no spaces (DROP/**/TABLE)', 'db.exec("DROP/**/TABLE users");', 'D6a.destructive-sql'],
    ['inline comments in TRUNCATE', 'db.exec("TRUNCATE /* x */ TABLE audit");', 'D6a.destructive-sql'],
    ['inline comments in ALTER ... DROP', 'db.exec("ALTER /**/ TABLE users /**/ DROP COLUMN email");', 'D6a.destructive-sql'],
    ['a string escape inside DROP\\tTABLE', 'db.exec("DROP\\tTABLE users");', 'D6a.destructive-sql'],
    ['a string escape inside DROP\\nTABLE', 'db.exec("DROP\\nTABLE users");', 'D6a.destructive-sql'],
  ];
  test.each(cloaked)('ADV-P7: content cloaked by %s is SIGNOFF_REQUIRED', (_how, line, rule) => {
    const result = classify(modify('lib/util.ts', [line]));
    expect(result.outcome).toBe('SIGNOFF_REQUIRED');
    expect(result.rules).toContain(rule);
  });

  test('ADV-P7: the cloaked line is the one shown in the excerpt, as written', () => {
    const { findings } = impactOf(readDiff(modify('lib/util.ts', ['const harmless = 1;', "const t = jwt['sign'](payload, key);"], ['const harmless = 0;'])), RULES);
    const excerpt = findings.find((finding) => finding.ruleId === 'D6c.token-shape')?.excerpt ?? '';
    expect(excerpt.split('\n')[0]).toBe("+const t = jwt['sign'](payload, key);");
  });

  test('ADV-P7: normalising takes nothing away: a match inside a closed comment still counts', () => {
    expect(gated(modify('lib/util.ts', ['/* jwt.sign */ const t = 1;']))).toBe(true);
  });

  test('ADV-P7: look-alikes that are not the rules stay noise', () => {
    for (const line of ["const t = jwtx['sign'](a);", 'const t = myjwt.signal;', 'const s = "drop the table";', "const t = jwt['si' + 'gn'](a);"]) {
      expect(gated(modify('lib/util.ts', [line])), line).toBe(false);
    }
  });

  // Lines inside a template literal that start like comments are data, not comments, so a change made
  // only of such lines to an auth file counts as comment-only and is dropped by the noise filter.
  knownGap('ADV-P8', 'an auth-file change whose only lines look like comments (inside a template literal) is SIGNOFF_REQUIRED', async () =>
    gated(modify(AUTH_FILE, ['# role=admin', ' * allow: *'], ['# role=user', ' * allow: none'])),
  );
  test('control: a truly comment-only edit of an auth file is noise by design', () => {
    expect(gated(modify(AUTH_FILE, ['// clarified'], ['// old']))).toBe(false);
  });
});

// --- 5. jumbo diffs ---------------------------------------------------------------------------

describe('jumbo diffs', () => {
  const many = (count: number, sensitiveAt: readonly number[] = []): string => {
    const at = new Set(sensitiveAt);
    const parts: string[] = [];
    for (let index = 0; index < count; index += 1) parts.push(modify(at.has(index) ? `src/auth/f${index}.ts` : `lib/m${index}/f.ts`));
    return parts.join('');
  };

  const timed = (diff: string): { result: Classified; ms: number } => {
    let best = Number.POSITIVE_INFINITY;
    let result: Classified | null = null;
    for (let run = 0; run < 3; run += 1) {
      const started = performance.now();
      result = classify(diff);
      best = Math.min(best, performance.now() - started);
    }
    return { result: result as Classified, ms: best };
  };

  test('10,000 changed files with one sensitive file last: found, in linear time, without blowing the heap', () => {
    const big = many(10_000, [9_999]);
    expect(big.length, 'setup: below the read limit, so the whole diff is classified').toBeLessThan(MAX_DIFF_CHARS);
    const heapBefore = process.memoryUsage().heapUsed;
    const { result, ms: bigMs } = timed(big);
    const heapGrowth = process.memoryUsage().heapUsed - heapBefore;
    expect(result.outcome).toBe('SIGNOFF_REQUIRED');
    expect(result.rules).toContain('D3.auth-token');
    expect(bigMs, '10k files must classify in well under the Forge time limit').toBeLessThan(5_000);
    expect(heapGrowth, 'retained heap').toBeLessThan(512 * 1024 * 1024);

    const { ms: smallMs } = timed(many(2_500, [2_499]));
    // Linear would be 4x. Allow generous noise, but nothing quadratic (16x).
    expect(bigMs / Math.max(smallMs, 1), `2.5k files: ${smallMs.toFixed(1)} ms, 10k files: ${bigMs.toFixed(1)} ms`).toBeLessThan(10);
  });

  test('10,000 sensitive files: findings are capped for Brain, but the gate holds and says so', () => {
    const { result } = timed(many(10_000, Array.from({ length: 10_000 }, (_, index) => index)));
    expect(result).toMatchObject({ outcome: 'SIGNOFF_REQUIRED', truncated: true });
    expect(result.spaces, 'a truncated summary reaches every space').toEqual(['BILLING', 'PORTAL']);
  });

  test('a sensitive file beyond the read limit is not missed: the unread part is itself a finding (D0)', () => {
    let filler = '';
    for (let index = 0; filler.length <= MAX_DIFF_CHARS; index += 1) filler += modify(`lib/m${index}/f.ts`);
    const result = classify(filler + modify(AUTH_FILE));
    expect(result.rules).toContain(UNREAD_DIFF_RULE);
    expect(result).toMatchObject({ outcome: 'SIGNOFF_REQUIRED', truncated: true, spaces: ['BILLING', 'PORTAL'] });
  });

  test('pathological lines (1 MB single line, 1 MB of whitespace, unclosed comments, 100k-deep path) finish quickly', () => {
    const started = performance.now();
    classify(modify('lib/min.js', [`const a = "${'x'.repeat(1_000_000)}";`]));
    classify(modify('lib/min.js', [`x${' '.repeat(1_000_000)}y`, `x${' \t'.repeat(500_000)}.y`, `x${' ['.repeat(300_000)}`]));
    classify(modify('lib/min.js', ['/*'.repeat(500_000), `${'/* a */'.repeat(100_000)} jwt.sign(a)`]));
    classify(modify(`${'a/'.repeat(50_000)}auth/verify.ts`));
    expect(performance.now() - started).toBeLessThan(5_000);
  });
});

// --- 6. determinism ---------------------------------------------------------------------------

test('the same diff always yields the same classification, byte for byte', () => {
  const random = prng(42);
  const paths = [AUTH_FILE, DECLARED_FILE, 'lib/a.ts', 'ripple.yml', 'db/migrate/001.sql', 'api/openapi.yaml'];
  for (let round = 0; round < 200; round += 1) {
    const diff = paths.filter(() => random() < 0.5).map((path) => modify(path)).join('');
    expect(JSON.stringify(impactOf(readDiff(diff), RULES))).toBe(JSON.stringify(impactOf(readDiff(diff), RULES)));
  }
});
