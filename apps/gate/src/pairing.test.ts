import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  BRAIN_ROUTES,
  GATE_ROUTES,
  err,
  connectionString,
  decodeJson,
  newKeyId,
  newPairingCode,
  newPairingSeed,
  pairedKey,
  sealMatches,
  sealOf,
  signRequest,
  verdictSchema,
  verifyRequest,
  type HttpPost,
  type SigningKey,
  type WebTriggerRequestShape,
  type WorkspaceUuid,
} from '@ripple/contracts';
import { fixtureText } from '@ripple/contracts/fixtures';
import { unpairedOutcome, evaluateMergeCheck, CHECK_STATUS } from './merge-check.ts';
import { depsFor, newNonce, pairGate, pairingProof, type PairingPorts } from './pairing.ts';
import { handleGateRequest } from './router.ts';
import {
  MemoryPairingStore,
  MemoryGateStore,
  FakeBitbucket,
  FakeCapsules,
  FakeBrain,
  SHA_A,
  TEST_KEY,
  TEST_PR,
  TOKEN_DIFF,
  gateHarness,
  type GateHarness,
} from './testing/fakes.ts';
import type { BrainClient, GateDeps } from './ports.ts';
import type { MergeCheckEvent } from './types.ts';

const BRAIN_URL = 'https://brain-install.webtrigger.atlassian.app/public/brain-id';
const GATE_URL = 'https://gate-install.webtrigger.atlassian.app/public/gate-id';
const WS = TEST_PR.workspaceUuid;

const noBrain: BrainClient = {
  analyze: async () => err({ kind: 'UNREACHABLE', message: 'not wired' }),
  signoff: async () => err({ kind: 'UNREACHABLE', message: 'not wired' }),
  acceptRisk: async () => err({ kind: 'UNREACHABLE', message: 'not wired' }),
  rosterCheck: async () => err({ kind: 'UNREACHABLE', message: 'not wired' }),
};

/**
 * A stand-in for the Jira app (Brain) speaking the pairing protocol, using the same contract
 * primitives Brain uses. Its ping to Gate is delivered in-process to Gate's real router.
 */
class FakeJira {
  readonly seed = newPairingSeed();
  readonly keyId = newKeyId();
  readonly code = newPairingCode();
  offered = true;
  pairedKeyValue: SigningKey | null = null;
  confirmProof: 'good' | 'wrong' = 'good';
  readonly urls: string[] = [];

  private readonly gate: { readonly pairings: MemoryPairingStore; readonly store: MemoryGateStore; readonly bitbucket: FakeBitbucket; readonly clock: { now: Date } };

  constructor(gate: { readonly pairings: MemoryPairingStore; readonly store: MemoryGateStore; readonly bitbucket: FakeBitbucket; readonly clock: { now: Date } }) {
    this.gate = gate;
  }

  readonly post: HttpPost = async (url, init) => {
    this.urls.push(url);
    const path = url.slice(BRAIN_URL.length);
    if (path === BRAIN_ROUTES.pair) return this.redeem(init.body);
    if (path === BRAIN_ROUTES.pairConfirm) return this.confirm(init.headers, init.body);
    return { status: 404, text: async () => '' };
  };

  private respond(status: number, body: unknown) {
    return { status, text: async () => JSON.stringify(body) };
  }

  private async redeem(body: string) {
    const request = JSON.parse(body) as { code: string; workspaceUuid: WorkspaceUuid; gateUrl: string };
    if (!this.offered || request.code !== this.code) return this.respond(403, { v: 'v1', error: { code: 'PAIRING_REFUSED', message: 'That pairing code is not valid.' } });
    const key = pairedKey(this.seed, this.keyId, request.workspaceUuid);
    this.pairedKeyValue = key;
    this.offered = false;
    return this.respond(200, { v: 'v1', keyId: key.id, secret: key.secret });
  }

