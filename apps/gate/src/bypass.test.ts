/** Regressions: ways a pull request could once pass the gate without the sign-offs it needed. */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { GATE_ROUTES, attest, attestVerdict, decodeJson, factsOf, signRequest, verdictSchema, type Decision, type SpaceKey } from '@ripple/contracts';
import { fixtureText } from '@ripple/contracts/fixtures';
import { evaluateMergeCheck } from './merge-check.ts';
import { classifyDiff, parseUnifiedDiff } from './noise-gate.ts';
import { getPanelView } from './panel.ts';
import { handleGateRequest } from './router.ts';
import { DESTINATION_COMMIT, RIPPLE_YML, SHA_A, SHA_B, TEST_KEY, TEST_PR, TOKEN_DIFF, TYPO_DIFF, gateHarness, rostered, type GateHarness } from './testing/fakes.ts';
import { MAX_DIFF_CHARS } from './intake.ts';
import type { MergeCheckEvent } from './types.ts';

const checkEvent: MergeCheckEvent = {
  workspace: { uuid: `{${TEST_PR.workspaceUuid}}` },
  repository: { uuid: `{${TEST_PR.repoUuid}}` },
  pullrequest: { id: TEST_PR.prId },
  trigger: { type: 'on-merge' },
};
const KEY = { ...TEST_PR, headSha: SHA_A };
const check = (h: GateHarness) => evaluateMergeCheck(h.deps, checkEvent);
const rules = (diff: string) => classifyDiff(diff).findings.map((f) => f.ruleId);
const diffOf = (path: string, removed: string[], added: string[]) =>
  [`diff --git a/${path} b/${path}`, `--- a/${path}`, `+++ b/${path}`, '@@ -1 +1 @@', ...removed.map((l) => `-${l}`), ...added.map((l) => `+${l}`), ''].join('\n');
const EMPTIED = diffOf('ripple.yml', ['downstream: [MPLAT, MOB]'], ['downstream: []']);

async function post(h: GateHarness, path: string, payload: object) {
  const body = JSON.stringify({ v: 'v1', ...payload });
  const headers = signRequest({ method: 'POST', path, body }, TEST_KEY, h.clock.now.getTime());
  const response = await handleGateRequest(h.deps, { method: 'POST', userPath: path, headers, body });
  return JSON.parse(response.body);
}
async function blocked() {
  const h = gateHarness();
  h.bitbucket.diff = TOKEN_DIFF;
  h.bitbucket.files.set('ripple.yml', RIPPLE_YML);
  await check(h);
  const verdict = decodeJson(verdictSchema, fixtureText('verdict-complete'));
  assert.ok(verdict.ok);
  await post(h, GATE_ROUTES.verdict, { verdict: attestVerdict(rostered({ ...verdict.value, key: KEY }, ['MOB']), TEST_KEY) });
  return h;
}
type Unsigned = Parameters<typeof factsOf>[0];
const signoff = (h: GateHarness, spaceKey: string, name = 'lead') => {
  const unsigned = { type: 'SIGNOFF', key: KEY, spaceKey: spaceKey as SpaceKey, signer: { accountId: `712020:${name}`, displayName: name }, authorization: 'ROSTER_MEMBER', decidedAt: '2026-11-26T10:05:00.000Z' } as Unsigned;
  return post(h, GATE_ROUTES.decision, { decision: { ...unsigned, attestation: attest(factsOf(unsigned), TEST_KEY) } as Decision });
};

