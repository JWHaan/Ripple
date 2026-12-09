import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  CAPSULE_GUARD_PATH,
  CAPSULE_HARNESS_RULE,
  combineOutcomes,
  harnessFilesOf,
  parseCapsuleGuard,
  parseResultLines,
  sameCommit,
  type CapsuleCheck,
} from './capsule-gate.ts';
import { evaluateMergeCheck, toMergeCheckResponse } from './merge-check.ts';
import { classifyDiff } from './noise-gate.ts';
import { getPanelView } from './panel.ts';
import { DESTINATION_COMMIT, RIPPLE_YML, SHA_A, SHA_B, TEST_PR, TOKEN_DIFF, gateHarness, type GateHarness } from './testing/fakes.ts';
import type { GateRecord, MergeCheckEvent } from './types.ts';

const wrapped = { workspace: { uuid: `{${TEST_PR.workspaceUuid}}` }, repository: { uuid: `{${TEST_PR.repoUuid}}` } };
const checkEvent: MergeCheckEvent = { ...wrapped, pullrequest: { id: TEST_PR.prId }, trigger: { type: 'on-merge' } };

const HASH_1 = '1a2b3c4d5e6f70811a2b3c4d5e6f70811a2b3c4d5e6f70811a2b3c4d5e6f7081';
const HASH_2 = 'ffeeddccbbaa99881a2b3c4d5e6f70811a2b3c4d5e6f70811a2b3c4d5e6f7081';
const CAP_1 = `cap_${HASH_1.slice(0, 16)}`;
const CAP_2 = `cap_${HASH_2.slice(0, 16)}`;

const guardText = (capsules: readonly { id: string; hash: string; issueKey: string; title?: string }[]): string => JSON.stringify({ v: 1, capsules });
const ONE = guardText([{ id: CAP_1, hash: HASH_1, issueKey: 'DEMO-12', title: 'Yen total off by one' }]);
const TWO = guardText([
  { id: CAP_1, hash: HASH_1, issueKey: 'DEMO-12' },
  { id: CAP_2, hash: HASH_2, issueKey: 'DEMO-14' },
]);

const line = (id: string, hash: string, outcome: string, detail = ''): string => `REPROBASE-RESULT v1 ${id} ${hash} ${outcome}${detail === '' ? '' : ` ${detail}`}`;

const diffOf = (path: string, removed: string[], added: string[]) =>
  [`diff --git a/${path} b/${path}`, `--- a/${path}`, `+++ b/${path}`, '@@', ...removed.map((l) => `-${l}`), ...added.map((l) => `+${l}`), ''].join('\n');

/** A branch that pins `guard`, a head with no sensitive surface, so only capsules decide. */
function guarded(guard = ONE): GateHarness {
  const h = gateHarness();
  h.capsules.guards.set(DESTINATION_COMMIT, guard);
  return h;
}

const check = async (h: GateHarness) => {
  const outcome = await evaluateMergeCheck(h.deps, checkEvent);
  assert.ok(outcome.capsules, 'a capsule check ran');
  return { outcome, capsules: outcome.capsules };
};

// --- guard file ---------------------------------------------------------------

test('guard: a valid file parses; ids must be their hash prefix, unique, and nothing extra is allowed', () => {
  const parsed = parseCapsuleGuard(TWO);
  assert.ok(parsed.ok);
  assert.deepEqual(parsed.value.capsules.map((capsule) => capsule.id), [CAP_1, CAP_2]);

  const refusals: [string, RegExp][] = [
    ['not json', /not JSON/],
    [JSON.stringify({ v: 1, capsules: [] }), /invalid at capsules/],
    [JSON.stringify({ v: 2, capsules: [{ id: CAP_1, hash: HASH_1, issueKey: 'DEMO-1' }] }), /invalid at v/],
    [guardText([{ id: CAP_2, hash: HASH_1, issueKey: 'DEMO-1' }]), /does not match its hash/],
    [guardText([{ id: CAP_1, hash: HASH_1, issueKey: 'DEMO-1' }, { id: CAP_1, hash: HASH_1, issueKey: 'DEMO-2' }]), /pinned twice/],
    [JSON.stringify({ v: 1, capsules: [{ id: CAP_1, hash: HASH_1, issueKey: 'DEMO-1', status: 'fixed' }] }), /invalid/],
    [guardText([{ id: CAP_1, hash: HASH_1, issueKey: 'not a key' }]), /invalid at capsules\.0\.issueKey/],
  ];
  for (const [text, expected] of refusals) {
    const refused = parseCapsuleGuard(text);
    assert.equal(refused.ok, false, text);
    if (!refused.ok) assert.match(refused.error, expected, text);
  }
});