  private async confirm(headers: Record<string, string>, body: string) {
    const key = this.pairedKeyValue;
    if (key === null) return this.respond(403, { v: 'v1', error: { code: 'PAIRING_REFUSED', message: 'refused' } });
    const verified = verifyRequest({ method: 'POST', path: BRAIN_ROUTES.pairConfirm, body }, headers, [key], this.gate.clock.now.getTime());
    if (!verified.ok) return this.respond(401, { v: 'v1', error: { code: 'UNAUTHENTICATED', message: 'request signature rejected' } });
    const { workspaceUuid, nonce } = JSON.parse(body) as { workspaceUuid: WorkspaceUuid; nonce: string };

    // Brain pings Gate first and checks that Gate holds the same secret.
    const pingNonce = newNonce();
    const pingBody = JSON.stringify({ v: 'v1', workspaceUuid, nonce: pingNonce });
    const pingHeaders = signRequest({ method: 'POST', path: GATE_ROUTES.ping, body: pingBody }, key, this.gate.clock.now.getTime());
    const ping: WebTriggerRequestShape = { method: 'POST', userPath: GATE_ROUTES.ping, headers: pingHeaders, body: pingBody };
    const pending = await this.gate.pairings.read();
    assert.ok(pending !== null);
    const answer = await handleGateRequest(depsFor(this.shared(), pending), ping);
    const proof = (JSON.parse(answer.body) as { proof?: string }).proof ?? '';
    if (answer.statusCode !== 200 || !sealMatches('pairing', { step: 'ping', workspaceUuid, nonce: pingNonce }, key, proof)) {
      return this.respond(403, { v: 'v1', error: { code: 'PAIRING_REFUSED', message: 'Gate did not prove it holds the secret.' } });
    }
    const confirmProof = this.confirmProof === 'good' ? sealOf('pairing', { step: 'confirm', workspaceUuid, nonce }, key) : 'f'.repeat(64);
    return this.respond(200, { v: 'v1', proof: confirmProof });
  }

  shared() {
    return { store: this.gate.store, pairings: this.gate.pairings, bitbucket: this.gate.bitbucket, capsules: new FakeCapsules(), now: () => this.gate.clock.now, newId: () => 'id', brainFor: () => noBrain };
  }
}

function pairingWorld() {
  const h: GateHarness = gateHarness(new FakeBrain(), null);
  const jira = new FakeJira({ pairings: h.pairings, store: h.store, bitbucket: h.bitbucket, clock: h.clock });
  const ports: PairingPorts = { store: h.pairings, post: jira.post, now: () => h.clock.now, nonce: newNonce };
  const gateUrlCalls = { count: 0 };
  const gateUrl = async () => {
    gateUrlCalls.count += 1;
    return GATE_URL;
  };
  const pair = (connection: string) => pairGate(ports, connection, WS, gateUrl);
  return { h, jira, ports, pair, gateUrlCalls };
}

/** Deps for whatever pairing is currently stored, as the router would load them. */
async function gateDepsNow(world: ReturnType<typeof pairingWorld>): Promise<GateDeps> {
  const record = await world.h.pairings.read();
  assert.ok(record !== null);
  return depsFor(world.jira.shared(), record);
}

function signedRequest(path: string, body: object, key: SigningKey, now: Date): WebTriggerRequestShape {
  const text = JSON.stringify(body);
  return { method: 'POST', userPath: path, headers: signRequest({ method: 'POST', path, body: text }, key, now.getTime()), body: text };
}

// --- redeeming and confirming -----------------------------------------------

test('pairing: a redeemed code is confirmed both ways and the gate becomes ACTIVE under the new key', async () => {
  const world = pairingWorld();
  const result = await world.pair(connectionString(BRAIN_URL, world.jira.code));
  assert.ok(result.ok);
  assert.equal(result.value.status, 'ACTIVE');
  assert.equal(result.value.workspaceUuid, WS);
  assert.equal(result.value.key.id, world.jira.keyId);
  assert.equal(result.value.brainUrl, BRAIN_URL);
  assert.deepEqual(world.jira.urls, [`${BRAIN_URL}${BRAIN_ROUTES.pair}`, `${BRAIN_URL}${BRAIN_ROUTES.pairConfirm}`]);
  assert.equal((await world.h.pairings.read())?.status, 'ACTIVE');
});

test('pairing: an ACTIVE pairing cannot be replaced, and the refusal makes no call at all', async () => {
  const h = gateHarness();
  const jira = new FakeJira({ pairings: h.pairings, store: h.store, bitbucket: h.bitbucket, clock: h.clock });
  const before = JSON.stringify(await h.pairings.read());
  let gateUrlCalls = 0;
  const result = await pairGate({ store: h.pairings, post: jira.post, now: () => h.clock.now, nonce: newNonce }, connectionString(BRAIN_URL, 'ABCDEF'), WS, async () => {
    gateUrlCalls += 1;
    return GATE_URL;
  });
  assert.ok(!result.ok && result.error.kind === 'ALREADY_PAIRED');
  assert.deepEqual(jira.urls, []);
  assert.equal(gateUrlCalls, 0);
  assert.equal(JSON.stringify(await h.pairings.read()), before);
});