test('bypass: editing ripple.yml needs sign-off from the owners it currently names', async () => {
  assert.deepEqual(rules(EMPTIED), ['D0.ripple-config']);
  assert.deepEqual(rules(diffOf('ripple.yaml', [], ['downstream: []'])), ['D0.ripple-config']);
  assert.deepEqual(rules(diffOf('services/a/ripple.yml', [], ['x: 1'])), [], 'only the root file is a declaration');
  const h = gateHarness();
  h.bitbucket.diff = EMPTIED;
  h.bitbucket.files.set(`${DESTINATION_COMMIT}:ripple.yml`, RIPPLE_YML);
  h.bitbucket.files.set(`${SHA_A}:ripple.yml`, RIPPLE_YML.replace('[MPLAT, MOB]', '[]'));
  assert.equal((await check(h)).status, 'FAILED');
  assert.deepEqual(h.brain.requests[0]?.service.downstream, ['MPLAT', 'MOB']);
});

test('bypass: a directory cannot take the place of the declaration', () => {
  // `ripple.yml/…` beside a declaration in ripple.yaml: it would be looked up first.
  for (const path of ['ripple.yml/note.txt', 'ripple.yaml/note.txt', 'ripple.yml/docs/README.md', 'ripple.yml/a.lock']) assert.deepEqual(rules(diffOf(path, [], ['x'])), ['D0.ripple-config'], path);
  for (const path of ['ripple.yml.md', 'a/ripple.yml/note.txt', 'ripple.ymls/note.txt']) assert.deepEqual(rules(diffOf(path, [], ['x'])), [], path);
});

test('bypass: a path with " b/" in it is the same path on both sides, also without --- and +++', () => {
  const binary = (path: string) => [`diff --git a/${path} b/${path}`, 'index 1111111..2222222 100644', `Binary files a/${path} and b/${path} differ`, ''].join('\n');
  assert.deepEqual(parseUnifiedDiff(binary('"').replaceAll('a/"', '"a/caf\\303\\251 b/x"').replaceAll('b/"', '"b/caf\\303\\251 b/x"')).map((file) => [file.path, file.previousPath]), [['café b/x', undefined]]);
  for (const path of ['api/v2 b/wire.bin', 'x b/x', 'a b/a b/a', ' b/ b/', 'plain.bin', 'with space.bin']) {
    const [file, ...more] = parseUnifiedDiff(binary(path));
    assert.deepEqual([file?.path, file?.previousPath, file?.opaque, more.length], [path, undefined, true, 0], path);
  }
  // A rename names both itself, whatever the header looks like.
  const moved = parseUnifiedDiff(['diff --git a/p b/q b/p b/q', 'similarity index 100%', 'rename from p', 'rename to q b/p b/q', ''].join('\n'));
  assert.deepEqual(moved.map((file) => [file.path, file.previousPath]), [['q b/p b/q', 'p']]);
  // Cut off before those lines, the header is all there is.
  assert.deepEqual(parseUnifiedDiff('diff --git a/src/auth/token.ts b/docs/t.md').map((file) => [file.path, file.previousPath]), [['docs/t.md', 'src/auth/token.ts']]);
  const other = parseUnifiedDiff(['diff --git a/old.bin b/new.bin', 'similarity index 100%', 'rename from old.bin', 'rename to new.bin', ''].join('\n'));
  assert.deepEqual(other.map((file) => [file.path, file.previousPath]), [['new.bin', 'old.bin']]);
});

test('bypass: a broken ripple.yml can be repaired, but only by a PR that does nothing else sensitive', async () => {
  const repair = (diff: string) => {
    const h = gateHarness();
    h.bitbucket.diff = diff;
    h.bitbucket.files.set(`${DESTINATION_COMMIT}:ripple.yml`, 'service: {}');
    h.bitbucket.files.set(`${SHA_A}:ripple.yml`, RIPPLE_YML);
    return h;
  };
  const only = repair(EMPTIED);
  assert.equal((await check(only)).state, 'ANALYSIS_PENDING');
  assert.equal(only.brain.requests[0]?.service.configSource, 'PR_HEAD');
  const smuggled = repair(EMPTIED + TOKEN_DIFF);
  assert.equal((await check(smuggled)).state, 'ANALYSIS_FAILED');
  assert.equal(smuggled.brain.requests.length, 0);
});