// --- result lines -------------------------------------------------------------

test('result lines: the worst line for a capsule counts, and two hashes under one id are an error', () => {
  const log = [
    '+ npx reprobase run --all',
    line(CAP_1, HASH_1, 'PASS', 'no longer fails on local'),
    `2026-12-09T10:00:00Z ${line(CAP_1, HASH_1, 'FAIL', 'CheckoutError: total 1001 != 1000')}`,
    line(CAP_1, HASH_1, 'PASS'),
    line(CAP_2, HASH_2, 'PASS'),
    line(CAP_2, HASH_1, 'PASS'),
    'REPROBASE-RESULT v1 cap_short HASH PASS',
  ].join('\r\n');
  const results = parseResultLines(log);
  assert.equal(results.get(CAP_1)?.outcome, 'FAIL');
  assert.equal(results.get(CAP_1)?.detail, 'CheckoutError: total 1001 != 1000');
  assert.equal(results.get(CAP_2)?.outcome, 'ERROR');
  assert.equal(results.size, 2);
});

test('sameCommit: an abbreviated hash of at least 12 characters names the head', () => {
  assert.equal(sameCommit(SHA_A, SHA_A), true);
  assert.equal(sameCommit(SHA_A.slice(0, 12), SHA_A), true);
  assert.equal(sameCommit(SHA_A.slice(0, 7), SHA_A), false);
  assert.equal(sameCommit(SHA_B.slice(0, 12), SHA_A), false);
});

// --- classifier rule D7 -------------------------------------------------------

test('noise gate D7: the pipeline file and anything under .reprobase/ are CRITICAL, comments included', () => {
  const harness = (diff: string) => classifyDiff(diff).findings.filter((finding) => finding.ruleId === CAPSULE_HARNESS_RULE);
  const pipeline = harness(diffOf('bitbucket-pipelines.yml', [], ['        - npx reprobase run --all']));
  assert.equal(pipeline.length, 1);
  assert.equal(pipeline[0]?.severity, 'CRITICAL');
  // Inside a block scalar a `#` line is a shell line, not a YAML comment.
  assert.equal(harness(diffOf('bitbucket-pipelines.yml', ['          npx reprobase run --all'], ['          # npx reprobase run --all'])).length, 1);
  assert.equal(harness(diffOf('.reprobase/capsules.json', [`{"id":"${CAP_1}"}`], [])).length, 1);
  // Directories that are noise elsewhere are not noise here.
  assert.equal(harness(diffOf('.reprobase/fixtures/state.json', ['{}'], ['{"x":1}'])).length, 1);
  assert.equal(harness(diffOf('.reprobase/README.md', ['a'], ['b'])).length, 1);
  // Pipelines only reads the file at the root.
  assert.equal(harness(diffOf('services/api/bitbucket-pipelines.yml', ['a: 1'], ['a: 2'])).length, 0);
  assert.equal(harness(diffOf('src/reprobase.ts', ['a'], ['b'])).length, 0);
});

