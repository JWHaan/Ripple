/**
 * RIPPLE-V3 / V8 at merge time: every sign-off a passing record counts is re-checked against Brain's
 * live roster, and anything short of a sealed "still a member" for this check blocks the merge.
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  GATE_ROUTES,
  attest,
  attestVerdict,
  decodeJson,
  err,
  factsOf,
  ok,
  signRequest,
  verdictSchema,
  type Decision,
  type IsoTimestamp,
  type RosterMember,
  type SpaceKey,
  type Verdict,
} from '@ripple/contracts';
import { fixtureText } from '@ripple/contracts/fixtures';
import { decideLive, evaluateMergeCheck, liveRosterFailure, signoffsToRecheck } from './merge-check.ts';
import { getPanelView } from './panel.ts';
import { handlePullRequestEvent } from './pr-hook.ts';
import { handleGateRequest } from './router.ts';
import { OTHER_KEY, RIPPLE_YML, SHA_A, SHA_B, TEST_KEY, TEST_PR, TOKEN_DIFF, gateHarness, rostered, sealedRosterAnswer, type GateHarness } from './testing/fakes.ts';
import type { MergeCheckEvent, PullRequestEvent } from './types.ts';

const wrapped = { workspace: { uuid: `{${TEST_PR.workspaceUuid}}` }, repository: { uuid: `{${TEST_PR.repoUuid}}` } };
const checkEvent: MergeCheckEvent = { ...wrapped, pullrequest: { id: TEST_PR.prId }, trigger: { type: 'on-merge' } };
const prEvent = { ...wrapped, eventType: 'avi:bitbucket:updated:pullrequest', pullrequest: { id: TEST_PR.prId } } as unknown as PullRequestEvent;
const KEY_A = { ...TEST_PR, headSha: SHA_A };
const SIGNER = { accountId: '712020:mob-lead', displayName: 'mob-lead' } as unknown as RosterMember;
const at = '2026-11-26T10:05:00.000Z' as IsoTimestamp;

function verdict(): Verdict {
  const decoded = decodeJson(verdictSchema, fixtureText('verdict-complete'));
  assert.ok(decoded.ok);
  return rostered({ ...decoded.value, key: { ...decoded.value.key, headSha: SHA_A } }, ['MOB']);
}

async function post(h: GateHarness, path: string, payload: object) {
  const body = JSON.stringify(payload);
  const headers = signRequest({ method: 'POST', path, body }, TEST_KEY, h.clock.now.getTime());
  const response = await handleGateRequest(h.deps, { method: 'POST', userPath: path, headers, body });
  return JSON.parse(response.body) as { state?: string };
}

const signoff = (spaceKey: string): Decision => {
  const body = { type: 'SIGNOFF' as const, key: KEY_A, spaceKey: spaceKey as SpaceKey, signer: SIGNER, authorization: 'ROSTER_MEMBER' as const, decidedAt: at };
  return { ...body, attestation: attest(factsOf(body), TEST_KEY) };
};

/** A head analysed and signed by every space it needs: CLEARED. */
async function cleared(): Promise<GateHarness> {
  const h = gateHarness();
  h.bitbucket.diff = TOKEN_DIFF;
  h.bitbucket.files.set('ripple.yml', RIPPLE_YML);
  await handlePullRequestEvent(h.deps, prEvent);
  await post(h, GATE_ROUTES.verdict, { v: 'v1', verdict: attestVerdict(verdict(), TEST_KEY) });
  await post(h, GATE_ROUTES.decision, { v: 'v1', decision: signoff('MPLAT') });
  assert.equal((await post(h, GATE_ROUTES.decision, { v: 'v1', decision: signoff('MOB') })).state, 'CLEARED');
  return h;
}

const record = async (h: GateHarness) => {
  const found = await h.store.getRecord(KEY_A);
  assert.ok(found);
  return found;
};

test('live roster: a fully signed commit passes only after Brain confirms each signer, once each, for this commit', async () => {
  const h = await cleared();
  const outcome = await evaluateMergeCheck(h.deps, checkEvent);
  assert.deepEqual([outcome.status, outcome.state], ['PASSED', 'CLEARED']);
  assert.equal(h.brain.rosterChecks.length, 1);
  const [asked] = h.brain.rosterChecks;
  assert.ok(asked);
  assert.deepEqual(asked.key, KEY_A);
  assert.deepEqual(asked.signers, [
    { spaceKey: 'MPLAT', accountId: '712020:mob-lead' },
    { spaceKey: 'MOB', accountId: '712020:mob-lead' },
  ]);
  assert.match(asked.nonce, /^[0-9a-f-]{36}$/);
});

