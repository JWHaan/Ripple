/** Sign-off consent: attestations, approvals, tampering, path scope, declarations, contributors and audit seals. */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  GATE_ROUTES,
  analysisKeyString,
  analyzeRequestSchema,
  attest,
  attestVerdict,
  decodeJson,
  err,
  factsOf,
  ok,
  parseAccountId,
  parseIsoTimestamp,
  signRequest,
  verdictSchema,
  type AnalysisKey,
  type CompleteVerdict,
  type Decision,
  type IsoTimestamp,
  type RosterMember,
  type SigningKey,
  type SpaceKey,
  type Verdict,
  type WebTriggerRequestShape,
} from '@ripple/contracts';
import { fixtureText } from '@ripple/contracts/fixtures';
import { compileGlob, globMatches, MAX_GLOB_CHARS } from './glob.ts';
import { workspaceFromContext } from './context.ts';
import { contributorsOf } from './contributors.ts';
import { MAX_DIFF_CHARS } from './intake.ts';
import { evaluateMergeCheck, toMergeCheckResponse } from './merge-check.ts';
import { getPanelView } from './panel.ts';
import { handlePullRequestEvent } from './pr-hook.ts';
import { handleGateRequest } from './router.ts';
import { parseRippleYml } from './ripple-yml.ts';
import { auditSealHolds } from './seals.ts';
import { RIPPLE_YML, SHA_A, SHA_B, TEST_KEY, TEST_PR, TOKEN_DIFF, gateHarness, OTHER_KEY, rostered, type GateHarness } from './testing/fakes.ts';
import type { MergeCheckEvent, PullRequestEvent } from './types.ts';

// --- fixtures and helpers ----------------------------------------------------------

const wrapped = { workspace: { uuid: `{${TEST_PR.workspaceUuid}}` }, repository: { uuid: `{${TEST_PR.repoUuid}}` } };
const checkEvent: MergeCheckEvent = { ...wrapped, pullrequest: { id: TEST_PR.prId }, trigger: { type: 'on-merge' } };
const prEvent = { ...wrapped, eventType: 'avi:bitbucket:updated:pullrequest', pullrequest: { id: TEST_PR.prId } } as unknown as PullRequestEvent;
const KEY: AnalysisKey = { ...TEST_PR, headSha: SHA_A };
const KEY_B: AnalysisKey = { ...TEST_PR, headSha: SHA_B };
const AT = '2026-11-26T10:05:00.000Z' as IsoTimestamp;
const MPLAT = 'MPLAT' as SpaceKey;
const MOB = 'MOB' as SpaceKey;
const person = (name: string): RosterMember => ({ accountId: parseAccountId(`712020:${name}`) ?? parseAccountId('712020:x') ?? (() => { throw new Error('bad fixture'); })(), displayName: name });

type Unsigned = Parameters<typeof factsOf>[0];
interface Fields {
  readonly spaceKey: SpaceKey;
  readonly signer: RosterMember;
  readonly key: AnalysisKey;
  readonly decidedAt: IsoTimestamp;
}
const unsignedSignoff = (f: Fields): Unsigned =>
  ({ type: 'SIGNOFF', key: f.key, spaceKey: f.spaceKey, signer: f.signer, authorization: 'ROSTER_MEMBER', decidedAt: f.decidedAt }) as Unsigned;

/** A decision whose attestation was made for `attestedAs`, under `key`. Differing fields = forgery. */
function signoffFor(f: Fields, attestedAs: Fields = f, key: SigningKey = TEST_KEY): Decision {
  return { ...unsignedSignoff(f), attestation: attest(factsOf(unsignedSignoff(attestedAs)), key) } as Decision;
}
const signoff = (spaceKey: SpaceKey, name: string, key: AnalysisKey = KEY): Decision => signoffFor({ spaceKey, signer: person(name), key, decidedAt: AT });

const riskUnsigned = (): Unsigned =>
  ({
    type: 'RISK_ACCEPTED',
    key: KEY,
    acceptedBy: person('officer'),
    acceptedAs: 'RISK_OFFICER',
    justification: 'Hotfix for a production incident; consumers notified.',
    dueDate: '2026-12-10',
    ticket: { issueKey: 'RISK-1', issueUrl: 'https://acme.atlassian.net/browse/RISK-1' },
    decidedAt: AT,
  }) as Unsigned;
const riskDecision = (): Decision => ({ ...riskUnsigned(), attestation: attest(factsOf(riskUnsigned()), TEST_KEY) }) as Decision;

async function post(h: GateHarness, path: string, payload: object, key: SigningKey = TEST_KEY): Promise<{ status: number; body: Record<string, unknown> }> {
  const body = JSON.stringify({ v: 'v1', ...payload });
  const headers = signRequest({ method: 'POST', path, body }, key, h.clock.now.getTime());
  const request: WebTriggerRequestShape = { method: 'POST', userPath: path, headers, body };
  const response = await handleGateRequest(h.deps, request);
  return { status: response.statusCode, body: JSON.parse(response.body) as Record<string, unknown> };
}

const decisionPost = (h: GateHarness, decision: unknown, key?: SigningKey) => post(h, GATE_ROUTES.decision, { decision }, key);

/** `verify`: DEGRADED spaces to verify, for tests that sign them. */
function verdictFixture(verify: readonly string[] = []): CompleteVerdict {
  const decoded = decodeJson(verdictSchema, fixtureText('verdict-complete'));
  assert.ok(decoded.ok && decoded.value.status === 'COMPLETE');
  return rostered({ ...decoded.value, key: KEY }, verify);
}

async function pushVerdict(h: GateHarness, verdict: Verdict): Promise<void> {
  await post(h, GATE_ROUTES.verdict, { verdict: attestVerdict({ ...verdict, key: KEY }, TEST_KEY) });
}

/** Dispatches the sensitive head, then has Brain answer with `verdict`. */
async function analysed(h: GateHarness, verdict: Verdict = verdictFixture()): Promise<void> {
  h.bitbucket.diff = TOKEN_DIFF;
  h.bitbucket.files.set('ripple.yml', RIPPLE_YML);
  await evaluateMergeCheck(h.deps, checkEvent);
  await pushVerdict(h, verdict);
}