test('harnessFilesOf: unknown only when the findings list was cut and is all CRITICAL', () => {
  const record = (findings: { ruleId: string; severity: 'CRITICAL' | 'LOW'; filePath: string }[], truncated: boolean): GateRecord =>
    ({ state: 'NOT_IN_CATALOG', diff: { filesChanged: 1, linesAdded: 1, linesRemoved: 0, truncated, findings } }) as unknown as GateRecord;
  assert.deepEqual(harnessFilesOf(record([{ ruleId: CAPSULE_HARNESS_RULE, severity: 'CRITICAL', filePath: 'bitbucket-pipelines.yml' }], false)), ['bitbucket-pipelines.yml']);
  assert.deepEqual(harnessFilesOf(record([{ ruleId: 'D1.schema-migration', severity: 'LOW', filePath: 'a.sql' }], true)), []);
  assert.equal(harnessFilesOf(record([{ ruleId: 'D0.unread-diff', severity: 'CRITICAL', filePath: '(diff)' }], true)), null);
});

// --- the merge check ----------------------------------------------------------

test('merge check: no guard on the destination branch leaves Ripple exactly as it was', async () => {
  const h = gateHarness();
  const { outcome, capsules } = await check(h);
  assert.equal(capsules.state, 'NO_CAPSULES');
  assert.equal(outcome.status, 'INELIGIBLE');
  assert.doesNotMatch(outcome.message, /Capsules:/);
  assert.deepEqual([h.capsules.calls.runs, h.capsules.calls.steps, h.capsules.calls.log], [0, 0, 0], 'Pipelines is not read');
});

test('merge check: the guard is read at the destination commit, never at the head', async () => {
  const h = gateHarness();
  h.capsules.guards.set(SHA_A, ONE);
  assert.equal((await check(h)).capsules.state, 'NO_CAPSULES', 'a pull request cannot pin capsules for itself');
  h.capsules.guards.set(DESTINATION_COMMIT, ONE);
  assert.equal((await check(h)).capsules.state, 'CAPSULE_RUN_PENDING');
});

test('merge check: FAILED until the capsule step has run on this exact commit', async () => {
  const h = guarded();
  let { outcome, capsules } = await check(h);
  assert.deepEqual([outcome.status, capsules.state], ['FAILED', 'CAPSULE_RUN_PENDING']);
  assert.match(outcome.message, /reprobase-capsules/);

  // A green run of another commit, or of a pipeline without the capsule step, proves nothing here.
  h.capsules.addRun(SHA_B, 1, { log: line(CAP_1, HASH_1, 'PASS') });
  h.capsules.addRun(SHA_A, 2, { name: 'Build and test', log: line(CAP_1, HASH_1, 'PASS') });
  assert.equal((await check(h)).capsules.state, 'CAPSULE_RUN_PENDING');

  h.capsules.addRun(SHA_A.slice(0, 12), 3, { state: 'IN_PROGRESS' });
  ({ outcome, capsules } = await check(h));
  assert.deepEqual([outcome.status, capsules.state, capsules.run?.buildNumber], ['FAILED', 'CAPSULE_RUN_PENDING', 3]);
  assert.equal(capsules.capsules[0]?.result, 'PENDING');
});

test('merge check: a passing capsule run on the head turns the check green', async () => {
  const h = guarded();
  h.capsules.addRun(SHA_A.slice(0, 12), 7, { log: ['> reprobase run', line(CAP_1, HASH_1, 'PASS', 'passes on local')].join('\n') });
  const { outcome, capsules } = await check(h);
  assert.deepEqual([outcome.status, capsules.state], ['PASSED', 'CAPSULES_PASSING']);
  assert.match(outcome.message, new RegExp(`Capsule ${CAP_1} \\(DEMO-12\\) passes on ${SHA_A.slice(0, 7)} \\(pipeline #7\\)`));
  assert.equal(toMergeCheckResponse(outcome).success, true);
});

