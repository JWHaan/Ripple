import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  BRAIN_ROUTES,
  MAX_PAIRING_ATTEMPTS,
  PAIRING_TTL_MS,
  connectionString,
  err,
  ok,
  parseConnectionString,
  sealMatches,
  signRequest,
  type SigningKey,
  type WebTriggerRequestShape,
  type WebTriggerResponseShape,
} from '@ripple/contracts';
import { auditHolds } from './audit.ts';
import { createCode, saveSettingsFromAdmin, adminView, unpairFromAdmin } from './admin.ts';
import { handleBrainRequest } from './router.ts';
import { generateCode, unpair } from './pairing.ts';
import { parseSettings } from './settings.ts';
import { TEST_GATE_URL, TEST_KEY, TEST_WS, brainHarness, type BrainHarness } from './testing/fakes.ts';
import { BRAIN_STORAGE } from './types.ts';

const BRAIN_URL = 'https://c0ffee00-0000-4000-8000-0000000000b1.webtrigger.atlassian.app/brain';
const ALLOW = async () => true;
const DENY = async () => false;

/** Issues a code through the admin path and returns it with its expiry. */
async function issue(h: BrainHarness): Promise<{ readonly code: string; readonly expiresAt: string }> {
  const result = await createCode(h.deps, ALLOW, BRAIN_URL);
  assert.ok(result.ok, result.ok ? '' : result.message);
  const parsed = parseConnectionString(result.connection);
  assert.ok(parsed, 'connection string parses');
  assert.equal(parsed.brainUrl, BRAIN_URL);
  return { code: parsed.code, expiresAt: result.expiresAt };
}

const wrongCode = (code: string): string => (code[0] === 'A' ? 'B' : 'A') + code.slice(1);

function pairRequest(body: object): WebTriggerRequestShape {
  return { method: 'POST', userPath: BRAIN_ROUTES.pair, body: JSON.stringify(body) };
}

const redeemBody = (code: string, gateUrl = TEST_GATE_URL) => ({ v: 'v1', code, workspaceUuid: TEST_WS, gateUrl });

/** Signed like Gate would sign it, with the given key. */
function signed(h: BrainHarness, path: string, payload: object, key: SigningKey): WebTriggerRequestShape {
  const body = JSON.stringify(payload);
  const headers = signRequest({ method: 'POST', path, body }, key, h.clock.now.getTime());
  return { method: 'POST', userPath: path, headers, body };
}

const refusal = (response: WebTriggerResponseShape) => ({ statusCode: response.statusCode, body: response.body });

// --- code issue, TTL and single use -------------------------------------------

test('code: valid exactly up to its expiry, refused from the instant it expires', async () => {
  const early = brainHarness({ pairing: 'UNPAIRED' });
  const offer = await issue(early);
  early.clock.now = new Date(Date.parse(offer.expiresAt) - 1);
  assert.equal((await handleBrainRequest(early.deps, pairRequest(redeemBody(offer.code)))).statusCode, 200, 'one millisecond before expiry');

  const boundary = brainHarness({ pairing: 'UNPAIRED' });
  const expiring = await issue(boundary);
  assert.equal(Date.parse(expiring.expiresAt) - boundary.clock.now.getTime(), PAIRING_TTL_MS);
  boundary.clock.now = new Date(Date.parse(expiring.expiresAt));
  assert.equal((await handleBrainRequest(boundary.deps, pairRequest(redeemBody(expiring.code)))).statusCode, 403, 'at the expiry instant');
  assert.equal(boundary.store.pairingRecord, null);
});

test('code: single use, a second redemption of the same code is refused', async () => {
  const h = brainHarness({ pairing: 'UNPAIRED' });
  const offer = await issue(h);
  assert.equal((await handleBrainRequest(h.deps, pairRequest(redeemBody(offer.code)))).statusCode, 200);
  await h.reload();
  assert.equal(h.store.pairingRecord?.status, 'PENDING');
  assert.equal((await handleBrainRequest(h.deps, pairRequest(redeemBody(offer.code)))).statusCode, 403);
});

