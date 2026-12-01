/** Gate's storage over a stand-in for the fetch that Forge injects. */
import assert from 'node:assert/strict';
import { beforeEach, test } from 'node:test';
import { parseCommitSha, parseRepoUuid, parseSpaceKey } from '@ripple/contracts';
import { TEST_PR } from '../testing/fakes.ts';
import { recordSignoff, signoffSlotLimit } from '../signoffs.ts';
import type { AuditEvent, SignoffRecord } from '../types.ts';

type Reply = { readonly status: number; readonly body?: unknown };
interface Request {
  readonly path: string;
  readonly body: { readonly key: string; readonly value?: unknown; readonly options?: { readonly keyPolicy?: string } };
}

let answer: (request: Request) => Reply = () => assert.fail('nothing should have been sent');
const forge = globalThis as unknown as { __forge_runtime__: object; __forge_fetch__: (options: object, path: string, init?: { readonly body?: string }) => Promise<Response>; fetch: () => Promise<Response> };
forge.__forge_fetch__ = async (_options, path, init) => {
  const { status, body } = answer({ path, body: JSON.parse(init?.body ?? '{}') });
  return new Response(status === 204 ? null : JSON.stringify(body ?? {}), { status });
};
// No test here can reach a network.
forge.fetch = async () => assert.fail('no request may leave');
forge.__forge_runtime__ ??= {};
const { store } = await import('./store.ts');

function must<T>(value: T | null | undefined): T {
  assert.ok(value !== null && value !== undefined);
  return value;
}

const KEY = { ...TEST_PR, headSha: must(parseCommitSha('a'.repeat(40))) };
const MPLAT = must(parseSpaceKey('MPLAT'));
const signoff = (who: string): SignoffRecord => ({ spaceKey: MPLAT, signer: { accountId: `712020:${who}`, displayName: who }, authorization: 'ROSTER_MEMBER', headSha: KEY.headSha, signedAt: '2026-12-01T10:00:00.000Z', attestation: { keyId: 'k', mac: who } }) as never;

let values = new Map<string, unknown>();
/** What becomes of the next write: stored and answered, stored with the answer lost, or not stored. */
let next: 'ok' | 'lost' | 'down' = 'ok';
beforeEach(() => {
  values = new Map();
  next = 'ok';
  answer = ({ path, body: { key, value, options } }) => {
    if (path.endsWith('/get')) return values.has(key) ? { status: 200, body: { key, value: values.get(key) } } : { status: 404, body: { code: 'KEY_NOT_FOUND', message: 'x' } };
    const fate = next;
    next = 'ok';
    if (fate === 'down') return { status: 503, body: { code: 'UNAVAILABLE', message: 'x' } };
    if (options?.keyPolicy === 'FAIL_IF_EXISTS' && values.has(key)) return { status: 409, body: { code: 'KEY_ALREADY_EXISTS', message: 'x' } };
    values.set(key, value);
    return fate === 'lost' ? { status: 504, body: { code: 'TIMEOUT', message: 'x' } } : { status: 204 };
  };
});

test('sign-off slots: written once; a lost answer is recognised as this very sign-off, and nothing else is', async () => {
  next = 'lost';
  assert.equal(await store.writeSignoffSlot(KEY, MPLAT, 1, signoff('mia')), true);
  assert.equal(await store.writeSignoffSlot(KEY, MPLAT, 1, signoff('mo')), false);
  next = 'down';
  await assert.rejects(store.writeSignoffSlot(KEY, MPLAT, 2, signoff('mo')));
  assert.equal(await store.writeSignoffSlot({ ...KEY, repoUuid: must(parseRepoUuid('33333333-3333-4333-8333-333333333333')) }, MPLAT, 1, signoff('mo')), true, 'another repository has its own');
});

const slots = () => ({
  read: async () => store.readSignoffs(KEY, MPLAT, signoffSlotLimit(2)),
  write: (slot: number, entry: SignoffRecord) => store.writeSignoffSlot(KEY, MPLAT, slot, entry),
});

test('sign-off slots: a signature whose answer was lost is recorded, and so audited, in one slot', async () => {
  next = 'lost';
  assert.equal(await recordSignoff(slots(), signoff('mia'), 2), 'RECORDED');
  assert.equal((await slots().read()).length, 1);
  assert.equal(await recordSignoff(slots(), signoff('mia'), 2), 'ALREADY_SIGNED');
});

test('sign-off slots: one person signing many times at once takes one slot, and leaves the others theirs', async () => {
  for (let round = 0; round < 20; round += 1) {
    values = new Map();
    const outcomes = await Promise.all(Array.from({ length: 12 }, (_, n) => recordSignoff(slots(), { ...signoff('mia'), signedAt: `2026-12-01T10:00:${10 + n}.000Z` } as SignoffRecord, 2)));
    assert.deepEqual(outcomes.filter((outcome) => outcome === 'RECORDED').length, 1);
    assert.equal((await slots().read()).length, 1);
    assert.equal(await recordSignoff(slots(), signoff('mo'), 2), 'RECORDED');
  }
});

test('sign-off slots: different people signing at once each find one', async () => {
  const outcomes = await Promise.all(['mia', 'mo', 'mia', 'mo'].map((who, n) => recordSignoff(slots(), { ...signoff(who), signedAt: `2026-12-01T10:00:0${n}.000Z` } as SignoffRecord, 2)));
  assert.equal(outcomes.filter((outcome) => outcome === 'RECORDED').length, 2, outcomes.join());
});

test('audit: an event whose answer was lost is on record; one that was not written is an error', async () => {
  const event = { id: 'e1', type: 'SIGNOFF_RECORDED', pr: TEST_PR, headSha: KEY.headSha, at: '2026-12-01T10:00:00.000Z' } as unknown as AuditEvent;
  next = 'lost';
  await store.appendAudit(event);
  assert.equal(values.size, 1);
  await assert.rejects(store.appendAudit({ ...event, at: event.at, type: 'CLASSIFIED' } as AuditEvent), 'another event may not take its place');
  next = 'down';
  await assert.rejects(store.appendAudit({ ...event, id: 'e2' } as AuditEvent));
});
