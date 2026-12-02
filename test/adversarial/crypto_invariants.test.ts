/**
 * Phase 2: cryptographic invariants of sign-off attestations, and replay across contexts.
 *
 * `attestationHolds` is the verifier (there is no separate verifySignoff): Gate's decision route calls
 * it before storing anything, and the merge check calls it again on every stored sign-off. The
 * end-to-end cases go through the real Gate router with correctly signed requests, so only the
 * attestation layer is under test, not the request-signing layer in front of it.
 */
import {
  GATE_ROUTES,
  attestationHolds,
  factsOf,
  parseRepoUuid,
  parseWorkspaceUuid,
  sealOf,
  signRequest,
  stableJson,
  type AnalysisKey,
  type AttestedFacts,
} from '@ripple/contracts';
import { describe, expect, test } from 'vitest';
import { handleGateRequest } from '../../apps/gate/src/router.ts';
import { BILLING_DEV, keyFor, knownGap, must, sha, signoffDecision, world, type SignoffDecision, type World } from '../../tests/verification/harness.ts';
import { SHARED } from '../../tests/wiring.ts';

const KEY = keyFor(sha('a'));
const GENUINE = signoffDecision(KEY, BILLING_DEV, 'BILLING');
const FACTS = factsOf(GENUINE);
const W2 = must(parseWorkspaceUuid('{33333333-3333-4333-8333-333333333333}'));
const R2 = must(parseRepoUuid('{44444444-4444-4444-8444-444444444444}'));

/** A decision about another context, correctly attested for that context. */
function attestedFor(key: AnalysisKey, change: Partial<SignoffDecision> = {}): SignoffDecision {
  const decision = { ...signoffDecision(key, BILLING_DEV, 'BILLING'), ...change };
  const { attestation: _old, ...body } = decision;
  return { ...decision, attestation: { keyId: SHARED.id, mac: sealOf('attestation', factsOf(body as SignoffDecision), SHARED) } };
}

/** The decision as somebody holding the MAC would replay it, relabelled. The MAC is not touched. */
const relabelled = (decision: SignoffDecision, key: AnalysisKey): SignoffDecision => ({ ...decision, key });

/** A correctly signed request with this exact body, byte for byte. */
async function pushRaw(w: World, body: string) {
  const headers = Object.fromEntries(Object.entries(signRequest({ method: 'POST', path: GATE_ROUTES.decision, body }, SHARED, w.gate.clock.now.getTime())).map(([name, value]) => [name, [value]]));
  const response = await handleGateRequest(w.gateDeps, { method: 'POST', userPath: GATE_ROUTES.decision, headers, body });
  return { status: response.statusCode, body: JSON.parse(response.body) as { outcome?: string; error?: { code?: string } } };
}

async function pending(): Promise<World> {
  const w = await world();
  await w.push(sha('a'));
  return w;
}

const stored = (w: World): number => [...w.gate.store.signoffs.values()].reduce((sum, slots) => sum + slots.size, 0);

// --- 1. single-bit tamper resistance --------------------------------------------------------