test('live roster (V8): a signer who has left the team since signing blocks the merge with SIGNER_REVOKED', async () => {
  const h = await cleared();
  h.brain.liveRoster.set('MOB 712020:mob-lead', 'REVOKED');
  const outcome = await evaluateMergeCheck(h.deps, checkEvent);
  assert.deepEqual([outcome.status, outcome.state], ['FAILED', 'CLEARED']);
  assert.match(outcome.message, /^BLOCKED: SIGNER_REVOKED: mob-lead \(MOB\) signed off on this commit but is no longer on the owner roster/);
  assert.doesNotMatch(outcome.message, /MPLAT/, 'only the revoked sign-off is named');
  const audited = h.store.audit.filter((event) => event.type === 'MERGE_CHECK_EVALUATED').at(-1);
  assert.ok(audited?.type === 'MERGE_CHECK_EVALUATED' && audited.passed === false);
});

test('live roster: a nonce is fresh per check, so each check asks again and a revocation applies at once', async () => {
  const h = await cleared();
  assert.equal((await evaluateMergeCheck(h.deps, checkEvent)).status, 'PASSED');
  h.brain.liveRoster.set('MPLAT 712020:mob-lead', 'REVOKED');
  assert.equal((await evaluateMergeCheck(h.deps, checkEvent)).status, 'FAILED');
  h.brain.liveRoster.clear();
  assert.equal((await evaluateMergeCheck(h.deps, checkEvent)).status, 'PASSED');
  const nonces = new Set(h.brain.rosterChecks.map((request) => request.nonce));
  assert.equal(nonces.size, 3);
});

test('live roster: fails closed when Brain is unreachable, refuses, or throws', async () => {
  const h = await cleared();
  for (const failure of [
    { kind: 'UNREACHABLE', message: 'connect ETIMEDOUT' },
    { kind: 'REJECTED', status: 503, code: 'NOT_PAIRED', message: 'Ripple is not paired' },
    { kind: 'MALFORMED_RESPONSE', status: 200, message: 'bad json' },
  ] as const) {
    h.brain.rosterAnswer = () => err(failure);
    const outcome = await evaluateMergeCheck(h.deps, checkEvent);
    assert.equal(outcome.status, 'FAILED', failure.kind);
    assert.match(outcome.message, /^BLOCKED: LIVE_ROSTER_UNAVAILABLE: /, failure.kind);
  }
  h.brain.rosterAnswer = () => {
    throw new Error('socket hang up');
  };
  const thrown = await evaluateMergeCheck(h.deps, checkEvent);
  assert.equal(thrown.status, 'FAILED');
  assert.match(thrown.message, /socket hang up/);
});

test('live roster: an unverifiable live roster, or a signer left out of the answer, blocks', async () => {
  const h = await cleared();
  h.brain.liveRoster.set('MOB 712020:mob-lead', 'UNVERIFIABLE');
  const unverifiable = await evaluateMergeCheck(h.deps, checkEvent);
  assert.equal(unverifiable.status, 'FAILED');
  assert.match(unverifiable.message, /^BLOCKED: UNVERIFIABLE_DOWNSTREAM_OWNER: .*mob-lead \(MOB\)/);

  h.brain.liveRoster.clear();
  h.brain.rosterAnswer = (request) => ok(sealedRosterAnswer({ ...request, signers: request.signers.slice(0, 1) }, TEST_KEY, () => 'MEMBER'));
  const partial = await evaluateMergeCheck(h.deps, checkEvent);
  assert.equal(partial.status, 'FAILED');
  assert.match(partial.message, /^BLOCKED: UNVERIFIABLE_DOWNSTREAM_OWNER: .*mob-lead \(MOB\)/);
});