test('bypass: renames are judged by both ends, with or without content changes', () => {
  const rename = (from: string, to: string, hunk: string[] = []) => [`diff --git a/${from} b/${to}`, 'similarity index 60%', `rename from ${from}`, `rename to ${to}`, ...hunk, ''].join('\n');
  assert.deepEqual(rules(rename('src/auth/token.ts', 'docs/token.ts')), ['D3.auth-token']);
  assert.deepEqual(rules(rename('src/auth/guard.ts', 'docs/guard.ts', ['--- a/src/auth/guard.ts', '+++ b/docs/guard.ts', '@@ -1 +1 @@', '-check()', '+ok()'])), ['D3.auth-token']);
  assert.deepEqual(rules(rename('db/migrations/1.sql', 'db/migrations/2.sql')), ['D1.schema-migration']);
  assert.deepEqual(rules(rename('ripple.yml', 'old.yml')), ['D0.ripple-config']);
  assert.deepEqual(rules(rename('docs/a.md', 'docs/b.md')), []);
});

test('bypass: contract files stay sensitive under docs, spec and examples', () => {
  for (const path of ['docs/openapi.yaml', 'examples/api.proto', 'spec/schema.graphql', 'docs/spec/openapi.json']) {
    assert.ok(rules(diffOf(path, ['x'], ['y'])).length > 0, path);
  }
  for (const path of ['docs/guide.ts', 'tests/fixtures/api.proto', 'spec/auth/token.ts']) assert.deepEqual(rules(diffOf(path, ['x'], ['y'])), [], path);
});

test('bypass: quoted paths, header-like content and code dressed as a comment are all read', () => {
  const quoted = ['diff --git "a/src/auth/caf\\303\\251.ts" "b/src/auth/caf\\303\\251.ts"', '--- "a/src/auth/caf\\303\\251.ts"', '+++ "b/src/auth/caf\\303\\251.ts"', '@@ -1 +1 @@', '-a()', '+b()', ''].join('\n');
  assert.deepEqual(classifyDiff(quoted).findings.map((f) => [f.ruleId, f.filePath]), [['D3.auth-token', 'src/auth/café.ts']]);
  assert.deepEqual(rules(diffOf('src/a.ts', [], ['++ ; jwt.verify(t)'])), ['D6c.token-shape']);
  for (const line of ['/* note */ allow()', '*/ allow()', '#secret = 1;', '#define ALLOW 1', '--retries;', '*ptr = 0;']) {
    assert.deepEqual(rules(diffOf('src/auth/guard.ts', [], [line])), ['D3.auth-token'], line);
  }
  for (const line of ['/* note */', '/** doc', ' * detail', ' */', '# note', '-- note', '// note', '<!-- note -->']) {
    assert.deepEqual(rules(diffOf('src/auth/guard.ts', [], [line])), [], line);
  }
});

test('bypass: a diff too large to read in full is never waved through', async () => {
  const h = gateHarness();
  h.bitbucket.files.set('ripple.yml', RIPPLE_YML);
  h.bitbucket.diff = diffOf('src/ui.ts', [], ['x'.repeat(MAX_DIFF_CHARS)]) + TOKEN_DIFF;
  const outcome = await check(h);
  assert.deepEqual([outcome.status, outcome.state], ['FAILED', 'ANALYSIS_PENDING']);
  assert.deepEqual(h.brain.requests[0]?.diff.findings.map((f) => f.ruleId), ['D0.unread-diff']);
});