test('code: of two concurrent redemptions of the right code, exactly one succeeds', async () => {
  const h = brainHarness({ pairing: 'UNPAIRED' });
  const offer = await issue(h);
  const results = await Promise.all([1, 2].map(() => handleBrainRequest(h.deps, pairRequest(redeemBody(offer.code)))));
  assert.deepEqual(results.map((r) => r.statusCode).sort(), [200, 403]);
  assert.equal(results.filter((r) => r.statusCode === 200).length, 1);
});

test('code: a new code replaces the old one, which no longer works', async () => {
  const h = brainHarness({ pairing: 'UNPAIRED' });
  const first = await issue(h);
  const second = await issue(h);
  assert.notEqual(first.code, second.code);
  assert.equal((await handleBrainRequest(h.deps, pairRequest(redeemBody(first.code)))).statusCode, 403);
  assert.equal((await handleBrainRequest(h.deps, pairRequest(redeemBody(second.code)))).statusCode, 200);
});

// --- attempt limit -------------------------------------------------------------

test('attempts: after the limit even the right code is refused, and concurrent wrong guesses cannot exceed it', async () => {
  const sequential = brainHarness({ pairing: 'UNPAIRED' });
  const offer = await issue(sequential);
  for (let n = 0; n < MAX_PAIRING_ATTEMPTS; n += 1) {
    assert.equal((await handleBrainRequest(sequential.deps, pairRequest(redeemBody(wrongCode(offer.code))))).statusCode, 403);
  }
  assert.equal((await handleBrainRequest(sequential.deps, pairRequest(redeemBody(offer.code)))).statusCode, 403, 'the right code, after the limit');

  const concurrent = brainHarness({ pairing: 'UNPAIRED' });
  const second = await issue(concurrent);
  await Promise.all(Array.from({ length: 20 }, () => handleBrainRequest(concurrent.deps, pairRequest(redeemBody(wrongCode(second.code))))));
  const slots = [...concurrent.store.claims].filter((name) => name.startsWith(`pairing-attempt:`));
  assert.equal(slots.length, MAX_PAIRING_ATTEMPTS, 'every guess claimed a slot, never more');
  assert.equal((await handleBrainRequest(concurrent.deps, pairRequest(redeemBody(second.code)))).statusCode, 403);
});

// --- refusals look identical ----------------------------------------------------

test('refusals: every reason to refuse produces the same response', async () => {
  const responses: WebTriggerResponseShape[] = [];
  const wrong = brainHarness({ pairing: 'UNPAIRED' });
  const wrongOffer = await issue(wrong);
  responses.push(await handleBrainRequest(wrong.deps, pairRequest(redeemBody(wrongCode(wrongOffer.code)))));

  const expired = brainHarness({ pairing: 'UNPAIRED' });
  const expiredOffer = await issue(expired);
  expired.clock.now = new Date(Date.parse(expiredOffer.expiresAt) + 1000);
  responses.push(await handleBrainRequest(expired.deps, pairRequest(redeemBody(expiredOffer.code))));

  const bad = brainHarness({ pairing: 'UNPAIRED' });
  const badOffer = await issue(bad);
  responses.push(await handleBrainRequest(bad.deps, pairRequest(redeemBody(badOffer.code, 'https://evil.example/gate'))));

  const none = brainHarness({ pairing: 'UNPAIRED' });
  responses.push(await handleBrainRequest(none.deps, pairRequest(redeemBody('ABCDEF'))));

  const paired = brainHarness();
  responses.push(await handleBrainRequest(paired.deps, pairRequest(redeemBody('ABCDEF'))));

  responses.push(await handleBrainRequest(none.deps, pairRequest({ v: 'v1', code: 'x' })));

  const shapes = responses.map(refusal);
  for (const shape of shapes) assert.deepEqual(shape, shapes[0]);
  assert.equal(shapes[0]?.statusCode, 403);
  assert.equal(JSON.parse(shapes[0]?.body ?? '').error.code, 'PAIRING_REFUSED');
});