/** A verdict that asks only for MPLAT, with `approvals` sign-offs. */
function mplatOnly(approvals: number): CompleteVerdict {
  const base = verdictFixture();
  const mplat = base.signoffRequirements.find((requirement) => requirement.spaceKey === MPLAT);
  assert.ok(mplat);
  return { ...base, signoffRequirements: [{ ...mplat, approvals }] };
}

const stored = (h: GateHarness) => h.store.records.get(analysisKeyString(KEY));
const slotsOf = (h: GateHarness, space: SpaceKey) => h.store.signoffs.get(`${analysisKeyString(KEY)}:${space}`) ?? new Map();
const check = (h: GateHarness) => evaluateMergeCheck(h.deps, checkEvent);
const blockedOf = (outcome: { message: string; status: string }) => ({ status: outcome.status, startsWith: (prefix: string) => outcome.message.startsWith(prefix) });

// --- attestations ----------------------------------------------------------------------

test('attestation: a decision with no attestation is refused and nothing is stored', async () => {
  const h = gateHarness();
  await analysed(h);
  const unsigned = unsignedSignoff({ spaceKey: MPLAT, signer: person('alice'), key: KEY, decidedAt: AT });
  const response = await decisionPost(h, unsigned);
  assert.equal(response.status, 400);
  assert.equal(slotsOf(h, MPLAT).size, 0);
});

test('attestation: forged, other-commit, other-space, other-signer and foreign-key attestations are all refused', async () => {
  const h = gateHarness();
  await analysed(h);
  const fields: Fields = { spaceKey: MPLAT, signer: person('alice'), key: KEY, decidedAt: AT };
  const forged = { ...signoffFor(fields), attestation: { keyId: TEST_KEY.id, mac: '0'.repeat(64) } };
  const cases: [string, Decision][] = [
    ['forged mac', forged],
    ['other commit', signoffFor(fields, { ...fields, key: KEY_B })],
    ['other space', signoffFor(fields, { ...fields, spaceKey: MOB })],
    ['other signer', signoffFor(fields, { ...fields, signer: person('bob') })],
    ['foreign key', signoffFor(fields, fields, OTHER_KEY)],
  ];
  for (const [label, decision] of cases) {
    const response = await decisionPost(h, decision);
    assert.equal(response.status, 401, label);
    assert.equal(response.body.error && (response.body.error as { code: string }).code, 'UNAUTHENTICATED', label);
  }
  assert.equal(slotsOf(h, MPLAT).size, 0, 'nothing stored by any refused decision');
  assert.equal(stored(h)?.state, 'SIGNOFF_REQUIRED');
});

// --- approvals --------------------------------------------------------------------------

async function twoApprovals(): Promise<GateHarness> {
  const h = gateHarness();
  await analysed(h, mplatOnly(2));
  assert.equal(stored(h)?.state, 'SIGNOFF_REQUIRED');
  return h;
}

test('approvals: a space needing two people is satisfied only by two distinct people', async () => {
  const h = await twoApprovals();
  await decisionPost(h, signoff(MPLAT, 'alice'));
  const one = await check(h);
  assert.equal(one.status, 'FAILED');
  assert.match(one.message, /MPLAT \(Mobile\) \[1 of 2\]/);

  // The same person again changes nothing and is not audited.
  await decisionPost(h, signoff(MPLAT, 'alice'));
  assert.equal(h.store.audit.filter((event) => event.type === 'SIGNOFF_RECORDED').length, 1);
  assert.equal((await check(h)).status, 'FAILED');

  await decisionPost(h, signoff(MPLAT, 'bob'));
  assert.equal((await check(h)).status, 'PASSED');
});

test('approvals: concurrent signers are both kept and both count', async () => {
  const h = await twoApprovals();
  const [a, b] = await Promise.all([decisionPost(h, signoff(MPLAT, 'alice')), decisionPost(h, signoff(MPLAT, 'bob'))]);
  assert.equal(a.body.outcome, 'APPLIED');
  assert.equal(b.body.outcome, 'APPLIED');
  assert.equal(slotsOf(h, MPLAT).size, 2);
  assert.equal(h.store.audit.filter((event) => event.type === 'SIGNOFF_RECORDED').length, 2);
  assert.equal((await check(h)).status, 'PASSED');
});

test('approvals: one person signing concurrently counts once and is audited once', async () => {
  const h = await twoApprovals();
  await Promise.all([decisionPost(h, signoff(MPLAT, 'alice')), decisionPost(h, signoff(MPLAT, 'alice'))]);
  assert.equal(h.store.audit.filter((event) => event.type === 'SIGNOFF_RECORDED').length, 1);
  assert.equal((await check(h)).status, 'FAILED');
});

test('approvals: a forged sign-off in a free slot cannot complete a space', async () => {
  const h = await twoApprovals();
  await decisionPost(h, signoff(MPLAT, 'alice'));
  const forged = { ...signoffFor({ spaceKey: MPLAT, signer: person('mallory'), key: KEY, decidedAt: AT }), attestation: { keyId: TEST_KEY.id, mac: 'a'.repeat(64) } };
  slotsOf(h, MPLAT).set(2, { spaceKey: MPLAT, signer: person('mallory'), authorization: 'ROSTER_MEMBER', headSha: SHA_A, signedAt: AT, attestation: forged.attestation });
  const outcome = await check(h);
  assert.equal(outcome.status, 'FAILED');
  assert.ok(outcome.message.startsWith('BLOCKED: ATTESTATION_INVALID'), outcome.message);
});

test('approvals: a new commit voids every sign-off and the old decision cannot be replayed', async () => {
  const h = await twoApprovals();
  await decisionPost(h, signoff(MPLAT, 'alice'));
  await decisionPost(h, signoff(MPLAT, 'bob'));
  assert.equal((await check(h)).status, 'PASSED');

  h.bitbucket.headSha = SHA_B;
  await handlePullRequestEvent(h.deps, prEvent);
  const fresh = await check(h);
  assert.deepEqual([fresh.status, fresh.state], ['FAILED', 'ANALYSIS_PENDING']);
  const replay = await decisionPost(h, signoff(MPLAT, 'bob'));
  assert.equal(replay.body.outcome, 'STALE_SHA');
});