describe('single-bit tamper resistance', () => {
  /** Every string field the attestation binds, by the name the threat model uses. */
  const STRING_FIELDS: readonly [string, (facts: AttestedFacts) => string, (facts: AttestedFacts, value: string) => AttestedFacts][] = [
    ['workspace_id', (f) => f.key.workspaceUuid, (f, v) => ({ ...f, key: { ...f.key, workspaceUuid: v as never } })],
    ['repo_id', (f) => f.key.repoUuid, (f, v) => ({ ...f, key: { ...f.key, repoUuid: v as never } })],
    ['head_sha', (f) => f.key.headSha, (f, v) => ({ ...f, key: { ...f.key, headSha: v as never } })],
    ['space_id', (f) => (f as { spaceKey: string }).spaceKey, (f, v) => ({ ...f, spaceKey: v }) as AttestedFacts],
    ['account_id', (f) => f.accountId, (f, v) => ({ ...f, accountId: v })],
    ['authorization', (f) => (f as { authorization: string }).authorization, (f, v) => ({ ...f, authorization: v }) as AttestedFacts],
    ['timestamp', (f) => f.decidedAt, (f, v) => ({ ...f, decidedAt: v })],
    ['type', (f) => f.type, (f, v) => ({ ...f, type: v }) as unknown as AttestedFacts],
  ];

  /** Every string one bit away: each of the 16 bits of each UTF-16 code unit. */
  function* flips(value: string): Generator<string> {
    for (let index = 0; index < value.length; index += 1) {
      for (let bit = 0; bit < 16; bit += 1) {
        yield value.slice(0, index) + String.fromCharCode(value.charCodeAt(index) ^ (1 << bit)) + value.slice(index + 1);
      }
    }
  }

  test.each(STRING_FIELDS)('every single-bit flip of %s fails verification', (_name, read, write) => {
    expect(attestationHolds(FACTS, GENUINE.attestation, [SHARED]), 'control').toBe(true);
    let tried = 0;
    for (const flipped of flips(read(FACTS))) {
      tried += 1;
      expect(attestationHolds(write(FACTS, flipped), GENUINE.attestation, [SHARED]), `${JSON.stringify(flipped)}`).toBe(false);
    }
    expect(tried).toBe(read(FACTS).length * 16);
  });

  test('every single-bit flip of pr_id (bits 0-52 of the number) fails verification', () => {
    for (let bit = 0; bit < 53; bit += 1) {
      const prId = bit < 31 ? FACTS.key.prId ^ (1 << bit) : FACTS.key.prId + 2 ** bit;
      expect(attestationHolds({ ...FACTS, key: { ...FACTS.key, prId } }, GENUINE.attestation, [SHARED]), `bit ${bit}`).toBe(false);
    }
  });

  test('every single-bit flip of the key id fails verification', () => {
    for (const keyId of flips(GENUINE.attestation.keyId)) {
      expect(attestationHolds(FACTS, { ...GENUINE.attestation, keyId }, [SHARED]), keyId).toBe(false);
    }
  });

  test('every single-bit flip of the MAC, as bytes and as hex text, fails verification', () => {
    for (let bit = 0; bit < 256; bit += 1) {
      const bytes = Buffer.from(GENUINE.attestation.mac, 'hex');
      bytes[bit >> 3] = (bytes[bit >> 3] ?? 0) ^ (1 << (bit & 7));
      expect(attestationHolds(FACTS, { ...GENUINE.attestation, mac: bytes.toString('hex') }, [SHARED]), `byte bit ${bit}`).toBe(false);
    }
    for (const mac of flips(GENUINE.attestation.mac)) {
      expect(attestationHolds(FACTS, { ...GENUINE.attestation, mac }, [SHARED])).toBe(false);
    }
  });

  test('through Gate: a flip in each field is refused on the wire and nothing is stored', async () => {
    const w = await pending();
    const variants: SignoffDecision[] = [
      relabelled(GENUINE, { ...KEY, workspaceUuid: (KEY.workspaceUuid.slice(0, -1) + '0') as never }),
      relabelled(GENUINE, { ...KEY, repoUuid: (KEY.repoUuid.slice(0, -1) + '3') as never }),
      relabelled(GENUINE, { ...KEY, prId: KEY.prId ^ 1 }),
      relabelled(GENUINE, { ...KEY, headSha: ('c' + KEY.headSha.slice(1)) as never }),
      { ...GENUINE, spaceKey: 'PORTAL' as never },
      { ...GENUINE, signer: { ...GENUINE.signer, accountId: GENUINE.signer.accountId.replace('bill-dev', 'bill-deu') as never } },
      { ...GENUINE, authorization: 'ROSTER_MEMBEQ' as never },
      { ...GENUINE, decidedAt: '2026-11-26T10:00:04.000Z' as never },
    ];
    for (const variant of variants) {
      const answer = await w.pushDecision(variant);
      expect([400, 401, 404], JSON.stringify(answer.body)).toContain(answer.status);
    }
    expect(stored(w), 'no tampered decision may be stored').toBe(0);
    expect((await w.pushDecision(GENUINE)).body.outcome, 'control').toBe('APPLIED');
  });

  test('a single-bit flip in a stored sign-off (KV) blocks the merge', async () => {
    const mutations: readonly [string, (entry: Record<string, unknown>) => void][] = [
      ['signedAt', (entry) => (entry['signedAt'] = String(entry['signedAt']).replace('.000Z', '.001Z'))],
      ['authorization', (entry) => (entry['authorization'] = 'ROSTER_MEMBEQ')],
      ['signer.accountId', (entry) => (entry['signer'] = { ...(entry['signer'] as object), accountId: BILLING_DEV.accountId.replace('bill-dev', 'bill-deu') })],
      ['headSha', (entry) => (entry['headSha'] = 'c' + String(entry['headSha']).slice(1))],
    ];
    for (const [field, mutate] of mutations) {
      const w = await world();
      await w.push(sha('a'));
      await w.signEverything();
      expect(await w.merge(), 'control').toBe('MERGE_PERMITTED');
      mutate(w.storedSignoff(sha('a'), 'BILLING') as unknown as Record<string, unknown>);
      const verdict = await w.merge().catch(() => 'MERGE_BLOCKED (check threw)');
      expect(verdict, field).not.toBe('MERGE_PERMITTED');
    }
  });
});

// --- 2. cross-context replay ------------------------------------------------------------------

