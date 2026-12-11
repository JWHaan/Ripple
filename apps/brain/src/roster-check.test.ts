/** RIPPLE-V3 / V8: Brain's answer to Gate's merge-time question "is each signer still an owner?". */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  BRAIN_ROUTES,
  decodeJson,
  rosterCheckAttested,
  rosterCheckResponseSchema,
  signRequest,
  type AnalysisKey,
  type RosterCheckRequest,
  type RosterCheckResponse,
  type WebTriggerResponseShape,
} from '@ripple/contracts';
import { handleBrainRequest } from './router.ts';
import { APP_LEAD, MIA, MO, MOBILE_TEAM, TEST_KEY, brainHarness, type BrainHarness } from './testing/fakes.ts';

const KEY = {
  workspaceUuid: '11111111-1111-4111-8111-111111111111',
  repoUuid: '22222222-2222-4222-8222-222222222222',
  prId: 7,
  headSha: 'a'.repeat(40),
} as unknown as AnalysisKey;
const NONCE = 'merge-check-nonce-0001';

function request(signers: readonly [string, string][], change: Partial<RosterCheckRequest> = {}): RosterCheckRequest {
  return { v: 'v1', key: KEY, nonce: NONCE, signers: signers.map(([spaceKey, accountId]) => ({ spaceKey, accountId })) as never, ...change };
}

function call(h: BrainHarness, payload: object, key = TEST_KEY): Promise<WebTriggerResponseShape> {
  const body = JSON.stringify(payload);
  const headers = signRequest({ method: 'POST', path: BRAIN_ROUTES.rosterCheck, body }, key, h.clock.now.getTime());
  return handleBrainRequest(h.deps, { method: 'POST', userPath: BRAIN_ROUTES.rosterCheck, headers, body });
}

async function answer(h: BrainHarness, payload: object): Promise<RosterCheckResponse> {
  const response = await call(h, payload);
  assert.equal(response.statusCode, 200, response.body);
  const decoded = decodeJson(rosterCheckResponseSchema, response.body);
  assert.ok(decoded.ok, decoded.ok ? '' : decoded.error.message);
  return decoded.value;
}

const statuses = (response: RosterCheckResponse) => response.results.map((result) => `${result.spaceKey} ${result.accountId} ${result.status}`);

test('roster check: each signer is resolved live, and the answer is sealed for this request and commit', async () => {
  const h = brainHarness();
  const response = await answer(h, request([['MPLAT', MIA.accountId], ['MOB', APP_LEAD.accountId]]));
  assert.deepEqual(statuses(response), [`MPLAT ${MIA.accountId} MEMBER`, `MOB ${APP_LEAD.accountId} MEMBER`]);
  assert.deepEqual([response.key, response.nonce], [KEY, NONCE]);
  assert.equal(rosterCheckAttested(response, [TEST_KEY]), true);
});

test('roster check (V8): someone removed from the team since signing is REVOKED; a non-member is never MEMBER', async () => {
  const h = brainHarness();
  h.graph.members.set(MOBILE_TEAM.teamAri, [MO]);
  const response = await answer(h, request([['MPLAT', MIA.accountId], ['MPLAT', MO.accountId], ['MPLAT', '712020:stranger']]));
  assert.deepEqual(statuses(response), [`MPLAT ${MIA.accountId} REVOKED`, `MPLAT ${MO.accountId} MEMBER`, 'MPLAT 712020:stranger REVOKED']);
});

test('roster check: a graph failure, an empty team, or an unknown space is UNVERIFIABLE, never MEMBER', async () => {
  const down = brainHarness();
  down.graph.failure = { kind: 'FAILED', message: 'HTTP 503' };
  assert.deepEqual(statuses(await answer(down, request([['MPLAT', MIA.accountId]]))), [`MPLAT ${MIA.accountId} UNVERIFIABLE`]);

  const emptied = brainHarness();
  emptied.graph.members.set(MOBILE_TEAM.teamAri, []);
  assert.deepEqual(statuses(await answer(emptied, request([['MPLAT', MO.accountId]]))), [`MPLAT ${MO.accountId} UNVERIFIABLE`]);

  const gone = brainHarness();
  assert.deepEqual(statuses(await answer(gone, request([['NOPE', MO.accountId]]))), [`NOPE ${MO.accountId} UNVERIFIABLE`]);

  const directory = brainHarness();
  directory.spaces.failure = { kind: 'UNAVAILABLE', message: 'HTTP 502' };
  assert.deepEqual(statuses(await answer(directory, request([['MPLAT', MO.accountId]]))), [`MPLAT ${MO.accountId} UNVERIFIABLE`]);
});

test('roster check: a lookup that throws is UNVERIFIABLE for that signer only', async () => {
  const h = brainHarness();
  const graphAs = h.deps.graphAs;
  Object.assign(h.deps, {
    graphAs: (actor: Parameters<typeof graphAs>[0]) => (actor === MIA.accountId ? { ...graphAs(actor), teamsForSpace: async () => { throw new Error('boom'); } } : graphAs(actor)),
  });
  const response = await answer(h, request([['MPLAT', MIA.accountId], ['MPLAT', MO.accountId]]));
  assert.deepEqual(statuses(response), [`MPLAT ${MIA.accountId} UNVERIFIABLE`, `MPLAT ${MO.accountId} MEMBER`]);
});

test('roster check: duplicate signers are answered once', async () => {
  const h = brainHarness();
  const response = await answer(h, request([['MPLAT', MO.accountId], ['MPLAT', MO.accountId]]));
  assert.deepEqual(statuses(response), [`MPLAT ${MO.accountId} MEMBER`]);
});

test('roster check: unsigned, wrongly signed, foreign-workspace and malformed requests are refused', async () => {
  const h = brainHarness();
  const good = request([['MPLAT', MO.accountId]]);
  const unsigned = await handleBrainRequest(h.deps, { method: 'POST', userPath: BRAIN_ROUTES.rosterCheck, headers: {}, body: JSON.stringify(good) });
  assert.equal(unsigned.statusCode, 401);
  assert.equal((await call(h, good, { id: TEST_KEY.id, secret: 'x'.repeat(64) })).statusCode, 401);
  const foreign = await call(h, { ...good, key: { ...KEY, workspaceUuid: '99999999-9999-4999-8999-999999999999' } });
  assert.equal(foreign.statusCode, 401);
  for (const bad of [{ ...good, signers: [] }, { ...good, nonce: 'short' }, { ...good, nonce: 'has spaces in it, sixteen+' }, { ...good, v: 'v2' }]) {
    assert.equal((await call(h, bad)).statusCode, 400, JSON.stringify(bad));
  }
});

test('roster check: an unpaired Brain answers nothing', async () => {
  const h = brainHarness({ pairing: 'UNPAIRED' });
  assert.equal((await call(h, request([['MPLAT', MO.accountId]]))).statusCode, 503);
});