// --- tampering after the fact -----------------------------------------------------------

async function cleared(): Promise<GateHarness> {
  const h = await twoApprovals();
  await decisionPost(h, signoff(MPLAT, 'alice'));
  await decisionPost(h, signoff(MPLAT, 'bob'));
  assert.equal((await check(h)).status, 'PASSED');
  return h;
}

test('tamper: a stored sign-off whose signer was swapped makes the merge check FAIL', async () => {
  const h = await cleared();
  const slot = slotsOf(h, MPLAT).get(1);
  assert.ok(slot);
  slotsOf(h, MPLAT).set(1, { ...slot, signer: person('mallory') });
  const outcome = await check(h);
  assert.deepEqual(blockedOf(outcome).status, 'FAILED');
  assert.ok(blockedOf(outcome).startsWith('BLOCKED: ATTESTATION_INVALID'), outcome.message);
});

test('tamper: a CLEARED record edited to need more approvals makes the merge check FAIL', async () => {
  const h = await cleared();
  const record = await h.store.getRecord(KEY);
  assert.ok(record?.state === 'CLEARED');
  const requirements = record.verdict.signoffRequirements.map((requirement) => ({ ...requirement, approvals: 3 }));
  h.store.records.set(analysisKeyString(KEY), { ...record, verdict: { ...record.verdict, signoffRequirements: requirements } });
  const outcome = await check(h);
  assert.equal(outcome.status, 'FAILED');
  assert.ok(outcome.message.startsWith('BLOCKED: ATTESTATION_INVALID'), outcome.message);
});

test('tamper: a CLEARED record whose sign-off slots were deleted makes the merge check FAIL', async () => {
  const h = await cleared();
  const record = await h.store.getRecord(KEY);
  assert.ok(record?.state === 'CLEARED');
  h.store.signoffs.clear();
  h.store.records.set(analysisKeyString(KEY), { ...record, signoffs: [] });
  const outcome = await check(h);
  assert.equal(outcome.status, 'FAILED');
  assert.ok(outcome.message.startsWith('BLOCKED: ATTESTATION_INVALID'), outcome.message);
});

test('tamper: an accepted risk changed after it was recorded makes the merge check FAIL', async () => {
  const h = await twoApprovals();
  await decisionPost(h, signoff(MPLAT, 'alice'));
  const accepted = await decisionPost(h, riskDecision());
  assert.equal(accepted.body.state, 'RISK_ACCEPTED');
  assert.equal((await check(h)).status, 'PASSED');

  const record = stored(h);
  assert.ok(record?.state === 'RISK_ACCEPTED');
  h.store.records.set(analysisKeyString(KEY), { ...record, exception: { ...record.exception, justification: 'Nothing to see here at all.' } });
  const outcome = await check(h);
  assert.equal(outcome.status, 'FAILED');
  assert.ok(outcome.message.startsWith('BLOCKED: ATTESTATION_INVALID'), outcome.message);
});

test('tamper: the panel shows the same ATTESTATION_INVALID verdict as the merge check', async () => {
  const h = await cleared();
  const slot = slotsOf(h, MPLAT).get(1);
  assert.ok(slot);
  slotsOf(h, MPLAT).set(1, { ...slot, signer: person('mallory') });
  const view = await getPanelView(h.deps, { pr: TEST_PR, viewer: person('alice').accountId });
  assert.ok(view.status === 'READY');
  assert.equal(view.check.status, 'FAILED');
  assert.ok(view.check.message.startsWith('BLOCKED: ATTESTATION_INVALID'));
});

test('keys: a rotated or replaced pairing key invalidates every attestation made under the old one', async () => {
  const h = await cleared();
  const rekeyedSameId: SigningKey = { id: TEST_KEY.id, secret: 'z'.repeat(64) };
  for (const keys of [[OTHER_KEY], [rekeyedSameId]]) {
    const outcome = await evaluateMergeCheck({ ...h.deps, verifyKeys: keys }, checkEvent);
    assert.equal(outcome.status, 'FAILED');
    assert.ok(outcome.message.startsWith('BLOCKED: ATTESTATION_INVALID'), outcome.message);
  }
  assert.equal((await check(h)).status, 'PASSED', 'the original key still verifies');
});

// --- DEGRADED owners ---------------------------------------------------------------------

test('degraded: a space whose owners could not be verified blocks with the exact message prefix', async () => {
  const h = gateHarness();
  await analysed(h);
  const outcome = await check(h);
  assert.equal(outcome.status, 'FAILED');
  assert.ok(outcome.message.startsWith('BLOCKED: UNVERIFIABLE_DOWNSTREAM_OWNER'), outcome.message);
  assert.match(outcome.message, /ownership of MOB could not be verified/);
  assert.match(outcome.message, /MPLAT \(Mobile\), MOB/);
  assert.ok(toMergeCheckResponse(outcome).message?.startsWith('[FAILED] BLOCKED: UNVERIFIABLE_DOWNSTREAM_OWNER'));
});

// --- path-scoped spaces -----------------------------------------------------------------

const SCOPED_YML = ['service:', '  id: auth-service', '  jiraSpaceKey: PLAT', 'downstream:', '  - MPLAT', "  - { space: MOB, paths: ['api/**'] }", ''].join('\n');

const diffOf = (path: string, removed: string[], added: string[]) =>
  [`diff --git a/${path} b/${path}`, `--- a/${path}`, `+++ b/${path}`, '@@ -1 +1 @@', ...removed.map((l) => `-${l}`), ...added.map((l) => `+${l}`), ''].join('\n');
const renamed = (from: string, to: string) => [`diff --git a/${from} b/${to}`, 'similarity index 100%', `rename from ${from}`, `rename to ${to}`, ''].join('\n');

/** Runs one head against the scoped declaration and reports which spaces Brain was asked about. */
async function scoped(diff: string, yml = SCOPED_YML) {
  const h = gateHarness();
  h.bitbucket.diff = diff;
  h.bitbucket.files.set('ripple.yml', yml);
  const outcome = await check(h);
  return { h, outcome, downstream: h.brain.requests[0]?.service.downstream ?? null, request: h.brain.requests[0] };
}