describe('cross-context replay', () => {
  test('cross-tenant: an attestation valid for workspace W2 is refused by the gate paired with W1, as itself or relabelled', async () => {
    const w = await pending();
    const forW2 = attestedFor({ ...KEY, workspaceUuid: W2 });
    expect(attestationHolds(factsOf(forW2), forW2.attestation, [SHARED]), 'setup: valid for W2').toBe(true);
    expect((await w.pushDecision(forW2)).status, 'as itself: wrong workspace').toBe(401);
    expect((await w.pushDecision(relabelled(forW2, KEY))).status, 'relabelled to W1: MAC fails').toBe(401);
    expect(stored(w)).toBe(0);
  });

  test('cross-repo: an attestation valid for repo R2 is refused for R1, as itself or relabelled', async () => {
    const w = await pending();
    const forR2 = attestedFor({ ...KEY, repoUuid: R2 });
    expect(attestationHolds(factsOf(forR2), forR2.attestation, [SHARED]), 'setup: valid for R2').toBe(true);
    const asItself = await w.pushDecision(forR2);
    expect(asItself.body.error?.code, 'as itself: Gate has no analysis for R2').toBe('ANALYSIS_NOT_FOUND');
    expect((await w.pushDecision(relabelled(forR2, KEY))).status, 'relabelled to R1: MAC fails').toBe(401);
    expect(stored(w)).toBe(0);
  });

  test('cross-PR: a sign-off for PR 7 does not count for PR 8 at the same repo and commit', async () => {
    const w = await world();
    await w.push(sha('a'));
    await w.push(sha('a'), undefined, 8);
    await w.signEverything();
    expect(await w.merge(), 'PR 7 is signed').toBe('MERGE_PERMITTED');
    expect(await w.merge(8), 'PR 8 is not').toBe('MERGE_BLOCKED');

    const stolen = signoffDecision(KEY, BILLING_DEV, 'BILLING');
    const before = w.gateState();
    const replay = await w.pushDecision(relabelled(stolen, keyFor(sha('a'), 8)));
    expect([replay.status, replay.body.error?.code], 'the MAC covers the PR id').toEqual([401, 'UNAUTHENTICATED']);
    expect(w.gateState(), 'no trace').toBe(before);
    expect(await w.merge(8)).toBe('MERGE_BLOCKED');
  });

  test('cross-purpose: an audit or pairing MAC over the same facts is not an attestation', () => {
    for (const label of ['audit', 'pairing'] as const) {
      const payload = { ...FACTS, key: { workspaceUuid: KEY.workspaceUuid, repoUuid: KEY.repoUuid, prId: KEY.prId, headSha: KEY.headSha } };
      expect(attestationHolds(FACTS, { keyId: SHARED.id, mac: sealOf(label, payload, SHARED) }, [SHARED]), label).toBe(false);
    }
  });
});

// --- 3. canonical serialisation (RIPPLE-V6) -----------------------------------------------------