test('pairing: a bad connection string and a host that is not a Forge web trigger are refused without any call', async () => {
  const world = pairingWorld();
  const bad = [
    'not a connection string',
    `${BRAIN_URL}#`,
    `${BRAIN_URL}#ABC`,
    `${BRAIN_URL}#ABCDE0`,
    `${BRAIN_URL}#ABCDEF#extra`,
    `https://evil.example.com/public/brain#${world.jira.code}`,
    `http://brain-install.webtrigger.atlassian.app/public/brain-id#${world.jira.code}`,
    `https://brain.example.com/a/b#${world.jira.code}`,
  ];
  for (const connection of bad) {
    const result = await world.pair(connection);
    assert.ok(!result.ok && result.error.kind === 'BAD_CONNECTION', connection);
  }
  assert.deepEqual(world.jira.urls, []);
  assert.equal(world.gateUrlCalls.count, 0);
  assert.equal(await world.h.pairings.read(), null);
  assert.equal(world.jira.offered, true, 'the code was never redeemed');
});

test('pairing: a confirmation with a wrong proof leaves the gate PENDING, never ACTIVE', async () => {
  const world = pairingWorld();
  world.jira.confirmProof = 'wrong';
  const result = await world.pair(connectionString(BRAIN_URL, world.jira.code));
  assert.ok(!result.ok && result.error.kind === 'NOT_CONFIRMED');
  assert.equal((await world.h.pairings.read())?.status, 'PENDING');
});

// --- what a PENDING gate may do -----------------------------------------------

test('pairing: a PENDING key can answer ping, but cannot push a verdict or a decision', async () => {
  const world = pairingWorld();
  world.jira.confirmProof = 'wrong';
  await world.pair(connectionString(BRAIN_URL, world.jira.code));
  const deps = await gateDepsNow(world);
  assert.equal(deps.pairingStatus, 'PENDING');
  const key = world.jira.pairedKeyValue;
  assert.ok(key !== null);

  const nonce = newNonce();
  const ping = await handleGateRequest(deps, signedRequest(GATE_ROUTES.ping, { v: 'v1', workspaceUuid: WS, nonce }, key, world.h.clock.now));
  assert.equal(ping.statusCode, 200);
  assert.ok(sealMatches('pairing', { step: 'ping', workspaceUuid: WS, nonce }, key, (JSON.parse(ping.body) as { proof: string }).proof));

  const verdict = decodeJson(verdictSchema, fixtureText('verdict-complete'));
  assert.ok(verdict.ok);
  const pushed = await handleGateRequest(deps, signedRequest(GATE_ROUTES.verdict, { v: 'v1', verdict: verdict.value }, key, world.h.clock.now));
  assert.equal(JSON.parse(pushed.body).error.code, 'NOT_PAIRED');
  const decision = await handleGateRequest(deps, signedRequest(GATE_ROUTES.decision, { v: 'v1', decision: {} }, key, world.h.clock.now));
  assert.equal(JSON.parse(decision.body).error.code, 'NOT_PAIRED');
  const status = await handleGateRequest(deps, signedRequest(GATE_ROUTES.status, { v: 'v1', key: verdict.value.key }, key, world.h.clock.now));
  assert.equal(JSON.parse(status.body).error.code, 'NOT_PAIRED');
  assert.deepEqual([...world.h.store.records.keys()], [], 'nothing was stored');
});

test('pairing: while PENDING the merge check fails and says the pairing is not confirmed', async () => {
  const world = pairingWorld();
  world.jira.confirmProof = 'wrong';
  await world.pair(connectionString(BRAIN_URL, world.jira.code));
  const deps = await gateDepsNow(world);
  world.h.bitbucket.diff = TOKEN_DIFF;
  const outcome = await evaluateMergeCheck(deps, { workspace: { uuid: `{${WS}}` }, repository: { uuid: `{${TEST_PR.repoUuid}}` }, pullrequest: { id: 7 }, trigger: { type: 'on-merge' } } as MergeCheckEvent);
  assert.equal(outcome.status, 'FAILED');
  assert.match(outcome.message, /not fully paired/);
  assert.equal(world.h.bitbucket.calls.pullRequest, 0, 'no Bitbucket read for an unpaired gate');
});

// --- an unpaired gate ---------------------------------------------------------