test('gate url: only a Forge web trigger may be named, and a refused url does not spend the code', async () => {
  const h = brainHarness({ pairing: 'UNPAIRED' });
  const offer = await issue(h);
  for (const gateUrl of ['https://evil.example/gate', 'https://acme.atlassian.net/x', 'http://c0ffee.webtrigger.atlassian.app/gate', 'https://a.webtrigger.atlassian.app/../x']) {
    assert.equal((await handleBrainRequest(h.deps, pairRequest(redeemBody(offer.code, gateUrl)))).statusCode, 403, gateUrl);
  }
  assert.equal(h.store.pairingRecord, null);
  assert.equal((await handleBrainRequest(h.deps, pairRequest(redeemBody(offer.code)))).statusCode, 200);
});

test('refused while ACTIVE: no new code, and a redemption is refused without touching the pairing', async () => {
  const h = brainHarness();
  const before = h.store.pairingRecord;
  const result = await createCode(h.deps, ALLOW, BRAIN_URL);
  assert.equal(result.ok, false);
  assert.equal(h.store.offer, null);
  assert.equal((await handleBrainRequest(h.deps, pairRequest(redeemBody('ABCDEF')))).statusCode, 403);
  assert.equal(h.store.pairingRecord, before);
  const unpaired = brainHarness({ pairing: 'UNPAIRED' });
  assert.equal(await generateCode(unpaired.deps, 'https://example.com/x').then((r) => (r.ok ? 'issued' : r.error)), 'NOT_WEBTRIGGER');
});

// --- confirm -------------------------------------------------------------------

async function pendingHarness() {
  const h = brainHarness({ pairing: 'UNPAIRED' });
  const offer = await issue(h);
  assert.equal((await handleBrainRequest(h.deps, pairRequest(redeemBody(offer.code)))).statusCode, 200);
  await h.reload();
  const record = h.store.pairingRecord;
  assert.ok(record?.status === 'PENDING');
  return { h, key: record.key };
}

const CONFIRM = { v: 'v1', workspaceUuid: TEST_WS, nonce: 'n'.repeat(32) };

test('confirm: Brain goes ACTIVE only after Gate proves the pairing; a wrong proof leaves it PENDING', async () => {
  const { h, key } = await pendingHarness();
  h.gate.pingReply = async () => ok({ v: 'v1', proof: '0'.repeat(64) });
  const refused = await handleBrainRequest(h.deps, signed(h, BRAIN_ROUTES.pairConfirm, CONFIRM, key));
  assert.equal(refused.statusCode, 403);
  assert.equal(JSON.parse(refused.body).error.code, 'PAIRING_REFUSED');
  assert.equal(h.store.pairingRecord?.status, 'PENDING');

  h.gate.pingReply = null;
  const answered = await handleBrainRequest(h.deps, signed(h, BRAIN_ROUTES.pairConfirm, CONFIRM, key));
  assert.equal(answered.statusCode, 200);
  assert.equal(h.store.pairingRecord?.status, 'ACTIVE');
  const proof = JSON.parse(answered.body).proof as string;
  assert.equal(sealMatches('pairing', { step: 'confirm', workspaceUuid: TEST_WS, nonce: CONFIRM.nonce }, key, proof), true);
});

test('confirm: Gate unreachable is reported and nothing becomes ACTIVE', async () => {
  const { h, key } = await pendingHarness();
  h.gate.pingReply = async () => err({ kind: 'UNREACHABLE', message: 'ECONNRESET' });
  const response = await handleBrainRequest(h.deps, signed(h, BRAIN_ROUTES.pairConfirm, CONFIRM, key));
  assert.deepEqual([response.statusCode, JSON.parse(response.body).error.code], [502, 'GATE_PUSH_FAILED']);
  assert.equal(h.store.pairingRecord?.status, 'PENDING');
});

