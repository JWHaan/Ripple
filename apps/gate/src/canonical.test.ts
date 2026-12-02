/** RIPPLE-V6 at the Gate: a decision or verdict that is not in canonical form is refused, never repaired. */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { GATE_ROUTES, attest, attestVerdict, decodeJson, factsOf, sealOf, signRequest, verdictSchema, type Decision, type SpaceKey } from '@ripple/contracts';
import { fixtureText } from '@ripple/contracts/fixtures';
import { evaluateMergeCheck } from './merge-check.ts';
import { handleGateRequest } from './router.ts';
import { RIPPLE_YML, SHA_A, TEST_KEY, TEST_PR, TOKEN_DIFF, gateHarness, rostered, type GateHarness } from './testing/fakes.ts';
import type { MergeCheckEvent } from './types.ts';

const checkEvent: MergeCheckEvent = {
  workspace: { uuid: `{${TEST_PR.workspaceUuid}}` },
  repository: { uuid: `{${TEST_PR.repoUuid}}` },
  pullrequest: { id: TEST_PR.prId },
  trigger: { type: 'on-merge' },
};
const KEY = { ...TEST_PR, headSha: SHA_A };

async function post(h: GateHarness, path: string, payload: object) {
  const body = JSON.stringify({ v: 'v1', ...payload });
  const headers = signRequest({ method: 'POST', path, body }, TEST_KEY, h.clock.now.getTime());
  const response = await handleGateRequest(h.deps, { method: 'POST', userPath: path, headers, body });
  return { status: response.statusCode, body: JSON.parse(response.body) };
}

/** A gate that has asked Brain for an analysis and is waiting for its verdict. */
async function awaiting() {
  const h = gateHarness();
  h.bitbucket.diff = TOKEN_DIFF;
  h.bitbucket.files.set('ripple.yml', RIPPLE_YML);
  await evaluateMergeCheck(h.deps, checkEvent);
  return h;
}

const decoded = decodeJson(verdictSchema, fixtureText('verdict-complete'));
assert.ok(decoded.ok);
const VERDICT = attestVerdict(rostered({ ...decoded.value, key: KEY }), TEST_KEY);

async function blocked() {
  const h = await awaiting();
  await post(h, GATE_ROUTES.verdict, { verdict: VERDICT });
  return h;
}

type Unsigned = Parameters<typeof factsOf>[0];
const UNSIGNED = {
  type: 'SIGNOFF',
  key: KEY,
  spaceKey: 'MPLAT' as SpaceKey,
  signer: { accountId: '712020:lead', displayName: 'lead' },
  authorization: 'ROSTER_MEMBER',
  decidedAt: '2026-11-26T10:05:00.000Z',
} as Unsigned;
const GENUINE = { ...UNSIGNED, attestation: attest(factsOf(UNSIGNED), TEST_KEY) } as Decision;

/** Respellings the decoder would once have quietly normalised (or that a lax verifier might). */
const RESPELLED: readonly [string, (decision: Decision) => object][] = [
  ['upper-case commit sha', (d) => ({ ...d, key: { ...d.key, headSha: d.key.headSha.toUpperCase() } })],
  ['mixed-case commit sha', (d) => ({ ...d, key: { ...d.key, headSha: d.key.headSha.replace(/[a-f]/, (c) => c.toUpperCase()) } })],
  // The fixture uuids are all digits, so case cannot be shown on them here; attest.test.ts covers it.
  ['braced workspace uuid', (d) => ({ ...d, key: { ...d.key, workspaceUuid: `{${d.key.workspaceUuid}}` } })],
  ['braced repository uuid', (d) => ({ ...d, key: { ...d.key, repoUuid: `{${d.key.repoUuid}}` } })],
  ['space key with a leading space', (d) => ({ ...d, spaceKey: ' MPLAT' })],
  ['space key with a trailing tab', (d) => ({ ...d, spaceKey: 'MPLAT\t' })],
  ['signer with a trailing space', (d) => ({ ...d, signer: { accountId: '712020:lead ', displayName: 'lead' } })],
  ['time without milliseconds', (d) => ({ ...d, decidedAt: '2026-11-26T10:05:00Z' })],
  ['time with CRLF appended', (d) => ({ ...d, decidedAt: '2026-11-26T10:05:00.000Z\r\n' })],
];

test('canonical: a canonical attested decision is still applied (no regression)', async () => {
  const h = await blocked();
  const { status, body } = await post(h, GATE_ROUTES.decision, { decision: GENUINE });
  assert.equal(status, 200);
  assert.equal(body.outcome, 'APPLIED');
});