test('scope: a touched declared path affects only its space', async () => {
  const { downstream, request } = await scoped(diffOf('api/users.ts', ['a'], ['b']));
  assert.deepEqual(downstream, ['MOB']);
  assert.ok(request?.diff.findings.some((f) => f.ruleId === 'R1.declared-path' && f.kind === 'DECLARED_PATH' && f.severity === 'HIGH'));
});

test('scope: a change outside every declared path is not sensitive and Brain is never asked', async () => {
  const { h, outcome } = await scoped(diffOf('src/app.ts', ['a'], ['b']));
  assert.equal(outcome.state, 'NO_SENSITIVE_SURFACE');
  assert.equal(h.brain.requests.length, 0);
});

test('scope: a rename is judged by the old name, and by the new name', async () => {
  assert.deepEqual((await scoped(renamed('api/old.ts', 'lib/new.ts'))).downstream, ['MOB'], 'old name matched');
  assert.deepEqual((await scoped(renamed('lib/x.ts', 'api/x.ts'))).downstream, ['MOB'], 'new name matched');
});

test('scope: docs, comment-only and binary changes under a declared path still count', async () => {
  assert.deepEqual((await scoped(diffOf('api/docs/guide.md', ['old'], ['new']))).downstream, ['MOB'], 'docs');
  assert.deepEqual((await scoped(diffOf('api/users.ts', ['// old'], ['// new']))).downstream, ['MOB'], 'comment only');
  const binary = ['diff --git a/api/logo.png b/api/logo.png', 'index 1..2 100644', 'Binary files a/api/logo.png and b/api/logo.png differ', ''].join('\n');
  assert.deepEqual((await scoped(binary)).downstream, ['MOB'], 'binary');
});

test('scope: a truncated diff affects every space', async () => {
  const huge = diffOf('src/ui.ts', [], ['x'.repeat(MAX_DIFF_CHARS)]);
  assert.deepEqual((await scoped(huge)).downstream, ['MPLAT', 'MOB']);
});

test('scope: an edit to ripple.yml affects every space', async () => {
  const emptied = diffOf('ripple.yml', ['downstream: [MPLAT, MOB]'], ['downstream: []']);
  const { downstream } = await scoped(emptied, RIPPLE_YML);
  assert.deepEqual(downstream, ['MPLAT', 'MOB']);
});

test('scope: more findings than MAX_FINDINGS does not drop affected spaces', async () => {
  const many = Array.from({ length: 60 }, (_, i) => diffOf(`api/file${i}.ts`, ['a'], ['b'])).join('');
  const { request } = await scoped(many);
  assert.deepEqual(request?.service.downstream, ['MPLAT', 'MOB'], 'the cap makes every space affected rather than hiding one');
  assert.equal(request?.diff.findings.length, 50);
  assert.equal(request?.diff.truncated, true);

  const withSecurity = Array.from({ length: 55 }, (_, i) => diffOf(`src/auth/t${i}.ts`, [], ['jwt.sign(x)'])).join('') + diffOf('api/z.ts', ['a'], ['b']);
  assert.deepEqual((await scoped(withSecurity)).downstream, ['MPLAT', 'MOB']);
});

test('scope: approvals declared for an affected space are sent to Brain', async () => {
  const yml = ['service:', '  id: auth-service', '  jiraSpaceKey: PLAT', 'downstream:', '  - MPLAT', "  - { space: MOB, approvals: 2, paths: ['api/**'] }", ''].join('\n');
  const { request } = await scoped(diffOf('api/users.ts', ['a'], ['b']), yml);
  assert.deepEqual(request?.service.approvals, { MOB: 2 });
  assert.deepEqual(request?.service.downstream, ['MOB']);
});

// --- strict declaration parsing -----------------------------------------------------

test('declaration: unknown keys, out-of-range approvals, empty paths and conflicting duplicates all fail closed', () => {
  const bad = [
    'service: { id: x, jiraSpaceKey: PLAT }\ndownstream:\n  - { space: MOB, colour: red }\n',
    'service: { id: x, jiraSpaceKey: PLAT, extra: 1 }\n',
    'service: { id: x, jiraSpaceKey: PLAT }\nownership: x\n',
    'service: { id: x, jiraSpaceKey: PLAT }\ndownstream:\n  - { space: MOB, approvals: 0 }\n',
    'service: { id: x, jiraSpaceKey: PLAT }\ndownstream:\n  - { space: MOB, approvals: 6 }\n',
    'service: { id: x, jiraSpaceKey: PLAT }\ndownstream:\n  - { space: MOB, paths: [] }\n',
    'service: { id: x, jiraSpaceKey: PLAT }\ndownstream:\n  - MOB\n  - { space: MOB, approvals: 2 }\n',
    "service: { id: x, jiraSpaceKey: PLAT }\ndownstream:\n  - { space: MOB, paths: [''] }\n",
  ];
  for (const yml of bad) assert.equal(parseRippleYml(yml).ok, false, yml);
});

test('declaration: the same space declared twice with identical settings is fine', () => {
  const parsed = parseRippleYml('service: { id: x, jiraSpaceKey: PLAT }\ndownstream:\n  - MOB\n  - { space: MOB }\n');
  assert.ok(parsed.ok);
  assert.deepEqual(parsed.value.rules.map((rule) => rule.spaceKey), ['MOB']);
});

test('declaration: a broken ripple.yml fails the head closed, even for a trivial change', async () => {
  const h = gateHarness();
  h.bitbucket.diff = diffOf('README.md', ['a'], ['b']);
  h.bitbucket.files.set('ripple.yml', 'service: { id: x, jiraSpaceKey: PLAT }\ndownstream:\n  - { space: MOB, approvals: 6 }\n');
  const outcome = await check(h);
  assert.deepEqual([outcome.status, outcome.state], ['FAILED', 'ANALYSIS_FAILED']);
  assert.equal(h.brain.requests.length, 0);
});

// --- globs ----------------------------------------------------------------------------------

