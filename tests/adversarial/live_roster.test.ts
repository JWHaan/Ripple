/**
 * RIPPLE-V3 / V8 under attack: the live roster answer Brain gives Gate at merge time.
 *
 * The merge check now asks Brain, at every passing evaluation, whether each counted signer is still
 * on their space's live roster. That answer becomes a new thing an attacker would like to forge,
 * replay or edit: a "MEMBER" for someone who has left would make V8 open again. These cases attack
 * the seal itself (bit flips, cross-purpose MACs, second spellings) and then the wire, end to end,
 * through both real apps.
 */
import {
  attestRosterCheck,
  attestationHolds,
  factsOf,
  ok,
  rosterCheckAttested,
  sealOf,
  type CallError,
  type Result,
  type RosterCheckResponse,
} from '@ripple/contracts';
import { describe, expect, test } from 'vitest';
import { BILLING_DEV, BILLING_LEAD, BILLING_TEAM, USER_U, keyFor, sha, signedWorld, signoffDecision, type World } from '../verification/harness.ts';
import { SHARED } from '../wiring.ts';

const KEY = keyFor(sha('a'));
const FACTS = {
  key: KEY,
  nonce: '6f1c2a40-9b7e-4d3a-8c55-0e2f4b6a8d10',
  checkedAt: '2026-11-26T10:00:05.000Z',
  results: [
    { spaceKey: 'BILLING', accountId: BILLING_DEV.accountId, status: 'REVOKED' },
    { spaceKey: 'PORTAL', accountId: '712020:port-lead', status: 'MEMBER' },
  ],
} as unknown as Omit<RosterCheckResponse, 'v' | 'attestation'>;
const GENUINE: RosterCheckResponse = { v: 'v1', ...FACTS, attestation: attestRosterCheck(FACTS, SHARED) };

function* flips(value: string): Generator<string> {
  for (let index = 0; index < value.length; index += 1) {
    for (let bit = 0; bit < 16; bit += 1) {
      yield value.slice(0, index) + String.fromCharCode(value.charCodeAt(index) ^ (1 << bit)) + value.slice(index + 1);
    }
  }
}

type Field = readonly [string, (r: RosterCheckResponse) => string, (r: RosterCheckResponse, v: string) => RosterCheckResponse];
const result = (r: RosterCheckResponse, index: number, change: object): RosterCheckResponse => ({
  ...r,
  results: r.results.map((entry, at) => (at === index ? ({ ...entry, ...change } as typeof entry) : entry)),
});
const FIELDS: readonly Field[] = [
  ['workspace_id', (r) => r.key.workspaceUuid, (r, v) => ({ ...r, key: { ...r.key, workspaceUuid: v as never } })],
  ['repo_id', (r) => r.key.repoUuid, (r, v) => ({ ...r, key: { ...r.key, repoUuid: v as never } })],
  ['head_sha', (r) => r.key.headSha, (r, v) => ({ ...r, key: { ...r.key, headSha: v as never } })],
  ['nonce', (r) => r.nonce, (r, v) => ({ ...r, nonce: v })],
  ['checked_at', (r) => r.checkedAt, (r, v) => ({ ...r, checkedAt: v as never })],
  ['result space', (r) => r.results[0]!.spaceKey, (r, v) => result(r, 0, { spaceKey: v })],
  ['result account', (r) => r.results[0]!.accountId, (r, v) => result(r, 0, { accountId: v })],
  ['result status', (r) => r.results[0]!.status, (r, v) => result(r, 0, { status: v })],
];