for (const [how, respell] of RESPELLED) {
  test(`canonical: ${how} fails closed with INVALID_ATTESTATION_CANONICAL_FORM, under the genuine MAC or one made for it`, async () => {
    const h = await blocked();
    const respelled = respell(GENUINE) as Decision;
    // A MAC over the respelled facts, as somebody holding the secret but skipping attest() could make.
    const { attestation: _genuine, ...unsigned } = respelled;
    const forged = { ...respelled, attestation: { keyId: TEST_KEY.id, mac: sealOf('attestation', factsOf(unsigned as Unsigned), TEST_KEY) } };
    const audited = h.store.audit.length;
    for (const decision of [respelled, forged]) {
      const { status, body } = await post(h, GATE_ROUTES.decision, { decision });
      assert.equal(status, 400, how);
      assert.equal(body.error.code, 'INVALID_ATTESTATION_CANONICAL_FORM', how);
    }
    assert.equal(h.store.audit.length, audited, 'nothing about a refused decision is recorded');
    // And the canonical spelling still goes through afterwards: nothing was half-stored.
    assert.equal((await post(h, GATE_ROUTES.decision, { decision: GENUINE })).body.outcome, 'APPLIED');
  });
}

test('canonical: the order of keys on the wire is not part of the attestation, so a reordered body is the same decision', async () => {
  const h = await blocked();
  const reversed = Object.fromEntries(Object.entries(GENUINE).reverse());
  const { body } = await post(h, GATE_ROUTES.decision, { decision: reversed });
  assert.equal(body.outcome, 'APPLIED');
});

test('canonical: a structurally malformed decision is still reported as malformed, not as non-canonical', async () => {
  const h = await blocked();
  const { body } = await post(h, GATE_ROUTES.decision, { decision: { ...GENUINE, key: { ...GENUINE.key, headSha: 42 } } });
  assert.equal(body.error.code, 'MALFORMED_PAYLOAD');
});

type Pushed = { readonly [field: string]: unknown; readonly key: typeof KEY };
/** Verdict respellings: the key, the time, or anything else the decoder would rewrite or drop. */
const VERDICT_RESPELLED: readonly [string, (verdict: Pushed) => Pushed][] = [
  ['upper-case commit sha', (v) => ({ ...v, key: { ...v.key, headSha: v.key.headSha.toUpperCase() as typeof SHA_A } })],
  ['commit sha with a leading space', (v) => ({ ...v, key: { ...v.key, headSha: ` ${v.key.headSha}` as typeof SHA_A } })],
  ['braced repository uuid', (v) => ({ ...v, key: { ...v.key, repoUuid: `{${v.key.repoUuid}}` as typeof KEY.repoUuid } })],
  ['analysis time without milliseconds', (v) => ({ ...v, analyzedAt: '2026-11-26T10:00:05Z' })],
  ['a field the decoder would drop', (v) => ({ ...v, approvedBy: 'nobody' })],
];

test('canonical: a canonical attested verdict is still stored (no regression)', async () => {
  const h = await awaiting();
  const { status, body } = await post(h, GATE_ROUTES.verdict, { verdict: VERDICT });
  assert.equal(status, 200);
  assert.equal(body.outcome, 'STORED');
});

for (const [how, respell] of VERDICT_RESPELLED) {
  test(`canonical: a verdict with ${how} fails closed with INVALID_ATTESTATION_CANONICAL_FORM, under the genuine MAC or one made for it`, async () => {
    const h = await awaiting();
    const respelled = respell(VERDICT as unknown as Pushed);
    const { attestation: _genuine, ...facts } = respelled;
    const forged = { ...respelled, attestation: { keyId: TEST_KEY.id, mac: sealOf('attestation', { type: 'VERDICT', verdict: facts }, TEST_KEY) } };
    const audited = h.store.audit.length;
    for (const verdict of [respelled, forged]) {
      const { status, body } = await post(h, GATE_ROUTES.verdict, { verdict });
      assert.equal(status, 400, how);
      assert.equal(body.error.code, 'INVALID_ATTESTATION_CANONICAL_FORM', how);
    }
    assert.equal(h.store.audit.length, audited, 'nothing about a refused verdict is recorded');
    assert.equal((await post(h, GATE_ROUTES.verdict, { verdict: VERDICT })).body.outcome, 'STORED');
  });
}

test('canonical: Brain refuses to attest a verdict that is not in canonical form', () => {
  assert.throws(() => attestVerdict({ ...decoded.value, key: { ...KEY, headSha: KEY.headSha.toUpperCase() as typeof SHA_A } }, TEST_KEY), /canonical form/);
});