test('glob: a pathological pattern against a long path completes quickly and correctly', () => {
  const start = performance.now();
  const hostile = compileGlob('*a'.repeat(90) + '*b');
  assert.ok(hostile);
  assert.equal(globMatches(hostile, 'a'.repeat(20_000)), false);
  const deep = compileGlob('**/'.repeat(50) + 'x');
  assert.ok(deep);
  assert.equal(globMatches(deep, 'a/'.repeat(10_000) + 'y'), false);
  const marks = compileGlob('?'.repeat(MAX_GLOB_CHARS));
  assert.ok(marks);
  assert.equal(globMatches(marks, 'a'.repeat(5_000)), false);
  assert.ok(performance.now() - start < 2_000, 'matching is linear, not exponential');
});

test('glob: the wildcards mean what ripple.yml documents', () => {
  const g = (source: string, path: string) => globMatches(compileGlob(source) ?? (() => { throw new Error(source); })(), path);
  assert.equal(g('api/**', 'api/a/b/c.ts'), true);
  assert.equal(g('vendor/lib/**', 'vendor/lib'), true, 'the directory itself: a submodule is one entry at that path');
  assert.equal(g('vendor/lib/**', 'vendor/libx'), false, 'but not a sibling that shares the prefix');
  assert.equal(g('vendor/lib/*', 'vendor/lib'), false, 'only a trailing double star takes the directory in');
  assert.equal(g('**/lib/**', 'a/b/lib'), true);
  assert.equal(g('api/*', 'api/a/b.ts'), false, 'a single star does not cross a slash');
  assert.equal(g('api/*.ts', 'api/a.ts'), true);
  assert.equal(g('**/*.sql', 'db/migrations/1.sql'), true);
  assert.equal(g('**/*.sql', '1.sql'), true, 'a double star then a slash also matches at the root');
  assert.equal(g('a?c', 'abc'), true);
  // A character is one, however many units it takes: also where the pattern names it.
  assert.equal(g('📦/**', '📦/a.ts'), true);
  assert.equal(g('a?c', 'a📦c'), true);
  assert.equal(g('a?c', 'a/c'), false);
  assert.equal(g('a.c', 'abc'), false, 'dots are literal');
  assert.equal(g('src/(x)', 'src/(x)'), true, 'other characters are literal');
});

// --- contributors ----------------------------------------------------------------------------

test('contributors: a failed lookup fails the head closed and Brain is never asked', async () => {
  const h = gateHarness();
  h.bitbucket.diff = TOKEN_DIFF;
  h.bitbucket.files.set('ripple.yml', RIPPLE_YML);
  h.bitbucket.contributors = err({ kind: 'UPSTREAM', message: 'read commits: HTTP 503' });
  const outcome = await check(h);
  assert.equal(outcome.state, 'ANALYSIS_FAILED');
  assert.match(outcome.message, /DIFF_UNAVAILABLE/);
  assert.equal(h.brain.requests.length, 0);
});

test('contributors: the lookup reaches Brain as co-authors, by account where known and by name otherwise', async () => {
  const h = gateHarness();
  h.bitbucket.diff = TOKEN_DIFF;
  h.bitbucket.files.set('ripple.yml', RIPPLE_YML);
  const author = parseAccountId('712020:pat');
  assert.ok(author);
  h.bitbucket.contributors = ok({ accountIds: [author], names: ['Mia'] });
  await check(h);
  assert.deepEqual(h.brain.requests[0]?.pullRequest.coAuthors, { accountIds: [author], names: ['Mia'] });
});

test('contributors: authors and Co-authored-by trailers are folded into accounts and names', () => {
  const folded = contributorsOf([
    { message: 'fix\n\nCo-authored-by: Mia Lee <mia@example.test>', author: { user: { account_id: '712020:pat' } } },
    { message: 'tidy', author: { raw: 'Sam Ortiz <sam@example.test>' } },
  ]);
  assert.ok(folded.ok);
  assert.deepEqual(folded.value.accountIds, ['712020:pat']);
  assert.deepEqual(folded.value.names, ['Mia Lee', 'Sam Ortiz']);
  assert.equal(contributorsOf([{ message: 'x', author: { raw: '<only@email.test>' } }]).ok, false, 'an unattributable author fails closed');
  const emailTrailer = contributorsOf([{ message: 'x\n\nCo-authored-by: <nameless@example.test>', author: { user: { account_id: '712020:a' } } }]);
  assert.ok(emailTrailer.ok && emailTrailer.value.names.includes('<nameless@example.test>'));
});

// --- audit seals ------------------------------------------------------------------------------

test('audit: every event carries a seal that verifies, and a changed event does not', async () => {
  const h = await twoApprovals();
  await decisionPost(h, signoff(MPLAT, 'alice'));
  await decisionPost(h, signoff(MPLAT, 'bob'));
  assert.ok(h.store.audit.length > 3);
  for (const event of h.store.audit) {
    assert.equal(event.keyId, TEST_KEY.id);
    assert.equal(auditSealHolds(event, [TEST_KEY]), true, event.type);
  }
  const signed = h.store.audit.find((event) => event.type === 'SIGNOFF_RECORDED');
  assert.ok(signed);
  assert.equal(auditSealHolds({ ...signed, at: parseIsoTimestamp('2030-01-01T00:00:00.000Z') ?? signed.at }, [TEST_KEY]), false, 'a changed time');
  assert.equal(auditSealHolds({ ...signed, headSha: SHA_B }, [TEST_KEY]), false, 'a changed commit');
  assert.equal(auditSealHolds(signed, [OTHER_KEY]), false, 'a different key');
});


test('tamper: relaxing a stored verdict (fewer approvals, a space removed, a wider roster) makes the merge check FAIL', async () => {
  const relax: ((v: CompleteVerdict) => CompleteVerdict)[] = [
    (v) => ({ ...v, signoffRequirements: v.signoffRequirements.map((r) => ({ ...r, approvals: 1 })) }),
    (v) => ({ ...v, signoffRequirements: [] }),
    (v) => ({ ...v, signoffRequirements: v.signoffRequirements.map((r) => ({ ...r, roster: { status: 'VERIFIED', members: [person('stranger')] } })) }),
  ];
  for (const change of relax) {
    const h = gateHarness();
    await analysed(h, mplatOnly(2));
    await decisionPost(h, signoff(MPLAT, 'one'));
    const record = h.store.records.get(analysisKeyString(KEY));
    assert.ok(record && 'verdict' in record);
    h.store.records.set(analysisKeyString(KEY), { ...record, verdict: change(record.verdict) });
    const outcome = await evaluateMergeCheck(h.deps, checkEvent);
    assert.equal(outcome.status, 'FAILED');
    assert.ok(outcome.message.startsWith('BLOCKED: ATTESTATION_INVALID'), outcome.message);
  }
});