test('bypass: a decision does not carry over when the PR is retargeted', async () => {
  const h = gateHarness();
  h.bitbucket.diff = TYPO_DIFF;
  h.bitbucket.destinationBranch = 'scratch';
  assert.equal((await check(h)).status, 'INELIGIBLE');

  h.bitbucket.destinationBranch = 'main';
  h.bitbucket.diff = TOKEN_DIFF;
  h.bitbucket.files.set('ripple.yml', RIPPLE_YML);
  const moved = await check(h);
  assert.equal(moved.status, 'FAILED');
  assert.match(moved.message, /analysed for merging into scratch.*now targets main/);
  assert.equal((await getPanelView(h.deps, { pr: TEST_PR, viewer: '712020:x' as never })).status, 'UNAVAILABLE');

  h.bitbucket.headSha = SHA_B;
  assert.equal((await check(h)).state, 'ANALYSIS_PENDING', 'a new commit is analysed against the new branch');
});

test('sign-offs: concurrent decisions for different spaces are both kept and clear the gate', async () => {
  const h = await blocked();
  // Hold every record read until both requests have made theirs: the worst interleaving.
  const read = h.store.getRecord.bind(h.store);
  let waiting: (() => void)[] = [];
  let held = 0;
  h.store.getRecord = async (key) => {
    const record = await read(key);
    if (held < 2) {
      held += 1;
      await new Promise<void>((resolve) => {
        waiting.push(resolve);
        if (held === 2) { for (const release of waiting) release(); waiting = []; }
      });
    }
    return record;
  };
  await Promise.all([signoff(h, 'MPLAT'), signoff(h, 'MOB')]);
  const record = await read(KEY);
  assert.ok(record?.state === 'CLEARED');
  assert.deepEqual(record.signoffs.map((s) => s.spaceKey), ['MPLAT', 'MOB']);
  assert.equal((await check(h)).status, 'PASSED');
});

test('sign-offs: the first signer of a space wins and is audited once', async () => {
  const h = await blocked();
  await Promise.all([signoff(h, 'MPLAT', 'first'), signoff(h, 'MPLAT', 'second')]);
  const record = await h.store.getRecord(KEY);
  assert.ok(record?.state === 'SIGNOFF_REQUIRED');
  assert.deepEqual(record.signoffs.map((s) => s.signer.displayName), ['first']);
  assert.equal(h.store.audit.filter((e) => e.type === 'SIGNOFF_RECORDED').length, 1);
});

test('redaction: secrets are masked wherever they sit on the line', () => {
  const secrets = ['const apiKey = "S3CR3T"', '  "password": "S3CR3T"', 'apiKey: string = "S3CR3T"', 'config["client_secret"] = "S3CR3T"', 'if (x) { token := "S3CR3T" }', "'db_password' => 'S3CR3T'", 'h.set("Authorization", "Bearer S3CR3Tabcdef")', 'url = "postgres://app:S3CR3T@db/x"', 'x = "ghp_S3CR3Tabcdefghij"', 'S3CR3T'.repeat(10)];
  for (const line of secrets) {
    const [finding] = classifyDiff(diffOf('src/auth/k.ts', [line], [line])).findings;
    assert.ok(finding && !finding.excerpt.includes('S3CR3T'), `${line} -> ${finding?.excerpt}`);
  }
  const start = performance.now();
  classifyDiff(diffOf('src/auth/min.js', [], ['a'.repeat(1_500_000)]));
  assert.ok(performance.now() - start < 2000, 'a minified line must not stall classification');
});

test('router: even correctly signed requests to the old diagnostic routes are unknown and write nothing', async () => {
  const h = await blocked();
  const before = JSON.stringify([[...h.store.records], [...h.store.pointers], h.store.audit]);
  for (const path of ['/v1/diagnostics/synthetic-pr', '/v1/diagnostics/record', '/v1/diagnostics/list']) {
    const response = await post(h, path, { key: KEY, authorAccountId: '712020:x', rippleYml: RIPPLE_YML, diff: TOKEN_DIFF });
    assert.equal(response.error.code, 'UNKNOWN_ROUTE', path);
  }
  assert.equal(JSON.stringify([[...h.store.records], [...h.store.pointers], h.store.audit]), before);
});