test('unpaired: the merge check fails and tells an admin to pair the gate; it never passes', () => {
  const outcome = unpairedOutcome();
  assert.equal(outcome.status, 'FAILED');
  assert.equal(CHECK_STATUS.ANALYSIS_PENDING, 'FAILED');
  assert.match(outcome.message, /not paired with Jira/);
  assert.match(outcome.message, /pair/);
});

// --- wrong workspace ------------------------------------------------------------

test('workspace: a verdict or decision naming another workspace is refused and nothing is stored', async () => {
  const h = gateHarness();
  const other = '22222222-2222-4222-8222-333333333333' as WorkspaceUuid;
  const verdict = decodeJson(verdictSchema, fixtureText('verdict-complete'));
  assert.ok(verdict.ok);
  const foreign = { ...verdict.value, key: { ...verdict.value.key, workspaceUuid: other } };
  const pushed = await handleGateRequest(h.deps, signedRequest(GATE_ROUTES.verdict, { v: 'v1', verdict: foreign }, TEST_KEY, h.clock.now));
  assert.equal(pushed.statusCode, 401);
  assert.equal(JSON.parse(pushed.body).error.code, 'UNAUTHENTICATED');

  const decision = {
    type: 'SIGNOFF',
    key: { ...TEST_PR, workspaceUuid: other, headSha: SHA_A },
    spaceKey: 'MPLAT',
    signer: { accountId: '712020:x', displayName: 'x' },
    authorization: 'ROSTER_MEMBER',
    decidedAt: '2026-11-26T10:05:00.000Z',
    attestation: { keyId: TEST_KEY.id, mac: '0'.repeat(64) },
  };
  const refused = await handleGateRequest(h.deps, signedRequest(GATE_ROUTES.decision, { v: 'v1', decision }, TEST_KEY, h.clock.now));
  assert.equal(refused.statusCode, 401);
  assert.equal(h.store.records.size, 0);
  assert.equal(h.store.signoffs.size, 0);
});

test('workspace: a merge check for another workspace is refused before any Bitbucket read', async () => {
  const h = gateHarness();
  const other = '22222222-2222-4222-8222-333333333333';
  const outcome = await evaluateMergeCheck(h.deps, { workspace: { uuid: `{${other}}` }, repository: { uuid: `{${TEST_PR.repoUuid}}` }, pullrequest: { id: 7 }, trigger: { type: 'on-merge' } } as MergeCheckEvent);
  assert.equal(outcome.status, 'FAILED');
  assert.match(outcome.message, /not paired with/);
  assert.equal(h.bitbucket.calls.pullRequest, 0);
});

// --- unpair ----------------------------------------------------------------------

test('unpair: Brain releases an ACTIVE gate, with a proof computed before the pairing is deleted', async () => {
  const h = gateHarness();
  const nonce = newNonce();
  const response = await handleGateRequest(h.deps, signedRequest(GATE_ROUTES.unpair, { v: 'v1', workspaceUuid: WS, nonce }, TEST_KEY, h.clock.now));
  assert.equal(response.statusCode, 200);
  assert.ok(sealMatches('pairing', { step: 'unpair', workspaceUuid: WS, nonce }, TEST_KEY, (JSON.parse(response.body) as { proof: string }).proof));
  assert.equal(await h.pairings.read(), null);
});

test('unpair: a PENDING gate cannot be released this way', async () => {
  const world = pairingWorld();
  world.jira.confirmProof = 'wrong';
  await world.pair(connectionString(BRAIN_URL, world.jira.code));
  const deps = await gateDepsNow(world);
  const key = world.jira.pairedKeyValue;
  assert.ok(key !== null);
  const response = await handleGateRequest(deps, signedRequest(GATE_ROUTES.unpair, { v: 'v1', workspaceUuid: WS, nonce: newNonce() }, key, world.h.clock.now));
  assert.equal(JSON.parse(response.body).error.code, 'NOT_PAIRED');
  assert.equal((await world.h.pairings.read())?.status, 'PENDING');
});

test('pairing: an ACTIVE gate answers the pairing proofs for its own record only', () => {
  const proof = pairingProof('ping', WS, 'n'.repeat(20), TEST_KEY);
  assert.ok(sealMatches('pairing', { step: 'ping', workspaceUuid: WS, nonce: 'n'.repeat(20) }, TEST_KEY, proof));
  assert.equal(sealMatches('pairing', { step: 'unpair', workspaceUuid: WS, nonce: 'n'.repeat(20) }, TEST_KEY, proof), false, 'a ping proof is not an unpair proof');
});
