/**
 * RIPPLE-V5: a MAC that holds proves Brain made a decision, not that the signer had authority.
 * Gate counts a sign-off only from a member of the roster its own attested verdict names for that space.
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { GATE_ROUTES, attest, attestVerdict, decodeJson, factsOf, signRequest, verdictSchema, type CompleteVerdict, type Decision, type SpaceKey } from '@ripple/contracts';
import { fixtureText } from '@ripple/contracts/fixtures';
import { evaluateMergeCheck } from './merge-check.ts';
import { handleGateRequest } from './router.ts';
import { signerUnauthorized } from './state.ts';
import { RIPPLE_YML, SHA_A, TEST_KEY, TEST_PR, TOKEN_DIFF, gateHarness, testSigner, type GateHarness } from './testing/fakes.ts';
import type { MergeCheckEvent, SignoffRecord } from './types.ts';

const checkEvent: MergeCheckEvent = {
  workspace: { uuid: `{${TEST_PR.workspaceUuid}}` },
  repository: { uuid: `{${TEST_PR.repoUuid}}` },
  pullrequest: { id: TEST_PR.prId },
  trigger: { type: 'on-merge' },
};
const KEY = { ...TEST_PR, headSha: SHA_A };
const MPLAT = 'MPLAT' as SpaceKey;
const MOB = 'MOB' as SpaceKey;
const MO = testSigner('mob-lead');
const MIA = testSigner('mia');
const MALLORY = testSigner('mallory');
const AT = '2026-11-26T10:05:00.000Z';

/** The fixture: MPLAT's VERIFIED roster is Mo alone (Mia is added here), MOB is DEGRADED. */
function verdict(): CompleteVerdict {
  const decoded = decodeJson(verdictSchema, fixtureText('verdict-complete'));
  assert.ok(decoded.ok && decoded.value.status === 'COMPLETE');
  const v = { ...decoded.value, key: KEY };
  return {
    ...v,
    signoffRequirements: v.signoffRequirements.map((r) => (r.spaceKey === MPLAT ? { ...r, roster: { status: 'VERIFIED', members: [MO, MIA] } } : r)),
  };
}

async function post(h: GateHarness, path: string, payload: object) {
  const body = JSON.stringify({ v: 'v1', ...payload });
  const headers = signRequest({ method: 'POST', path, body }, TEST_KEY, h.clock.now.getTime());
  const response = await handleGateRequest(h.deps, { method: 'POST', userPath: path, headers, body });
  return { status: response.statusCode, body: JSON.parse(response.body) };
}

async function blocked(v: CompleteVerdict = verdict()) {
  const h = gateHarness();
  h.bitbucket.diff = TOKEN_DIFF;
  h.bitbucket.files.set('ripple.yml', RIPPLE_YML);
  await evaluateMergeCheck(h.deps, checkEvent);
  assert.equal((await post(h, GATE_ROUTES.verdict, { verdict: attestVerdict(v, TEST_KEY) })).body.outcome, 'STORED');
  return h;
}

type Unsigned = Parameters<typeof factsOf>[0];
/** A decision with a genuine MAC under the pairing key, as a faulty or compromised Brain could make. */
function signed(spaceKey: SpaceKey, signer = MO): Decision {
  const unsigned = { type: 'SIGNOFF', key: KEY, spaceKey, signer, authorization: 'ROSTER_MEMBER', decidedAt: AT } as Unsigned;
  return { ...unsigned, attestation: attest(factsOf(unsigned), TEST_KEY) } as Decision;
}
const decide = (h: GateHarness, decision: Decision) => post(h, GATE_ROUTES.decision, { decision });

test('authority: a signer on the attested roster is applied, as before', async () => {
  const h = await blocked();
  const { status, body } = await decide(h, signed(MPLAT, MIA));
  assert.deepEqual([status, body.outcome], [200, 'APPLIED']);
});

test('authority: a validly attested sign-off by somebody off the roster is refused ATTESTATION_SIGNER_UNAUTHORIZED, and nothing is stored', async () => {
  const h = await blocked();
  const audited = h.store.audit.length;
  const { status, body } = await decide(h, signed(MPLAT, MALLORY));
  assert.deepEqual([status, body.error.code], [403, 'ATTESTATION_SIGNER_UNAUTHORIZED']);
  assert.match(body.error.message, /not on the attested roster of MPLAT/);
  assert.equal(h.store.signoffs.size, 0, 'no slot was written');
  assert.equal(h.store.audit.length, audited, 'nothing was put on record');
  assert.equal((await evaluateMergeCheck(h.deps, checkEvent)).status, 'FAILED');
});

test('authority: nobody may sign a space whose attested roster is DEGRADED, its project lead included', async () => {
  const h = await blocked();
  for (const who of [MO, MIA]) {
    const { status, body } = await decide(h, signed(MOB, who));
    assert.deepEqual([status, body.error.code], [403, 'ATTESTATION_SIGNER_UNAUTHORIZED'], who.displayName);
    assert.match(body.error.message, /ownership of MOB is unverified/);
  }
});

test('authority: being on one space\'s roster gives nothing on another', async () => {
  const v = verdict();
  const both = { ...v, signoffRequirements: v.signoffRequirements.map((r) => (r.spaceKey === MOB ? { ...r, roster: { status: 'VERIFIED' as const, members: [testSigner('ana')] as const } } : r)) };
  const h = await blocked(both);
  assert.equal((await decide(h, signed(MOB, MO))).body.error.code, 'ATTESTATION_SIGNER_UNAUTHORIZED');
  assert.equal((await decide(h, signed(MOB, testSigner('ana')))).body.outcome, 'APPLIED');
});

test('authority: an unauthorised sign-off planted in storage with a genuine MAC makes the merge check FAIL', async () => {
  const h = await blocked();
  // Somebody with storage access and the pairing key writes a genuinely attested signature straight into the slot.
  const planted = signed(MPLAT, MALLORY);
  const record: SignoffRecord = { spaceKey: MPLAT, signer: MALLORY, authorization: 'ROSTER_MEMBER', headSha: SHA_A, signedAt: planted.decidedAt, attestation: planted.attestation };
  assert.ok(await h.store.writeSignoffSlot(KEY, MPLAT, 1, record));
  const outcome = await evaluateMergeCheck(h.deps, checkEvent);
  assert.equal(outcome.status, 'FAILED');
  assert.ok(outcome.message.startsWith('BLOCKED: ATTESTATION_SIGNER_UNAUTHORIZED'), outcome.message);
  assert.match(outcome.message, /712020:mallory is not on the attested roster of MPLAT/);
});

test('authority (pure): each reason a sign-off lacks authority', () => {
  const v = verdict();
  const at = (spaceKey: string, signer = MO, authorization = 'ROSTER_MEMBER') => signerUnauthorized(v, { spaceKey: spaceKey as SpaceKey, signer, authorization: authorization as 'ROSTER_MEMBER' });
  assert.equal(at('MPLAT'), null);
  assert.match(String(at('MPLAT', MALLORY)), /not on the attested roster/);
  assert.match(String(at('MOB')), /unverified/);
  assert.match(String(at('SALES')), /not a space this commit needs/);
  assert.match(String(at('MPLAT', MO, 'PROJECT_ADMIN')), /authorization Gate does not recognise/);
});