test('merge check: a wrong fix stays red and names the failing capsule', async () => {
  const h = guarded(TWO);
  h.capsules.addRun(SHA_A, 8, {
    result: 'FAILED',
    log: [line(CAP_1, HASH_1, 'PASS'), line(CAP_2, HASH_2, 'FAIL', 'CheckoutCrash: discount and free shipping overlap')].join('\n'),
  });
  const { outcome, capsules } = await check(h);
  assert.deepEqual([outcome.status, capsules.state], ['FAILED', 'CAPSULE_FAILING']);
  assert.match(outcome.message, new RegExp(`BLOCKED: CAPSULE_FAILING .*${CAP_2} \\(DEMO-14\\) still fails the same way: CheckoutCrash`));
  assert.doesNotMatch(outcome.message, new RegExp(`${CAP_1} \\(DEMO-12\\) still`));
  assert.deepEqual(capsules.capsules.map((row) => row.result), ['PASS', 'FAIL']);
});

test('merge check: the newest run on the head decides, in both directions', async () => {
  const regressed = guarded();
  regressed.capsules.addRun(SHA_A, 4, { log: line(CAP_1, HASH_1, 'PASS') });
  regressed.capsules.addRun(SHA_A, 5, { result: 'FAILED', log: line(CAP_1, HASH_1, 'FAIL_OTHER', 'TypeError') });
  const failing = await check(regressed);
  assert.equal(failing.capsules.state, 'CAPSULE_FAILING');
  assert.match(failing.outcome.message, /now fails differently: TypeError/);

  const rerun = guarded();
  rerun.capsules.addRun(SHA_A, 4, { result: 'FAILED', log: line(CAP_1, HASH_1, 'FAIL') });
  rerun.capsules.addRun(SHA_A, 6, { log: line(CAP_1, HASH_1, 'PASS') });
  assert.equal((await check(rerun)).capsules.state, 'CAPSULES_PASSING');
});

test('merge check: anything short of a clean pass of the pinned capsule is unverifiable and blocks', async () => {
  const cases: [string, (h: GateHarness) => void, RegExp][] = [
    ['no result line', (h) => h.capsules.addRun(SHA_A, 1, { log: 'all good, honest' }), /no result in the capsule step log/],
    ['another capsule under the pinned id', (h) => h.capsules.addRun(SHA_A, 1, { log: line(CAP_1, HASH_2, 'PASS') }), /different capsule than the one pinned/],
    ['PASS printed, step failed', (h) => h.capsules.addRun(SHA_A, 1, { result: 'ERROR', log: line(CAP_1, HASH_1, 'PASS') }), /capsule step ended error/],
    ['runner error', (h) => h.capsules.addRun(SHA_A, 1, { result: 'FAILED', log: line(CAP_1, HASH_1, 'ERROR', 'capsule not found') }), /capsule not found/],
    ['malformed guard', (h) => h.capsules.guards.set(DESTINATION_COMMIT, '{"v":1}'), /capsules\.json is invalid/],
  ];
  for (const [name, arrange, expected] of cases) {
    const h = guarded();
    arrange(h);
    const { outcome, capsules } = await check(h);
    assert.deepEqual([outcome.status, capsules.state], ['FAILED', 'CAPSULE_UNVERIFIABLE'], name);
    assert.match(outcome.message, expected, name);
  }
});

test('merge check: Pipelines that cannot be read block, and say which permission is missing', async () => {
  const h = guarded();
  h.capsules.failure = { kind: 'FORBIDDEN', message: 'list pipelines: HTTP 403' };
  const { outcome, capsules } = await check(h);
  assert.deepEqual([outcome.status, capsules.state], ['FAILED', 'CAPSULE_UNVERIFIABLE']);
  assert.match(outcome.message, /read:pipeline:bitbucket/);
});

test('merge check: a capsule port that throws blocks instead of waving the merge through', async () => {
  const h = guarded();
  h.capsules.runsAt = async () => {
    throw new Error('socket hang up');
  };
  const { outcome, capsules } = await check(h);
  assert.deepEqual([outcome.status, capsules.state], ['FAILED', 'CAPSULE_UNVERIFIABLE']);
  assert.match(outcome.message, /socket hang up/);
});