describe('the roster answer seal', () => {
  test.each(FIELDS)('every single-bit flip of %s fails verification', (_name, read, write) => {
    expect(rosterCheckAttested(GENUINE, [SHARED]), 'control').toBe(true);
    let tried = 0;
    for (const flipped of flips(read(GENUINE))) {
      tried += 1;
      expect(rosterCheckAttested(write(GENUINE, flipped), [SHARED]), JSON.stringify(flipped)).toBe(false);
    }
    expect(tried).toBe(read(GENUINE).length * 16);
  });

  test('every single-bit flip of pr_id and of the MAC fails verification', () => {
    for (let bit = 0; bit < 53; bit += 1) {
      const prId = bit < 31 ? KEY.prId ^ (1 << bit) : KEY.prId + 2 ** bit;
      expect(rosterCheckAttested({ ...GENUINE, key: { ...KEY, prId } }, [SHARED]), `pr bit ${bit}`).toBe(false);
    }
    for (let bit = 0; bit < 256; bit += 1) {
      const bytes = Buffer.from(GENUINE.attestation.mac, 'hex');
      bytes[bit >> 3] = (bytes[bit >> 3] ?? 0) ^ (1 << (bit & 7));
      expect(rosterCheckAttested({ ...GENUINE, attestation: { ...GENUINE.attestation, mac: bytes.toString('hex') } }, [SHARED]), `mac bit ${bit}`).toBe(false);
    }
  });

  test('a result cannot be dropped, added, reordered or swapped between signers', () => {
    const [first, second] = GENUINE.results;
    expect(rosterCheckAttested({ ...GENUINE, results: [first!] }, [SHARED])).toBe(false);
    expect(rosterCheckAttested({ ...GENUINE, results: [...GENUINE.results, first!] }, [SHARED])).toBe(false);
    expect(rosterCheckAttested({ ...GENUINE, results: [second!, first!] }, [SHARED])).toBe(false);
    expect(rosterCheckAttested({ ...GENUINE, results: [{ ...first!, status: second!.status }, { ...second!, status: first!.status }] }, [SHARED])).toBe(false);
  });

  test('cross-purpose: no sign-off, audit or pairing MAC is a roster answer, and no roster answer is a sign-off', () => {
    const decision = signoffDecision(KEY, BILLING_DEV, 'BILLING');
    expect(rosterCheckAttested({ ...GENUINE, attestation: decision.attestation }, [SHARED])).toBe(false);
    for (const label of ['audit', 'pairing'] as const) {
      const payload = { type: 'ROSTER_CHECK', ...FACTS };
      expect(rosterCheckAttested({ ...GENUINE, attestation: { keyId: SHARED.id, mac: sealOf(label, payload, SHARED) } }, [SHARED]), label).toBe(false);
    }
    expect(attestationHolds(factsOf(decision), GENUINE.attestation, [SHARED])).toBe(false);
  });

  test('another key, or no key, verifies nothing', () => {
    expect(rosterCheckAttested(GENUINE, [{ id: SHARED.id, secret: 'z'.repeat(64) }])).toBe(false);
    expect(rosterCheckAttested(GENUINE, [{ ...SHARED, id: 'rotated' }])).toBe(false);
    expect(rosterCheckAttested(GENUINE, [])).toBe(false);
  });

  test('a second spelling is never sealed and never verifies', () => {
    const upper = { ...FACTS, key: { ...KEY, headSha: KEY.headSha.toUpperCase() as never } };
    expect(() => attestRosterCheck(upper, SHARED)).toThrow(/canonical/);
    const lowStatus = result(GENUINE, 0, { status: 'revoked' });
    expect(() => attestRosterCheck(lowStatus, SHARED)).toThrow(/canonical/);
    // Even sealed by someone holding the key, a non-canonical answer is refused.
    const forced = { ...upper, v: 'v1' as const, attestation: { keyId: SHARED.id, mac: sealOf('attestation', { type: 'ROSTER_CHECK', ...upper, key: upper.key }, SHARED) } };
    expect(rosterCheckAttested(forced, [SHARED])).toBe(false);
  });
});

// --- end to end, through both apps ------------------------------------------------------------

const revoke = (w: World) => w.brain.graph.members.set(BILLING_TEAM.teamAri, [BILLING_LEAD, USER_U]);
type Answer = Result<RosterCheckResponse, CallError>;

/** Puts a man in the middle of Gate's roster question: it sees Brain's real answer and returns whatever it likes. */
function intercept(w: World, rewrite: (genuine: Answer, history: readonly Answer[]) => Answer): void {
  const real = w.gateDeps.brain.rosterCheck;
  const history: Answer[] = [];
  Object.assign(w.gateDeps.brain, {
    rosterCheck: async (request: Parameters<typeof real>[0]) => {
      const genuine = await real(request);
      const answer = rewrite(genuine, history);
      history.push(genuine);
      return answer;
    },
  });
}