test('confirm: a wrong workspace is refused as unauthenticated; ACTIVE confirm answers without pinging Gate again', async () => {
  const { h, key } = await pendingHarness();
  const other = { ...CONFIRM, workspaceUuid: '22222222-2222-4222-8222-222222222222' as typeof TEST_WS };
  assert.equal((await handleBrainRequest(h.deps, signed(h, BRAIN_ROUTES.pairConfirm, other, key))).statusCode, 401);

  let pings = 0;
  h.gate.pingReply = null;
  await handleBrainRequest(h.deps, signed(h, BRAIN_ROUTES.pairConfirm, CONFIRM, key));
  await h.reload();
  h.gate.ping = async () => {
    pings += 1;
    return err({ kind: 'UNREACHABLE', message: 'must not be called' });
  };
  const again = await handleBrainRequest(h.deps, signed(h, BRAIN_ROUTES.pairConfirm, { ...CONFIRM, nonce: 'm'.repeat(32) }, key));
  assert.equal(again.statusCode, 200, 'idempotent once ACTIVE');
  assert.equal(pings, 0);
});

test('signed routes: a forged signature, a tampered body and a wrong workspace are all refused', async () => {
  const h = brainHarness();
  const payload = { v: 'v1', key: { workspaceUuid: TEST_WS, repoUuid: '22222222-2222-4222-8222-222222222222', prId: 7, headSha: 'a'.repeat(40) }, spaceKey: 'MPLAT', actor: { accountId: '712020:mob-dev', displayName: 'Mia' } };
  const forged = signed(h, BRAIN_ROUTES.signoff, payload, { id: 'test', secret: 'z'.repeat(64) });
  assert.equal((await handleBrainRequest(h.deps, forged)).statusCode, 401);

  const good = signed(h, BRAIN_ROUTES.signoff, payload, TEST_KEY);
  const tampered = { ...good, body: (good.body ?? '').replace('MPLAT', 'MOB') };
  assert.equal((await handleBrainRequest(h.deps, tampered)).statusCode, 401);

  const otherWorkspace = { ...payload, key: { ...payload.key, workspaceUuid: '22222222-2222-4222-8222-222222222222' } };
  assert.equal((await handleBrainRequest(h.deps, signed(h, BRAIN_ROUTES.signoff, otherWorkspace, TEST_KEY))).statusCode, 401);
});

test('not paired: every route but confirm answers NOT_PAIRED while PENDING or unpaired', async () => {
  const { h, key } = await pendingHarness();
  const analyze = signed(h, BRAIN_ROUTES.verdict, { v: 'v1', key: { workspaceUuid: TEST_WS, repoUuid: '22222222-2222-4222-8222-222222222222', prId: 7, headSha: 'a'.repeat(40) } }, key);
  assert.deepEqual([(await handleBrainRequest(h.deps, analyze)).statusCode, JSON.parse((await handleBrainRequest(h.deps, analyze)).body).error.code], [503, 'NOT_PAIRED']);

  const unpaired = brainHarness({ pairing: 'UNPAIRED' });
  assert.equal((await handleBrainRequest(unpaired.deps, signed(unpaired, BRAIN_ROUTES.verdict, { v: 'v1' }, TEST_KEY))).statusCode, 503);
});

// --- unpair ----------------------------------------------------------------------

test('unpair: Gate is asked first, proves it deleted its pairing, and the sealed entry verifies', async () => {
  const h = brainHarness();
  assert.deepEqual(await unpair(h.deps, false), ok({ gateConfirmed: true }));
  assert.equal(h.store.pairingRecord, null);
  const entry = h.store.audit.find((event) => event.kind === 'UNPAIRED');
  assert.ok(entry && auditHolds(entry, TEST_KEY));
  assert.equal(auditHolds({ ...entry, detail: { ...entry.detail, gateConfirmed: false } }, TEST_KEY), false, 'an edited entry does not verify');
});