test('live roster: an answer that is forged, replayed, or about another commit counts for nothing', async () => {
  const h = await cleared();
  // Sealed under a key that is not the pairing's.
  h.brain.rosterKey = OTHER_KEY;
  assert.match((await evaluateMergeCheck(h.deps, checkEvent)).message, /^BLOCKED: ATTESTATION_INVALID: the live roster answer/);
  h.brain.rosterKey = TEST_KEY;

  // A genuine answer to an earlier check, replayed.
  const earlier = sealedRosterAnswer({ ...h.brain.rosterChecks[0]!, nonce: 'an-earlier-check-nonce-0001' }, TEST_KEY, () => 'MEMBER');
  h.brain.rosterAnswer = () => ok(earlier);
  assert.match((await evaluateMergeCheck(h.deps, checkEvent)).message, /^BLOCKED: ATTESTATION_INVALID: /);

  // A genuine answer about another commit.
  h.brain.rosterAnswer = (request) => ok(sealedRosterAnswer({ ...request, key: { ...request.key, headSha: SHA_B } }, TEST_KEY, () => 'MEMBER'));
  assert.match((await evaluateMergeCheck(h.deps, checkEvent)).message, /^BLOCKED: ATTESTATION_INVALID: /);

  // A genuine REVOKED answer, edited to MEMBER in transit.
  h.brain.rosterAnswer = (request) => {
    const sealed = sealedRosterAnswer(request, TEST_KEY, () => 'REVOKED');
    return ok({ ...sealed, results: sealed.results.map((result) => ({ ...result, status: 'MEMBER' as const })) });
  };
  assert.match((await evaluateMergeCheck(h.deps, checkEvent)).message, /^BLOCKED: ATTESTATION_INVALID: /);

  h.brain.rosterAnswer = null;
  assert.equal((await evaluateMergeCheck(h.deps, checkEvent)).status, 'PASSED', 'and a genuine answer still passes');
});

test('live roster: records that do not pass on sign-offs never ask Brain', async () => {
  const h = gateHarness();
  h.bitbucket.diff = TOKEN_DIFF;
  h.bitbucket.files.set('ripple.yml', RIPPLE_YML);
  await handlePullRequestEvent(h.deps, prEvent);
  assert.equal((await evaluateMergeCheck(h.deps, checkEvent)).status, 'FAILED', 'ANALYSIS_PENDING');
  await post(h, GATE_ROUTES.verdict, { v: 'v1', verdict: attestVerdict(verdict(), TEST_KEY) });
  await post(h, GATE_ROUTES.decision, { v: 'v1', decision: signoff('MPLAT') });
  assert.equal((await evaluateMergeCheck(h.deps, checkEvent)).status, 'FAILED', 'SIGNOFF_REQUIRED');
  assert.equal(h.brain.rosterChecks.length, 0);
  assert.deepEqual(signoffsToRecheck(await record(h)), []);
});

test('live roster: decideLive is never more permissive than decide, and an integrity failure is not masked', async () => {
  const h = await cleared();
  const found = await record(h);
  assert.ok(found.state === 'CLEARED');
  const forged = { ...found, signoffs: found.signoffs.slice(0, 1) };
  const outcome = await decideLive(h.deps, forged, KEY_A);
  assert.equal(outcome.status, 'FAILED');
  assert.match(outcome.message, /^BLOCKED: ATTESTATION_INVALID: the stored sign-offs/);
  assert.equal(h.brain.rosterChecks.length, 0, 'a record that already fails does not ask');
});

test('live roster: liveRosterFailure is a pure function of what was read', async () => {
  const h = await cleared();
  const found = await record(h);
  const signoffs = signoffsToRecheck(found);
  const request = { v: 'v1' as const, key: KEY_A, nonce: 'a-fixed-nonce-for-this-test', signers: signoffs.map((s) => ({ spaceKey: s.spaceKey, accountId: s.signer.accountId })) };
  const answer = ok(sealedRosterAnswer(request, TEST_KEY, (spaceKey) => (spaceKey === 'MOB' ? 'REVOKED' : 'MEMBER')));
  const first = liveRosterFailure(signoffs, request.nonce, answer, [TEST_KEY], KEY_A);
  assert.equal(first, liveRosterFailure(signoffs, request.nonce, answer, [TEST_KEY], KEY_A));
  assert.match(first ?? '', /^BLOCKED: SIGNER_REVOKED: /);
  assert.equal(liveRosterFailure([], request.nonce, answer, [TEST_KEY], KEY_A), null, 'nothing to back, nothing to block');
  // REVOKED is reported ahead of UNVERIFIABLE: it is the definite answer.
  const mixed = ok(sealedRosterAnswer(request, TEST_KEY, (spaceKey) => (spaceKey === 'MOB' ? 'REVOKED' : 'UNVERIFIABLE')));
  assert.match(liveRosterFailure(signoffs, request.nonce, mixed, [TEST_KEY], KEY_A) ?? '', /^BLOCKED: SIGNER_REVOKED: /);
});

test('live roster: the panel shows the same block the merge check applies', async () => {
  const h = await cleared();
  h.brain.liveRoster.set('MOB 712020:mob-lead', 'REVOKED');
  const view = await getPanelView(h.deps, { pr: TEST_PR, viewer: '712020:x' as never });
  assert.ok(view.status === 'READY');
  assert.equal(view.check.status, 'FAILED');
  assert.match(view.check.message, /^BLOCKED: SIGNER_REVOKED: /);
});