describe('the roster answer on the wire', () => {
  test('control: a revoked signer blocks the merge', async () => {
    const w = await signedWorld();
    revoke(w);
    expect(await w.merge()).toBe('MERGE_BLOCKED');
  });

  test('rewriting REVOKED to MEMBER in transit blocks: the seal no longer holds', async () => {
    const w = await signedWorld();
    revoke(w);
    intercept(w, (genuine) => (genuine.ok ? ok({ ...genuine.value, results: genuine.value.results.map((entry) => ({ ...entry, status: 'MEMBER' as const })) }) : genuine));
    const outcome = await w.check();
    expect(outcome.status).toBe('FAILED');
    expect(outcome.message).toMatch(/^BLOCKED: ATTESTATION_INVALID: /);
  });

  test('replaying the genuine MEMBER answer from before the signer left blocks: the nonce is fresh', async () => {
    const w = await signedWorld();
    let before: Answer | null = null;
    intercept(w, (genuine, history) => {
      if (history.length === 0) {
        before = genuine;
        return genuine;
      }
      return before ?? genuine;
    });
    expect(await w.merge(), 'the first check, before the revocation, is genuine').toBe('MERGE_PERMITTED');
    revoke(w);
    const outcome = await w.check();
    expect(outcome.status).toBe('FAILED');
    expect(outcome.message).toMatch(/^BLOCKED: ATTESTATION_INVALID: /);
  });

  test('swallowing the answer, or answering with an error, blocks: there is no default to MEMBER', async () => {
    const w = await signedWorld();
    revoke(w);
    intercept(w, () => ({ ok: false, error: { kind: 'UNREACHABLE', message: 'dropped' } }));
    expect(await w.merge()).toBe('MERGE_BLOCKED');
    intercept(w, () => ({ ok: false, error: { kind: 'MALFORMED_RESPONSE', status: 200, message: 'truncated' } }));
    expect(await w.merge()).toBe('MERGE_BLOCKED');
  });

  test('an answer about another pull request on the same commit blocks', async () => {
    const w = await signedWorld();
    revoke(w);
    intercept(w, (genuine) => genuine);
    const other = keyFor(sha('a'), 8);
    Object.assign(w.gateDeps.brain, {
      rosterCheck: async (request: Parameters<typeof w.gateDeps.brain.rosterCheck>[0]) => {
        const facts = { key: other, nonce: request.nonce, checkedAt: '2026-11-26T10:00:05.000Z' as never, results: request.signers.map((s) => ({ ...s, status: 'MEMBER' as const })) };
        return ok({ v: 'v1' as const, ...facts, attestation: attestRosterCheck(facts, SHARED) });
      },
    });
    const outcome = await w.check();
    expect(outcome.status).toBe('FAILED');
    expect(outcome.message).toMatch(/^BLOCKED: ATTESTATION_INVALID: /);
  });

  test('a Brain paired under another key cannot vouch for a signer', async () => {
    const w = await signedWorld();
    const stranger = { id: SHARED.id, secret: 'q'.repeat(64) };
    Object.assign(w.gateDeps.brain, {
      rosterCheck: async (request: Parameters<typeof w.gateDeps.brain.rosterCheck>[0]) => {
        const facts = { key: request.key, nonce: request.nonce, checkedAt: '2026-11-26T10:00:05.000Z' as never, results: request.signers.map((s) => ({ ...s, status: 'MEMBER' as const })) };
        return ok({ v: 'v1' as const, ...facts, attestation: attestRosterCheck(facts, stranger) });
      },
    });
    expect(await w.merge()).toBe('MERGE_BLOCKED');
  });

  test('every counted sign-off, in every space, is put to the live roster', async () => {
    const w = await signedWorld();
    const asked: string[][] = [];
    intercept(w, (genuine) => {
      if (genuine.ok) asked.push(genuine.value.results.map((entry) => `${entry.spaceKey} ${entry.accountId}`));
      return genuine;
    });
    expect(await w.merge()).toBe('MERGE_PERMITTED');
    expect(asked.at(-1)).toEqual([`BILLING ${BILLING_DEV.accountId}`, 'PORTAL 712020:port-lead']);
  });
});