test('attestation: an unattested verdict is refused whether pushed or returned inline, and so is one for another commit', async () => {
  const ask = async (verdict: Verdict) => {
    const h = gateHarness();
    h.bitbucket.diff = TOKEN_DIFF;
    h.bitbucket.files.set('ripple.yml', RIPPLE_YML);
    h.brain.respond = (request) => ok({ v: 'v1', key: request.key, state: 'COMPLETE', verdict });
    return (await evaluateMergeCheck(h.deps, checkEvent)).state;
  };
  assert.equal(await ask(attestVerdict(verdictFixture(), TEST_KEY)), 'SIGNOFF_REQUIRED');
  assert.equal(await ask(verdictFixture()), 'ANALYSIS_FAILED');
  assert.equal(await ask(attestVerdict(verdictFixture(), OTHER_KEY)), 'ANALYSIS_FAILED');
  assert.equal(await ask(attestVerdict({ ...verdictFixture(), key: KEY_B, signoffRequirements: [] }, TEST_KEY)), 'ANALYSIS_FAILED');

  const h = gateHarness();
  h.bitbucket.diff = TOKEN_DIFF;
  h.bitbucket.files.set('ripple.yml', RIPPLE_YML);
  await evaluateMergeCheck(h.deps, checkEvent);
  assert.equal((await post(h, GATE_ROUTES.verdict, { verdict: verdictFixture() })).status, 401);
});

test('declaration: glob forms that could never match are refused instead of leaving a space ungated', () => {
  for (const path of ['/api/**', './api/**', '../api', '!api/**', 'src/{a,b}/**', 'src\\\\api', 'api/', 'api//**', 'a/./b/**', 'a/../b/**', 'api/.', 'api/..', '**/', 'api/** ', ' api/**']) assert.equal(compileGlob(path), null, path);
  for (const path of ['api/**', 'app/[id]/page.tsx', '.github/**', '**/*.sql', 'a/..b/**', '.../a']) assert.notEqual(compileGlob(path), null, path);
});

test('contributors: a bot or deleted user with no account id is excluded by name, not an error', () => {
  const folded = contributorsOf([{ message: 'x\n\n  Co-Authored-By: Mia Dev <m@x>\r\n', author: { raw: 'Bot <b@x>', user: { display_name: 'Build Bot' } } }]);
  assert.deepEqual(folded, ok({ accountIds: [], names: ['Build Bot', 'Mia Dev'] }));
  assert.equal(contributorsOf([{ message: 'x', author: { raw: '' } }]).ok, false);
});

test('context: an unparseable workspace field is ignored, but two that disagree establish nothing', () => {
  const ws = TEST_PR.workspaceUuid;
  const other = '99999999-9999-4999-8999-999999999999';
  const arn = `ari:cloud:bitbucket::workspace/${ws}`;
  assert.equal(workspaceFromContext({ workspaceId: 'acme', installContext: arn }), ws);
  assert.equal(workspaceFromContext({ extension: { workspace: { uuid: `{${ws}}` } } }), ws);
  assert.equal(workspaceFromContext({ workspaceId: other, installContext: arn }), null);
  assert.equal(workspaceFromContext({ workspaceId: 'acme' }), null);
});

test('tamper: a genuine record of one commit, stored under another commit, counts for nothing there', async () => {
  const h = await cleared();
  const genuine = h.store.records.get(analysisKeyString(KEY));
  assert.ok(genuine);
  assert.equal((await check(h)).status, 'PASSED');
  h.bitbucket.headSha = SHA_B;
  // Also with nothing to sign, and with a record that never had a verdict: neither has a sign-off to check.
  const unsigned = attestVerdict({ ...verdictFixture(), signoffRequirements: [] }, TEST_KEY) as CompleteVerdict;
  const free = { ...genuine, state: 'CLEARED', verdict: unsigned, signoffs: [] } as typeof genuine;
  const harmless = { v: 'v1', key: KEY, state: 'NO_SENSITIVE_SURFACE', createdAt: AT, updatedAt: AT } as typeof genuine;
  for (const moved of [genuine, free, harmless, { ...free, key: KEY_B } as typeof genuine]) {
    h.store.records.set(analysisKeyString(KEY_B), moved);
    const outcome = await check(h);
    assert.equal(outcome.status, 'FAILED');
    assert.ok(outcome.message.startsWith('BLOCKED: ATTESTATION_INVALID'), outcome.message);
  }
});

test('findings: a path at any length git allows still gives a request the contract accepts, and still blocks', async () => {
  for (const length of [900, 990, 1001, 4000]) {
    const h = gateHarness();
    h.bitbucket.files.set('ripple.yml', RIPPLE_YML);
    const path = `src/auth/${'x'.repeat(length)}.ts`;
    h.bitbucket.diff = [`diff --git a/${path} b/${path}`, `--- a/${path}`, `+++ b/${path}`, '@@ -1 +1 @@', '-a()', '+b()', ''].join('\n');
    assert.equal((await evaluateMergeCheck(h.deps, checkEvent)).state, 'ANALYSIS_PENDING');
    const decoded = decodeJson(analyzeRequestSchema, JSON.stringify(h.brain.requests[0]));
    assert.ok(decoded.ok, decoded.ok ? '' : `${length}: ${decoded.error.message}`);
    assert.deepEqual(decoded.value.service.downstream, ['MPLAT', 'MOB']);
  }
});