describe('canonical serialisation', () => {
  test('the MAC is over stableJson: key order of the payload cannot make a second MAC', () => {
    const reversed = Object.fromEntries(Object.entries(FACTS).reverse()) as unknown as AttestedFacts;
    expect(stableJson(reversed)).toBe(stableJson(FACTS));
    expect(attestationHolds(reversed, GENUINE.attestation, [SHARED])).toBe(true);
  });

  test('wire formatting (unsorted keys, extra whitespace) is not attested: the same facts are the same decision', async () => {
    const w = await pending();
    const shuffled = Object.fromEntries(Object.entries(GENUINE).reverse());
    const body = JSON.stringify({ decision: shuffled, v: 'v1' }, null, '\t\t ');
    expect((await pushRaw(w, body)).body.outcome).toBe('APPLIED');
    expect((await w.pushDecision(GENUINE)).body.outcome, 'and sending it again changes nothing').toBe('APPLIED');
    expect(stored(w)).toBe(1);
  });

  /** The body with `extra` spliced in as the first or last member of the decision object. */
  const withDuplicate = (extra: string, where: 'first' | 'last'): string => {
    const decision = JSON.stringify(GENUINE);
    const spliced = where === 'first' ? `{${extra},${decision.slice(1)}` : `${decision.slice(0, -1)},${extra}}`;
    return `{"v":"v1","decision":${spliced}}`;
  };

  test('duplicate keys: the canonical check and the decoder read the same (last) value, so there is no parser differential', async () => {
    const w = await pending();
    expect((await pushRaw(w, withDuplicate('"spaceKey":"PORTAL"', 'last'))).status, 'last wins: PORTAL, MAC fails').toBe(401);
    expect((await pushRaw(w, withDuplicate('"spaceKey":"billing"', 'last'))).body.error?.code, 'last wins: lower case, refused as non-canonical').toBe('INVALID_ATTESTATION_CANONICAL_FORM');
    expect((await pushRaw(w, withDuplicate(`"key":${JSON.stringify({ ...KEY, headSha: KEY.headSha.toUpperCase() })}`, 'last'))).body.error?.code).toBe('INVALID_ATTESTATION_CANONICAL_FORM');
    expect(stored(w)).toBe(0);
    expect((await pushRaw(w, withDuplicate('"spaceKey":"billing"', 'first'))).body.outcome, 'first is overridden by the genuine value').toBe('APPLIED');
  });

  test('duplicate top-level "decision": the last one is the one judged', async () => {
    const w = await pending();
    const tampered = { ...GENUINE, spaceKey: 'PORTAL' };
    expect((await pushRaw(w, `{"v":"v1","decision":${JSON.stringify(GENUINE)},"decision":${JSON.stringify(tampered)}}`)).status).toBe(401);
    expect(stored(w)).toBe(0);
  });

  /** Non-canonical spellings, each sent with a MAC that is valid over exactly that spelling. */
  const respellings: readonly [string, Partial<SignoffDecision> | ((d: SignoffDecision) => SignoffDecision)][] = [
    ['upper-case head SHA', (d) => ({ ...d, key: { ...d.key, headSha: d.key.headSha.toUpperCase() as never } })],
    ['braced workspace UUID', (d) => ({ ...d, key: { ...d.key, workspaceUuid: `{${d.key.workspaceUuid}}` as never } })],
    ['repo UUID with a trailing newline', (d) => ({ ...d, key: { ...d.key, repoUuid: `${d.key.repoUuid}\n` as never } })],
    ['lower-case space key', { spaceKey: 'billing' as never }],
    ['space key with trailing space', { spaceKey: 'BILLING ' as never }],
    ['timestamp without milliseconds', { decidedAt: '2026-11-26T10:00:05Z' as never }],
    ['timestamp with an offset', { decidedAt: '2026-11-26T11:00:05.000+01:00' as never }],
    ['timestamp with a five-digit year', { decidedAt: '+02026-11-26T10:00:05.000Z' as never }],
    ['authorization in lower case', { authorization: 'roster_member' as never }],
    ['account id with a zero-width space', (d) => ({ ...d, signer: { ...d.signer, accountId: `${d.signer.accountId}\u200b` as never } })],
  ];
  test.each(respellings)('%s is refused as non-canonical before the MAC is checked', async (_how, change) => {
    const w = await pending();
    const respelled = typeof change === 'function' ? change(GENUINE) : { ...GENUINE, ...change };
    const { attestation: _old, ...body } = respelled;
    // A MAC that is correct for this spelling: if the canonical check ran after the HMAC, this would pass it.
    const mac = sealOf('attestation', { ...factsOf(body as SignoffDecision), key: { workspaceUuid: respelled.key.workspaceUuid, repoUuid: respelled.key.repoUuid, prId: respelled.key.prId, headSha: respelled.key.headSha } }, SHARED);
    const answer = await w.pushDecision({ ...respelled, attestation: { keyId: SHARED.id, mac } });
    expect([answer.status, answer.body.error?.code]).toEqual([400, 'INVALID_ATTESTATION_CANONICAL_FORM']);
    expect(attestationHolds(factsOf(body as SignoffDecision), { keyId: SHARED.id, mac }, [SHARED]), 'and the verifier itself fails closed').toBe(false);
    expect(stored(w)).toBe(0);
  });
});

// --- 4. clock skew and timestamp limits --------------------------------------------------------

describe('clock skew and timestamp limits', () => {
  const at = async (decidedAt: string): Promise<boolean> => {
    const w = await pending();
    const answer = await w.pushDecision(attestedFor(KEY, { decidedAt: decidedAt as never }));
    return answer.status !== 200 || answer.body.outcome !== 'APPLIED';
  };

  test('control: a decision from moments before Gate\'s clock is applied', async () => {
    expect(await at('2026-11-26T10:00:05.000Z')).toBe(false);
  });

  // Gate checks no time at all: decidedAt is bound by the MAC, but never compared with Gate's clock.
  // Replay is bounded by the head SHA instead (a new push makes every old decision STALE_SHA).
  knownGap('ADV-C1', 'a decision dated in the future (2099) is refused', () => at('2099-01-01T00:00:00.000Z'));
  knownGap('ADV-C1', 'a decision dated one hour ahead of Gate\'s clock is refused', async () => {
    const w = await pending();
    const ahead = new Date(w.gate.clock.now.getTime() + 3_600_000).toISOString();
    const answer = await w.pushDecision(attestedFor(KEY, { decidedAt: ahead as never }));
    return answer.body.outcome !== 'APPLIED';
  });
  knownGap('ADV-C2', 'a decision older than any reasonable TTL (2016) is refused', () => at('2016-01-01T00:00:00.000Z'));
});