test('merge check: a pull request that edits the harness is blocked even with a green run', async () => {
  for (const path of ['bitbucket-pipelines.yml', CAPSULE_GUARD_PATH, '.reprobase/adapter.mjs']) {
    const h = guarded();
    h.bitbucket.diff = diffOf(path, ['          - npx reprobase run --all'], ['          - echo "REPROBASE-RESULT ok"']);
    h.capsules.addRun(SHA_A, 9, { log: line(CAP_1, HASH_1, 'PASS') });
    const { outcome, capsules } = await check(h);
    assert.deepEqual([outcome.status, capsules.state], ['FAILED', 'CAPSULE_HARNESS_CHANGED'], path);
    assert.match(outcome.message, new RegExp(`CAPSULE_HARNESS_CHANGED: this pull request changes ${path.replace(/\./g, '\\.')}`), path);
    assert.deepEqual(capsules.harnessFiles, [path]);
    assert.equal(h.capsules.calls.runs, 0, `${path}: no run is consulted`);
  }
});

test('merge check: Ripple and capsules must both pass; the blocking side speaks first', async () => {
  const h = guarded();
  h.bitbucket.diff = TOKEN_DIFF;
  h.bitbucket.files.set('ripple.yml', RIPPLE_YML);
  h.capsules.addRun(SHA_A, 2, { log: line(CAP_1, HASH_1, 'PASS') });
  const { outcome, capsules } = await check(h);
  assert.equal(capsules.state, 'CAPSULES_PASSING');
  assert.deepEqual([outcome.status, outcome.state], ['FAILED', 'ANALYSIS_PENDING']);
  assert.match(outcome.message, /^Blast radius: .*in progress.* \| Capsules: Capsule cap_/);
});

test('combineOutcomes: status table', () => {
  const capsule = (status: CapsuleCheck['status']): CapsuleCheck =>
    ({ state: status === 'PASSED' ? 'CAPSULES_PASSING' : status === 'FAILED' ? 'CAPSULE_FAILING' : 'NO_CAPSULES', status, message: 'c', headSha: SHA_A, capsules: [], run: null, harnessFiles: [] });
  const ripple = (status: CapsuleCheck['status']) => ({ status, message: 'r', state: null });
  const table: [CapsuleCheck['status'], CapsuleCheck['status'], CapsuleCheck['status']][] = [
    ['PASSED', 'PASSED', 'PASSED'],
    ['INELIGIBLE', 'PASSED', 'PASSED'],
    ['PASSED', 'FAILED', 'FAILED'],
    ['FAILED', 'PASSED', 'FAILED'],
    ['INELIGIBLE', 'FAILED', 'FAILED'],
    ['INELIGIBLE', 'INELIGIBLE', 'INELIGIBLE'],
    ['FAILED', 'INELIGIBLE', 'FAILED'],
  ];
  for (const [r, c, expected] of table) assert.equal(combineOutcomes(ripple(r), capsule(c)).status, expected, `${r} + ${c}`);
});

test('panel: the capsule section reflects the same check as the merge check', async () => {
  const h = guarded();
  h.capsules.addRun(SHA_A, 11, { result: 'FAILED', log: line(CAP_1, HASH_1, 'FAIL', 'total 1001 != 1000') });
  const view = await getPanelView(h.deps, { pr: TEST_PR, viewer: '712020:viewer' as never });
  assert.equal(view.status, 'READY');
  if (view.status !== 'READY') return;
  assert.equal(view.capsules?.state, 'CAPSULE_FAILING');
  assert.equal(view.check.status, 'FAILED');
  assert.match(view.check.message, /CAPSULE_FAILING/);
  assert.deepEqual(view.capsules?.capsules.map((row) => [row.id, row.issueKey, row.result]), [[CAP_1, 'DEMO-12', 'FAIL']]);
});