test('intake: an answer lost on the way back never overwrites the decision that arrived meanwhile', async () => {
  for (const attempt of [1, 2, 3]) {
    for (const decided of ['SIGNOFF_REQUIRED', 'RISK_ACCEPTED', 'CLEARED'] as const) {
      const h = gateHarness();
      h.bitbucket.diff = TOKEN_DIFF;
      h.bitbucket.files.set('ripple.yml', RIPPLE_YML);
      const real = h.deps.brain.analyze.bind(h.deps.brain);
      let calls = 0;
      h.deps.brain.analyze = async (request) => {
        calls += 1;
        if (calls < attempt) return err({ kind: 'UNREACHABLE', message: 'timeout' });
        await real(request);
        // Brain queued it, finished and told Gate, and only then does the call time out.
        await pushVerdict(h, verdictFixture([MOB]));
        if (decided === 'RISK_ACCEPTED') await decisionPost(h, riskDecision());
        if (decided === 'CLEARED') for (const space of [MPLAT, MOB]) await decisionPost(h, signoff(space, 'alice'));
        return err({ kind: 'UNREACHABLE', message: 'timeout' });
      };
      for (let n = 0; n < attempt; n += 1) {
        await check(h);
        h.clock.now = new Date(h.clock.now.getTime() + 10 * 60_000);
      }
      assert.equal((await h.store.getRecord(KEY))?.state, decided, `attempt ${attempt}`);
      assert.equal((await check(h)).state, decided);
    }
  }
});

test('intake: a caller that decided by an old pointer does not move a newer one back', async () => {
  const h = gateHarness();
  await analysed(h);
  // Caller 1 has read head A and the pointer, which is A. Then B is pushed and evaluated.
  const getPointer = h.store.getPointer.bind(h.store);
  let first = true;
  h.store.getPointer = async (pr) => {
    const pointer = await getPointer(pr);
    if (first) {
      first = false;
      h.bitbucket.headSha = SHA_B;
      await check(h);
    }
    return pointer;
  };
  await check(h);
  assert.equal((await getPointer(TEST_PR))?.headSha, SHA_B);
  assert.ok(!h.store.audit.some((event) => event.type === 'HEAD_SUPERSEDED' && event.newHeadSha === SHA_A));
});

test('sign-off: one person sending many approvals at once uses one slot, and the second approver still finds theirs', async () => {
  const h = gateHarness();
  await analysed(h, mplatOnly(2));
  const decisions = Array.from({ length: 12 }, (_, n) => signoffFor({ spaceKey: MPLAT, signer: person('mia'), key: KEY, decidedAt: `2026-11-26T10:05:${10 + n}.000Z` as IsoTimestamp }));
  await Promise.all(decisions.map((decision) => decisionPost(h, decision)));
  assert.equal(slotsOf(h, MPLAT).size, 1);
  assert.equal(h.store.audit.filter((event) => event.type === 'SIGNOFF_RECORDED').length, 1);
  assert.equal((await decisionPost(h, signoff(MPLAT, 'mo'))).body['outcome'], 'APPLIED');
  assert.equal((await check(h)).status, 'PASSED');
});

test('override: the record does not grow with the signatures given before it, and still shows them', async () => {
  const h = gateHarness();
  await analysed(h, mplatOnly(3));
  for (const who of ['mia', 'mo']) await decisionPost(h, signoff(MPLAT, who));
  assert.equal((await decisionPost(h, riskDecision())).body['outcome'], 'APPLIED');
  const record = stored(h);
  assert.ok(record?.state === 'RISK_ACCEPTED');
  assert.deepEqual(record.signoffs, [], 'they are in their slots');
  const read = await h.store.getRecord(KEY);
  assert.ok(read?.state === 'RISK_ACCEPTED');
  assert.deepEqual(read.signoffs.map((entry) => entry.signer.displayName), ['mia', 'mo']);
  assert.equal((await check(h)).status, 'PASSED');
});

test('declaration: no edit of ripple.yml gets past the owners it names, whatever the edit looks like', async () => {
  const edits: [string, string][] = [
    ['a line of dashes', '+---'],
    ['a comment', '+# nothing to see'],
    ['a line of dashes taken away', '----'],
    ['what looks like a comment in code', '+// x'],
    ['what looks like SQL', '+-- x'],
    ['a blank line', '+'],
    ['a one-line document', '---- {service: {id: a, jiraSpaceKey: PLAT}, downstream: [MOB]}\n+--- {service: {id: a, jiraSpaceKey: PLAT}, downstream: []}'],
  ];
  for (const [label, lines] of edits) {
    for (const path of ['ripple.yml', 'ripple.yaml']) {
      const h = gateHarness();
      h.bitbucket.files.set(path, RIPPLE_YML);
      const [removed, added] = ['-', '+'].map((sign) => lines.split('\n').filter((line) => line.startsWith(sign)).length);
      h.bitbucket.diff = `diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n@@ -1,${removed} +1,${added} @@\n${lines}\n`;
      const outcome = await check(h);
      assert.deepEqual([outcome.status, outcome.state], ['FAILED', 'ANALYSIS_PENDING'], `${label} in ${path}`);
    }
  }
  // Its mode, or a rename out of the way, is an edit too. A file of that name elsewhere is not this one.
  for (const diff of ['diff --git a/ripple.yml b/ripple.yml\nold mode 100644\nnew mode 100755\n', 'diff --git a/ripple.yml b/x.yml\nsimilarity index 100%\nrename from ripple.yml\nrename to x.yml\n']) {
    const h = gateHarness();
    h.bitbucket.files.set('ripple.yml', RIPPLE_YML);
    h.bitbucket.diff = diff;
    assert.equal((await check(h)).status, 'FAILED', diff);
  }
  const elsewhere = gateHarness();
  elsewhere.bitbucket.files.set('ripple.yml', RIPPLE_YML);
  elsewhere.bitbucket.diff = 'diff --git a/sub/ripple.yml b/sub/ripple.yml\n--- a/sub/ripple.yml\n+++ b/sub/ripple.yml\n@@ -0,0 +1 @@\n+---\n';
  assert.equal((await check(elsewhere)).status, 'INELIGIBLE');
});