test('unpair: Gate unreachable or unproven fails unless forced; forcing removes Brain\'s side only', async () => {
  const h = brainHarness();
  h.gate.unpairReply = async () => err({ kind: 'UNREACHABLE', message: 'timeout' });
  assert.deepEqual(await unpair(h.deps, false), err('GATE_UNREACHABLE'));
  assert.ok(h.store.pairingRecord, 'kept');

  h.gate.unpairReply = async () => ok({ v: 'v1', proof: 'f'.repeat(64) });
  assert.deepEqual(await unpair(h.deps, false), err('GATE_PROOF_WRONG'));
  assert.ok(h.store.pairingRecord, 'still kept');

  assert.deepEqual(await unpair(h.deps, true), ok({ gateConfirmed: false }));
  assert.equal(h.store.pairingRecord, null);
});

// --- admin ----------------------------------------------------------------------

test('admin: every method refuses a viewer without Jira ADMINISTER, and says so when Jira cannot tell', async () => {
  const h = brainHarness();
  const denied = await adminView(h.deps, DENY);
  assert.deepEqual(denied, { status: 'FORBIDDEN', message: 'Only Jira administrators can manage Ripple.' });
  assert.equal((await createCode(h.deps, DENY, BRAIN_URL)).ok, false);
  assert.equal((await unpairFromAdmin(h.deps, DENY, true)).ok, false);
  assert.equal((await saveSettingsFromAdmin(h.deps, DENY, { riskProjectKey: 'RISK', issueType: 'Task', overrideStatus: 'Accepted', riskOfficers: [] })).ok, false);
  assert.ok(h.store.pairingRecord, 'a denied unpair removed nothing');
  assert.equal(h.store.settingsValue.riskProjectKey, '');

  const unknown = await adminView(h.deps, async () => {
    throw new Error('mypermissions: HTTP 503');
  });
  assert.equal(unknown.status, 'UNAVAILABLE');
});

test('settings: validated on save; a bad project key, a bad account id or a repeated officer is refused', async () => {
  const h = brainHarness();
  const good = { riskProjectKey: 'RISK', issueType: 'Task', overrideStatus: 'Risk Accepted', riskOfficers: ['712020:risk-officer'] };
  assert.equal((await saveSettingsFromAdmin(h.deps, ALLOW, good)).ok, true);
  assert.deepEqual(h.store.settingsValue, good);
  for (const bad of [
    { ...good, riskProjectKey: 'risk project' },
    { ...good, riskOfficers: ['not an account id!'] },
    { ...good, riskOfficers: ['712020:a', '712020:a'] },
    { ...good, issueType: '' },
    { ...good, extra: true },
  ]) {
    assert.equal(parseSettings(bad).ok, false, JSON.stringify(bad));
  }
  assert.equal((await saveSettingsFromAdmin(h.deps, ALLOW, { ...good, riskProjectKey: 'bad key' })).ok, false);
  assert.deepEqual(h.store.settingsValue, good, 'nothing changed on refusal');
});

test('storage layout: pairing secrets and offers use the names the store expects', () => {
  assert.equal(BRAIN_STORAGE.pairing, 'pairing');
  assert.equal(BRAIN_STORAGE.attemptSlot('offer', 2), 'pairing-attempt:offer:2');
  assert.equal(connectionString(BRAIN_URL, 'ABCDEF'), `${BRAIN_URL}#ABCDEF`);
  assert.equal(parseConnectionString(`${BRAIN_URL}#abcdef`)?.code, 'ABCDEF', 'codes are read case-insensitively');
  assert.equal(parseConnectionString(`${BRAIN_URL}#ABC0EF`), null, 'zero and O are not in the alphabet');
});