test('intake: a verdict that arrives while the next attempt still reads Bitbucket is not overwritten, whatever attempt it is', async () => {
  for (const attempts of [1, 2]) {
    const h = gateHarness();
    h.bitbucket.diff = TOKEN_DIFF;
    h.bitbucket.files.set('ripple.yml', RIPPLE_YML);
    for (let n = 0; n < attempts; n += 1) {
      await check(h);
      h.clock.now = new Date(h.clock.now.getTime() + 4 * 60_000);
    }
    const contributors = h.bitbucket.getContributors.bind(h.bitbucket);
    h.bitbucket.getContributors = async () => {
      h.bitbucket.getContributors = contributors;
      await pushVerdict(h, verdictFixture([MOB]));
      for (const space of [MPLAT, MOB]) await decisionPost(h, signoff(space, 'alice'));
      return contributors();
    };
    h.deps.brain.analyze = async () => err({ kind: 'UNREACHABLE', message: 'timeout' });
    const outcome = await check(h);
    assert.deepEqual([outcome.status, outcome.state], ['PASSED', 'CLEARED'], `${attempts} attempts before`);
    assert.equal((await h.store.getRecord(KEY))?.state, 'CLEARED');
  }
});

test('intake: no outage, however long, blocks a commit for good', async () => {
  // Nothing answers for an hour, in whatever way. Checks keep coming.
  const outages: ((h: GateHarness) => void)[] = [
    (h) => (h.deps.brain.analyze = async () => err({ kind: 'UNREACHABLE', message: 'timeout' })),
    (h) => (h.deps.brain.analyze = async (request) => ok({ v: 'v1', key: request.key, state: 'IN_PROGRESS' }) as never),
    (h) => (h.bitbucket.getDiff = async () => err({ kind: 'RATE_LIMITED', message: 'read diff: HTTP 429' })),
    (h) => (h.bitbucket.contributors = err({ kind: 'UPSTREAM', message: 'HTTP 503' })),
  ];
  for (const [index, fail] of outages.entries()) {
    const h = gateHarness();
    h.bitbucket.diff = TOKEN_DIFF;
    h.bitbucket.files.set('ripple.yml', RIPPLE_YML);
    const { analyze } = h.deps.brain;
    let asked = 0;
    fail(h);
    const failing = h.deps.brain.analyze.bind(h.deps.brain);
    h.deps.brain.analyze = async (request) => ((asked += 1), failing(request));
    for (let minute = 0; minute <= 60; minute += 1) {
      await check(h);
      h.clock.now = new Date(h.clock.now.getTime() + 60_000);
    }
    assert.ok(asked <= 8, `outage ${index}: asked ${asked} times in an hour, not on every check`);
    Reflect.deleteProperty(h.bitbucket, 'getDiff');
    h.bitbucket.contributors = ok({ accountIds: [], names: [] });
    let recovered = false;
    h.deps.brain.analyze = async (request) => ((recovered = true), analyze.call(h.deps.brain, request));
    for (let minute = 0; minute <= 16; minute += 1) {
      await check(h);
      h.clock.now = new Date(h.clock.now.getTime() + 60_000);
    }
    assert.ok(recovered, `outage ${index}: Brain is asked again`);
    await pushVerdict(h, verdictFixture());
    assert.equal((await h.store.getRecord(KEY))?.state, 'SIGNOFF_REQUIRED');
  }
  // What cannot help is not tried again.
  const broken = gateHarness();
  broken.bitbucket.diff = TOKEN_DIFF;
  broken.bitbucket.files.set('ripple.yml', 'service: {}');
  for (let hour = 0; hour < 5; hour += 1) {
    await check(broken);
    broken.clock.now = new Date(broken.clock.now.getTime() + 3_600_000);
  }
  assert.equal(broken.bitbucket.calls.diff, 1);
});

test('audit: a decision that counts but was never put on record is, by the next retry or the next merge check', async () => {
  for (const repair of ['retry', 'merge check'] as const) {
    for (const what of ['sign-off', 'override'] as const) {
      const h = gateHarness();
      await analysed(h, mplatOnly(1));
      const decision = what === 'sign-off' ? signoff(MPLAT, 'mia') : riskDecision();
      const type = what === 'sign-off' ? 'SIGNOFF_RECORDED' : 'RISK_ACCEPTED';
      const append = h.store.appendAudit.bind(h.store);
      h.store.appendAudit = async (event) => {
        if (event.type === type) throw new Error('KVS: 429');
        return append(event);
      };
      assert.equal((await decisionPost(h, decision)).status, 500, 'the caller learns that it has to try again');
      const entries = () => h.store.audit.filter((event) => event.type === type);
      assert.equal(entries().length, 0);
      h.store.appendAudit = append;
      // A retry is a new decision, at another time: what goes on record is the one that counts.
      if (repair === 'retry') await decisionPost(h, what === 'sign-off' ? signoffFor({ spaceKey: MPLAT, signer: person('mia'), key: KEY, decidedAt: '2026-11-26T11:00:00.000Z' as IsoTimestamp }) : riskDecision());
      if (repair === 'retry') assert.equal(entries().length, 1, `${what}: by the retry alone`);
      for (let n = 0; n < 2; n += 1) assert.equal((await check(h)).status, 'PASSED');
      const [entry, ...more] = entries();
      assert.deepEqual([entry?.at, more.length], [AT, 0], `${what}, by ${repair}`);
      assert.ok(entry !== undefined && auditSealHolds(entry, [TEST_KEY]));
    }
  }
});

test('audit: a merge is not let through while what it stands on cannot be put on record', async () => {
  const h = gateHarness();
  await analysed(h, mplatOnly(1));
  const append = h.store.appendAudit.bind(h.store);
  h.store.appendAudit = async (event) => {
    if (event.type === 'SIGNOFF_RECORDED') throw new Error('KVS: 503');
    return append(event);
  };
  await decisionPost(h, signoff(MPLAT, 'mia'));
  await assert.rejects(check(h));
});

test('panel: says that Ripple will try again exactly if it will', async () => {
  for (const [yml, diff, willRetry] of [['service: {}', TOKEN_DIFF, false], [RIPPLE_YML, null, true]] as const) {
    const h = gateHarness();
    h.bitbucket.files.set('ripple.yml', yml);
    if (diff === null) h.bitbucket.getDiff = async () => err({ kind: 'UPSTREAM', message: 'HTTP 503' });
    else h.bitbucket.diff = diff;
    for (let n = 0; n < 5; n += 1) await check(h);
    const panel = await getPanelView(h.deps, { pr: TEST_PR, viewer: person('alice').accountId });
    assert.ok(panel.status === 'READY');
    assert.deepEqual([panel.willRetry], [willRetry], yml);
  }
});
