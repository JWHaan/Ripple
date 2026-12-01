import assert from 'node:assert/strict';
import crypto, { createHash } from 'node:crypto';
import { syncBuiltinESMExports } from 'node:module';
import { mock, test, type TestContext } from 'node:test';
import { parseAccountId, parseSpaceKey, parseWorkspaceUuid, type AccountId, type SigningKey, type WorkspaceUuid } from '@ripple/contracts';
import { agentAccess, issueAgentToken, revokeAgentToken, type AgentAccessDeps } from '../agent-access.ts';
import { auditHolds } from '../audit.ts';
import type { AgentTokenStore, BrainStore } from '../ports.ts';
import { BRAIN_STORAGE, type AgentTokenRecord, type BrainAuditEvent, type PairingPhase } from '../types.ts';
import { authenticateToken, CALLS_PER_MINUTE, claimCall, issueToken, listTokens, MAX_ACTIVE_TOKENS, principalOf, revokeToken, tokenStatus, tokenView } from './tokens.ts';

// --- fakes ----------------------------------------------------------------------------

function must<T>(value: T | null | undefined): T {
  if (value === null || value === undefined) throw new Error('invalid test fixture value');
  return value;
}

const WS: WorkspaceUuid = must(parseWorkspaceUuid('11111111-1111-4111-8111-111111111111'));
const OTHER_WS: WorkspaceUuid = must(parseWorkspaceUuid('22222222-2222-4222-8222-222222222222'));
const ADMIN: AccountId = must(parseAccountId('712020:admin'));
const KEY: SigningKey = { id: 'test', secret: 'k'.repeat(64) };
const T0 = Date.parse('2026-11-30T10:00:00.000Z');
const ENDPOINT = 'https://c0ffee00-0000-4000-8000-0000000000b1.webtrigger.atlassian.app/mcp-api/mcp';

/** Every operation yields first, so concurrent callers really interleave. Values are copied, as storage does. */
class MemoryTokens implements AgentTokenStore {
  readonly records = new Map<string, AgentTokenRecord>();
  ids: readonly string[] = [];
  readonly claims = new Set<string>();
  readonly claimTries: string[] = [];
  readonly calls: string[] = [];
  beforePutToken: () => void = () => {};
  beforePutIds: () => void = () => {};
  afterPutIds: () => void = () => {};
  private async turn(call: string): Promise<void> {
    this.calls.push(call);
    for (let n = Math.floor(Math.random() * 4); n >= 0; n -= 1) await new Promise((resolve) => setImmediate(resolve));
  }
  async getToken(id: string): Promise<AgentTokenRecord | null> {
    await this.turn('getToken');
    return structuredClone(this.records.get(id) ?? null);
  }
  async putToken(record: AgentTokenRecord): Promise<void> {
    await this.turn('putToken');
    this.beforePutToken();
    this.records.set(record.id, structuredClone(record));
  }
  async listTokenIds(): Promise<readonly string[]> {
    await this.turn('listTokenIds');
    return [...this.ids];
  }
  async putTokenIds(ids: readonly string[]): Promise<void> {
    await this.turn('putTokenIds');
    this.beforePutIds();
    this.ids = [...ids];
    this.afterPutIds();
  }
  async claimOnce(name: string): Promise<boolean> {
    this.claimTries.push(name);
    await this.turn('claimOnce');
    if (this.claims.has(name)) return false;
    this.claims.add(name);
    return true;
  }
  activeCount(now: number): number {
    return [...this.records.values()].filter((record) => tokenStatus(record, new Date(now)) === 'ACTIVE').length;
  }
}

const REQUEST = { label: 'Claude Code', repositories: ['acme/app'], days: 30 };
const at = (time: number, workspaceUuid: WorkspaceUuid | null = WS) => ({ now: () => new Date(time), workspaceUuid });

async function issued(store: AgentTokenStore, request: unknown = REQUEST, time = T0, workspaceUuid: WorkspaceUuid = WS) {
  const result = await issueToken(store, at(time, workspaceUuid), ADMIN, request);
  assert.ok(result.ok, result.ok ? '' : result.error);
  const [, id, secret] = result.value.token.split(/^rpl_([0-9a-f]{16})_/);
  return { ...result.value, id: must(id), secret: must(secret) };
}

const REFUSED = { ok: false, error: null };
const sha256 = (text: string): string => createHash('sha256').update(text).digest('hex');

/** A small seeded generator, so a failing case can be run again. */
function random(seed: number): (below: number) => number {
  let state = seed;
  return (below) => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return Math.floor((state / 2 ** 32) * below);
  };
}

// --- hashing and authentication ---------------------------------------------------------

test('token: has the documented form, 32 random bytes of secret, and only its hash is stored', async () => {
  const store = new MemoryTokens();
  const first = await issued(store);
  const second = await issued(store);
  assert.match(first.token, /^rpl_[0-9a-f]{16}_[A-Za-z0-9_-]{43}$/);
  assert.equal(Buffer.from(first.secret, 'base64url').length, 32);
  assert.notEqual(first.secret, second.secret);
  assert.notEqual(first.id, second.id);
  const stored = must(store.records.get(first.id));
  assert.equal(stored.secretHash, sha256(first.secret));
  assert.deepEqual(stored, {
    v: 'v1',
    id: first.id,
    secretHash: sha256(first.secret),
    label: 'Claude Code',
    issuedBy: ADMIN,
    repositories: ['acme/app'],
    workspaceUuid: WS,
    issuedAt: '2026-11-30T10:00:00.000Z',
    expiresAt: '2026-12-30T10:00:00.000Z',
    revokedAt: null,
  });
  assert.ok(!JSON.stringify([...store.records.values(), ...store.ids, ...store.claims]).includes(first.secret));
});

test('authentication: the token leads to its record and to nothing the caller could have said', async () => {
  const store = new MemoryTokens();
  const { token, id } = await issued(store, { label: ' Claude Code ', repositories: ['Acme/App', 'acme/Second.repo'], days: 1 });
  const result = await authenticateToken(store, at(T0), token);
  assert.ok(result.ok);
  assert.equal(result.value.tokenId, id);
  const { principal } = result.value;
  assert.equal(principal.kind, 'TOKEN');
  assert.equal(principal.agent, 'Claude Code');
  assert.equal(principal.onBehalfOf, ADMIN);
  const may = (fullName: string, space: string | null = null) => principal.mayAccess({ fullName, serviceSpace: space === null ? null : must(parseSpaceKey(space)) });
  for (const name of ['acme/app', 'ACME/APP', 'Acme/App', 'acme/second.repo']) assert.deepEqual(await may(name), { ok: true, value: true }, name);
  for (const name of ['acme/ap', 'acme/app2', 'acme', 'app', '', 'other/app', 'acme/app/', 'acme/*', '*']) assert.deepEqual(await may(name, 'PLAT'), { ok: true, value: false }, name);
});

test('authentication: one wrong character anywhere in the secret is refused', async () => {
  const store = new MemoryTokens();
  const { token } = await issued(store);
  const start = token.length - 43;
  for (let index = start; index < token.length; index += 1) {
    const changed = `${token.slice(0, index)}${token[index] === 'A' ? 'B' : 'A'}${token.slice(index + 1)}`;
    assert.deepEqual(await authenticateToken(store, at(T0), changed), REFUSED, `character ${index}`);
  }
  // Another spelling of the same 32 bytes: the text is what was hashed, so it is not the token.
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
  const last = alphabet.indexOf(must(token.at(-1)));
  const twin = `${token.slice(0, -1)}${alphabet[last + 1]}`;
  assert.deepEqual(Buffer.from(twin.slice(start), 'base64url'), Buffer.from(token.slice(start), 'base64url'));
  assert.deepEqual(await authenticateToken(store, at(T0), twin), REFUSED);
  assert.ok((await authenticateToken(store, at(T0), token)).ok);
});

test('authentication: the secret is compared in constant time, also when there is no such token', async (t: TestContext) => {
  const store = new MemoryTokens();
  const { token, id } = await issued(store);
  const compare = mock.method(crypto, 'timingSafeEqual');
  // Makes the named import inside tokens.ts see the spy.
  syncBuiltinESMExports();
  t.after(() => {
    mock.restoreAll();
    syncBuiltinESMExports();
  });
  const secret = 'A'.repeat(43);
  const unknown = id === '0'.repeat(16) ? '1'.repeat(16) : '0'.repeat(16);
  for (const [what, bearer, accepted] of [
    ['right', token, true],
    ['wrong from the first character', `rpl_${id}_${secret}`, false],
    ['wrong in the last character', `${token.slice(0, -1)}${token.endsWith('A') ? 'Q' : 'A'}`, false],
    ['unknown id', `rpl_${unknown}_${secret}`, false],
  ] as const) {
    compare.mock.resetCalls();
    assert.equal((await authenticateToken(store, at(T0), bearer)).ok, accepted, what);
    assert.equal(compare.mock.callCount(), 1, what);
    const lengths = must(compare.mock.calls[0]).arguments.map((side) => side.byteLength);
    assert.deepEqual(lengths, [32, 32], what);
  }
});

test('authentication: a revoked, expired or foreign token is compared like any other before it is refused', async (t: TestContext) => {
  const store = new MemoryTokens();
  const { token, id } = await issued(store);
  const compare = mock.method(crypto, 'timingSafeEqual');
  syncBuiltinESMExports();
  t.after(() => {
    mock.restoreAll();
    syncBuiltinESMExports();
  });
  await authenticateToken(store, at(T0 + 90 * 86_400_000), token);
  await authenticateToken(store, at(T0, OTHER_WS), token);
  await revokeToken(store, new Date(T0), id);
  await authenticateToken(store, at(T0), token);
  assert.equal(compare.mock.callCount(), 3);
});

test('authentication: a record whose hash is damaged lets nobody in and does not throw', async () => {
  const store = new MemoryTokens();
  const { token, id, record } = await issued(store);
  for (const secretHash of ['', 'ab', 'not hex', record.secretHash.slice(0, 62), `${record.secretHash}00`]) {
    store.records.set(id, { ...record, secretHash });
    assert.deepEqual(await authenticateToken(store, at(T0), token), REFUSED, JSON.stringify(secretHash));
  }
});

test('expiry: valid up to the last millisecond, refused from the instant it expires', async () => {
  const store = new MemoryTokens();
  for (const days of [1, 90]) {
    const { token, record } = await issued(store, { ...REQUEST, days });
    const expiry = T0 + days * 86_400_000;
    assert.equal(Date.parse(record.expiresAt), expiry);
    assert.ok((await authenticateToken(store, at(expiry - 1), token)).ok, 'one millisecond before');
    assert.equal(tokenStatus(record, new Date(expiry - 1)), 'ACTIVE');
    assert.deepEqual(await authenticateToken(store, at(expiry), token), REFUSED, 'at the instant');
    assert.equal(tokenStatus(record, new Date(expiry)), 'EXPIRED');
    assert.deepEqual(await authenticateToken(store, at(expiry + 1), token), REFUSED, 'after it');
  }
});

test('expiry: an unreadable expiry counts as expired', async () => {
  const store = new MemoryTokens();
  const { token, id, record } = await issued(store);
  for (const expiresAt of ['', 'never', 'Infinity']) {
    store.records.set(id, { ...record, expiresAt } as unknown as AgentTokenRecord);
    assert.deepEqual(await authenticateToken(store, at(T0), token), REFUSED, expiresAt);
  }
});

test('revocation: at once, for good, idempotent, and only for that token', async () => {
  const store = new MemoryTokens();
  const doomed = await issued(store);
  const kept = await issued(store);
  const first = must(await revokeToken(store, new Date(T0 + 5), doomed.id));
  assert.equal(first.changed, true);
  assert.equal(first.record.revokedAt, '2026-11-30T10:00:00.005Z');
  assert.deepEqual(await authenticateToken(store, at(T0 + 5), doomed.token), REFUSED);
  // A clock that runs back does not bring it back.
  assert.deepEqual(await authenticateToken(store, at(T0), doomed.token), REFUSED);
  const writes = store.calls.filter((call) => call === 'putToken').length;
  const again = must(await revokeToken(store, new Date(T0 + 999), doomed.id));
  assert.deepEqual(again, { record: first.record, changed: false });
  assert.equal(store.calls.filter((call) => call === 'putToken').length, writes, 'the second revocation writes nothing');
  assert.ok((await authenticateToken(store, at(T0 + 5), kept.token)).ok);
  // Expired as well as revoked: still reported as revoked.
  assert.equal(tokenStatus(must(store.records.get(doomed.id)), new Date(T0 + 365 * 86_400_000)), 'REVOKED');
});

test('revocation: an id that is not one never reaches storage', async () => {
  const store = new MemoryTokens();
  for (const id of ['', 'x', '0'.repeat(15), '0'.repeat(17), 'A'.repeat(16), `${'0'.repeat(16)}\n`, 'pairing', '../pairing']) assert.equal(await revokeToken(store, new Date(T0), id), null, id);
  assert.deepEqual(store.calls, []);
  assert.equal(await revokeToken(store, new Date(T0), '0'.repeat(16)), null);
});

test('workspace: a token works only while the workspace it was issued for is the paired one', async () => {
  const store = new MemoryTokens();
  const { token } = await issued(store);
  assert.deepEqual(await authenticateToken(store, at(T0, OTHER_WS), token), REFUSED);
  assert.deepEqual(await authenticateToken(store, at(T0, null), token), REFUSED, 'unpaired');
  assert.ok((await authenticateToken(store, at(T0, WS), token)).ok);
  // A record that names no workspace must not match an absent pairing.
  const record = must([...store.records.values()][0]);
  store.records.set(record.id, { ...record, workspaceUuid: null } as unknown as AgentTokenRecord);
  assert.deepEqual(await authenticateToken(store, at(T0, null), token), REFUSED);
});

test('malformed tokens: 600 of them are refused, and none reaches storage', async () => {
  const store = new MemoryTokens();
  const { token, id, secret } = await issued(store);
  const cases: string[] = [
    '', ' ', 'rpl_', 'rpl__', `rpl_${id}`, `rpl_${id}_`, `${id}_${secret}`, secret, id, `rpl_${secret}_${id}`, `RPL_${id}_${secret}`, `rpl-${id}-${secret}`,
    `rpl_${id.slice(1)}_${secret}`, `rpl_0${id}_${secret}`, `rpl_${id}_${secret.slice(1)}`, `rpl_${id}_${secret}A`, `rpl_${id}__${secret}`, `rpl_${id}_${secret}=`,
    `rpl_g${id.slice(1)}_${secret}`, `rpl_${id}_+${secret.slice(1)}`, `rpl_${id}_/${secret.slice(1)}`, ` ${token}`, `${token} `, `${token}\n`, `\n${token}`, `${token}\r\n`, `${token}\0`,
    `Bearer ${token}`, `${token},${token}`, `${token}${token}`, `"${token}"`, token.toUpperCase(), encodeURIComponent(` ${token}`), `${token}#`, 'null', 'undefined', '__proto__', 'constructor', 'rpl_'.repeat(5000),
  ];
  const next = random(20261130);
  const bytes = 'abcdefABCDEF0123456789_-+/= .\n\0é\u200b\ud83d٠';
  while (cases.length < 600) {
    const text = [...token];
    const index = next(text.length);
    const letter = must(bytes[next(bytes.length)]);
    const kind = next(4);
    if (kind === 0) text.splice(index, 1);
    else if (kind === 1) text.splice(index, 0, letter);
    else if (kind === 2) text.splice(index, 1, must('\n\0 +/=.é\u200b٠'[next(10)]));
    else text.splice(0, text.length, ...Array.from({ length: next(120) }, () => must(bytes[next(bytes.length)])));
    cases.push(text.join(''));
  }
  store.calls.length = 0;
  const wellFormed = cases.filter((bearer) => /^rpl_[0-9a-f]{16}_[A-Za-z0-9_-]{43}$/.test(bearer));
  assert.deepEqual(wellFormed, [], 'the cases really are malformed');
  for (const bearer of cases) assert.deepEqual(await authenticateToken(store, at(T0), bearer), REFUSED, JSON.stringify(bearer.slice(0, 80)));
  assert.deepEqual(store.calls, []);
  assert.ok((await authenticateToken(store, at(T0), token)).ok, 'the original still works');
});

test('refusals: unknown, wrong, revoked, expired and foreign are one and the same', async () => {
  const store = new MemoryTokens();
  const good = await issued(store);
  const revoked = await issued(store);
  await revokeToken(store, new Date(T0), revoked.id);
  const results = [
    await authenticateToken(store, at(T0), 'nonsense'),
    await authenticateToken(store, at(T0), `rpl_${'0'.repeat(16)}_${'A'.repeat(43)}`),
    await authenticateToken(store, at(T0), `rpl_${good.id}_${'A'.repeat(43)}`),
    await authenticateToken(store, at(T0), `rpl_${good.id}_${revoked.secret}`),
    await authenticateToken(store, at(T0), revoked.token),
    await authenticateToken(store, at(T0 + 400 * 86_400_000), good.token),
    await authenticateToken(store, at(T0, OTHER_WS), good.token),
    await authenticateToken(store, at(T0, null), good.token),
  ];
  for (const result of results) assert.equal(JSON.stringify(result), JSON.stringify(REFUSED));
});

// --- issuing ------------------------------------------------------------------------------

async function refusal(request: unknown, workspaceUuid: WorkspaceUuid | null = WS): Promise<string> {
  const store = new MemoryTokens();
  const result = await issueToken(store, at(T0, workspaceUuid), ADMIN, request);
  assert.ok(!result.ok, `accepted: ${JSON.stringify(request)}`);
  assert.deepEqual([...store.records], []);
  assert.deepEqual(store.ids, []);
  assert.deepEqual([...store.claims], []);
  return result.error;
}

test('label: 1 to 60 printable characters after trimming', async () => {
  for (const label of ['a', 'x'.repeat(60), `  ${'x'.repeat(60)}\t`, 'Claude Code (CI) #2', 'Équipe 東京', '\u{1F916}'.repeat(60), '<b>"quoted"</b>']) {
    const { record } = await issued(new MemoryTokens(), { ...REQUEST, label });
    assert.equal(record.label, label.trim());
  }
  const invisible = ['\0', '\n', '\r', '\t', '\x1b', '\x7f', '\x85', '\xad', '\u061c', '\u200b', '\u200d', '\u200e', '\u2028', '\u2029', '\u202e', '\u2060', '\u2066', '\u2069', '\u3164', '️', '\ufeff', '\ud800', '\ue000', '\u{e0041}'];
  for (const label of ['', ' ', '\t\n', 'x'.repeat(61), '\u{1F916}'.repeat(61), ...invisible.map((hidden) => `a${hidden}b`)]) assert.match(await refusal({ ...REQUEST, label }), /label/, JSON.stringify(label));
  for (const label of [undefined, null, 5, ['a'], {}]) await refusal({ ...REQUEST, label });
  const blank = [0x2800, 0x1d159, 0x13441, 0x13442, 0xfffc].map((code) => String.fromCodePoint(code));
  for (const label of [...blank, `a${String.fromCodePoint(0x301).repeat(3)}`]) assert.match(await refusal({ ...REQUEST, label }), /printable/);
});

test('label: one that could pass for Ripple, Atlassian, Rovo or an approval is refused, however it is dressed up', async () => {
  for (const label of ['Ripple', 'RIPPLE bot', 'r i p p l e', 'Atlassian Rovo', 'ROVO', 'r-o-v-o', 'Ro\u0301vo', '\uff32\uff4f\uff56\uff4f', 'APPROVED by security', 'Pre-approved']) {
    assert.match(await refusal({ ...REQUEST, label }), /may not contain the words/, label);
  }
  for (const label of ['Claude Code', 'Cursor', 'Devin', 'Approval bot', 'Robo']) await issued(new MemoryTokens(), { ...REQUEST, label });
});

test('repositories: 1 to 20, each workspace/repo under the contract rules, distinct, stored in lower case', async () => {
  const { record } = await issued(new MemoryTokens(), { ...REQUEST, repositories: ['Acme/App', 'acme/app-2', 'a/b', 'a.b/_c', `${'w'.repeat(100)}/${'r'.repeat(100)}`, 'a/...', '..a/b'] });
  assert.deepEqual(record.repositories, ['acme/app', 'acme/app-2', 'a/b', 'a.b/_c', `${'w'.repeat(100)}/${'r'.repeat(100)}`, 'a/...', '..a/b']);
  const twenty = Array.from({ length: 20 }, (_, n) => `acme/r${n}`);
  assert.equal((await issued(new MemoryTokens(), { ...REQUEST, repositories: twenty })).record.repositories.length, 20);
  for (const repositories of [[], [...twenty, 'acme/r20'], Array.from({ length: 500 }, (_, n) => `acme/r${n}`)]) assert.match(await refusal({ ...REQUEST, repositories }), /repositories/);
  for (const bad of [
    '', '/', 'acme', 'acme/', '/app', 'acme/app/', '/acme/app', 'acme/app/src', 'acme//app', './app', '../app', 'acme/.', 'acme/..', 'acme/*', '*/*', 'acme/a b', ' acme/app', 'acme/app ', 'acme/app\n',
    'acme/app#1', 'acme/app@x', 'acme\\app', 'https://bitbucket.org/acme/app', 'acme/%61pp', `acme/${'r'.repeat(101)}`, `${'w'.repeat(101)}/app`, 'acmé/app', 'acme/Kit', 'acme/İ',
    'acme/app\u200b', 'acme/app\0', '{11111111-1111-4111-8111-111111111111}/app',
  ]) {
    assert.match(await refusal({ ...REQUEST, repositories: [bad] }), /workspace\/repository/, JSON.stringify(bad));
    assert.match(await refusal({ ...REQUEST, repositories: ['acme/fine', bad] }), /workspace\/repository/, JSON.stringify(bad));
  }
  for (const twice of [['acme/app', 'acme/app'], ['acme/app', 'Acme/APP']]) assert.match(await refusal({ ...REQUEST, repositories: twice }), /once/);
  for (const repositories of [undefined, null, 'acme/app', [5], [null], [['acme/app']], {}]) await refusal({ ...REQUEST, repositories });
});

test('days: a whole number from 1 to 90', async () => {
  for (const days of [1, 2, 89, 90]) assert.equal(Date.parse((await issued(new MemoryTokens(), { ...REQUEST, days })).record.expiresAt), T0 + days * 86_400_000);
  for (const days of [0, -1, 91, 1.5, 89.999, 1e9, Number.NaN, Infinity, -Infinity, '30', null, undefined, [30], true]) assert.match(await refusal({ ...REQUEST, days }), /days/, String(days));
});

test('issuing: nothing but the three fields is accepted, and who it is for is not one of them', async () => {
  for (const extra of [{ issuedBy: '712020:ceo' }, { workspaceUuid: OTHER_WS }, { expiresAt: '2099-01-01T00:00:00.000Z' }, { id: '0'.repeat(16) }, { secretHash: 'x' }]) await refusal({ ...REQUEST, ...extra });
  for (const request of [undefined, null, 5, 'x', [], {}, [REQUEST]]) await refusal(request);
});

test('issuing: refused without an active pairing', async () => {
  assert.match(await refusal(REQUEST, null), /Pair Ripple/);
});

test('cap: 20 active tokens; revoked and expired ones do not count', async () => {
  const store = new MemoryTokens();
  const tokens = [];
  for (let n = 0; n < MAX_ACTIVE_TOKENS; n += 1) tokens.push(await issued(store, { ...REQUEST, days: n < 5 ? 1 : 30 }));
  assert.equal(MAX_ACTIVE_TOKENS, 20);
  const full = await issueToken(store, at(T0), ADMIN, REQUEST);
  assert.ok(!full.ok);
  assert.match(full.error, /20 active tokens/);
  assert.equal(store.records.size, 20);
  assert.equal(store.ids.length, 20);

  await revokeToken(store, new Date(T0), must(tokens[10]).id);
  await issued(store);
  assert.ok(!(await issueToken(store, at(T0), ADMIN, REQUEST)).ok, 'full again');

  // The five one-day tokens expire together: exactly five places are free.
  const tomorrow = T0 + 86_400_000;
  assert.ok(!(await issueToken(store, at(tomorrow - 1), ADMIN, REQUEST)).ok, 'one millisecond before they expire');
  for (let n = 0; n < 5; n += 1) await issued(store, REQUEST, tomorrow);
  assert.ok(!(await issueToken(store, at(tomorrow), ADMIN, REQUEST)).ok);
  assert.equal(store.activeCount(tomorrow), 20);
});

test('cap: a token of a workspace that is not paired now still counts, because pairing again revives it', async () => {
  const store = new MemoryTokens();
  for (let n = 0; n < 20; n += 1) await issued(store, REQUEST, T0, OTHER_WS);
  assert.ok(!(await issueToken(store, at(T0, WS), ADMIN, REQUEST)).ok);
});

test('cap: concurrent issuers never exceed it, and no token is ever left unlisted', async () => {
  for (let round = 0; round < 20; round += 1) {
    const store = new MemoryTokens();
    for (let n = 0; n < 17; n += 1) await issued(store);
    let time = T0;
    for (let wave = 0; wave < 6; wave += 1, time += 60_000) await Promise.all(Array.from({ length: 12 }, () => issueToken(store, at(time), ADMIN, REQUEST)));
    assert.equal(store.activeCount(time), 20, `round ${round}`);
    for (const id of store.records.keys()) assert.ok(store.ids.includes(id), `token ${id} is listed`);
  }
});

test('issuing: if the list is overwritten meanwhile, no token comes into being', async () => {
  const store = new MemoryTokens();
  store.afterPutIds = () => {
    store.ids = ['0'.repeat(16)];
  };
  const result = await issueToken(store, at(T0), ADMIN, REQUEST);
  assert.ok(!result.ok);
  assert.match(result.error, /Try again/);
  assert.equal(store.records.size, 0);
});

test('issuing: a crash between listing and storing leaves an entry without a token, and the next minute works', async () => {
  const store = new MemoryTokens();
  store.beforePutToken = () => {
    throw new Error('storage down');
  };
  await assert.rejects(issueToken(store, at(T0), ADMIN, REQUEST), /storage down/);
  store.beforePutToken = () => {};
  assert.equal(store.ids.length, 1);
  assert.deepEqual(await listTokens(store, new Date(T0)), []);
  await issued(store, REQUEST, T0 + 60_000);
  assert.equal((await listTokens(store, new Date(T0))).length, 1);
});

test('issuing: a crash before anything is listed holds the turn for two minutes at most', async () => {
  const store = new MemoryTokens();
  store.beforePutIds = () => {
    throw new Error('storage down');
  };
  await assert.rejects(issueToken(store, at(T0), ADMIN, REQUEST), /storage down/);
  store.beforePutIds = () => {};
  const tooSoon = await issueToken(store, at(T0 + 119_999), ADMIN, REQUEST);
  assert.ok(!tooSoon.ok);
  assert.match(tooSoon.error, /Try again in two minutes/);
  await issued(store, REQUEST, T0 + 120_000);
  assert.equal(store.records.size, 1);
});

test('issuing: two on either side of a minute do not both follow on from the same list', async () => {
  const store = new MemoryTokens();
  const outcomes = await Promise.all([issueToken(store, at(T0 + 59_999), ADMIN, REQUEST), issueToken(store, at(T0 + 60_001), ADMIN, REQUEST)]);
  assert.ok(outcomes.filter((outcome) => outcome.ok).length <= 1);
  assert.ok([...store.records.values()].every((record) => record.revokedAt !== null || store.ids.includes(record.id)));
});

test('issuing: a token that has dropped out of the list while it was made is revoked again, and not handed out', async () => {
  const store = new MemoryTokens();
  // Another issuer, asleep for minutes between its claim and its write, puts its own list over this one.
  store.beforePutToken = () => {
    store.ids = ['0123456789abcdef'];
    store.beforePutToken = () => {};
  };
  const outcome = await issueToken(store, at(T0), ADMIN, REQUEST);
  assert.ok(!outcome.ok);
  assert.deepEqual([...store.records.values()].map((record) => record.revokedAt !== null), [true]);
});

test('list: newest first, bounded, and an active token is never dropped from it', async () => {
  const store = new MemoryTokens();
  const keeper = await issued(store, { ...REQUEST, label: 'keeper', days: 90 });
  let last = keeper;
  for (let n = 0; n < 120; n += 1) {
    last = await issued(store, { ...REQUEST, label: `agent ${n}` }, T0 + n);
    await revokeToken(store, new Date(T0 + n), last.id);
  }
  const listed = await listTokens(store, new Date(T0 + 200));
  assert.ok(listed.length <= 51, `listed ${listed.length}`);
  assert.equal(must(listed[0]).label, 'agent 119');
  assert.equal(must(listed.at(-1)).id, keeper.id);
  assert.ok((await authenticateToken(store, at(T0 + 200), keeper.token)).ok);
});

test('view: exactly the documented fields, with the status at that moment', async () => {
  const store = new MemoryTokens();
  const { record } = await issued(store, { ...REQUEST, days: 1 });
  const expected = { id: record.id, label: 'Claude Code', issuedBy: ADMIN, repositories: ['acme/app'], issuedAt: '2026-11-30T10:00:00.000Z', expiresAt: '2026-12-01T10:00:00.000Z' };
  assert.deepEqual(tokenView(record, new Date(T0)), { ...expected, status: 'ACTIVE' });
  assert.deepEqual(tokenView(record, new Date(T0 + 86_400_000)), { ...expected, status: 'EXPIRED' });
  assert.deepEqual(tokenView({ ...record, revokedAt: record.issuedAt }, new Date(T0)), { ...expected, status: 'REVOKED' });
  assert.deepEqual(Object.keys(principalOf(record)).sort(), ['agent', 'credential', 'kind', 'maySeeSpace', 'mayAccess', 'onBehalfOf', 'repositories'].sort());
  assert.deepEqual([principalOf(record).credential, principalOf(record).repositories], [`token ${record.id}`, ['acme/app']]);
});

// --- rate limit -----------------------------------------------------------------------------

test('rate limit: the 31st call in a minute is refused, and the next minute starts afresh', async () => {
  const store = new MemoryTokens();
  const minute = Math.floor(T0 / 60_000) * 60_000;
  for (let n = 0; n < 30; n += 1) assert.equal(await claimCall(store, 'abc', new Date(minute + n * 1000)), true, `call ${n + 1}`);
  assert.equal(CALLS_PER_MINUTE, 30);
  assert.equal(await claimCall(store, 'abc', new Date(minute + 59_999)), false, 'the last millisecond of the minute');
  assert.equal(await claimCall(store, 'def', new Date(minute + 59_999)), true, 'another token has its own');
  assert.equal(await claimCall(store, 'abc', new Date(minute + 60_000)), true, 'the first millisecond of the next');
  for (let n = 1; n < 30; n += 1) assert.equal(await claimCall(store, 'abc', new Date(minute + 60_000)), true);
  assert.equal(await claimCall(store, 'abc', new Date(minute + 60_000)), false);
  // The minute that is over does not come back, either.
  assert.equal(await claimCall(store, 'abc', new Date(minute)), false);
});

test('rate limit: concurrent calls never exceed 30 and, while there is room, none is turned away', async () => {
  for (const callers of [30, 31, 100, 300]) {
    const store = new MemoryTokens();
    const results = await Promise.all(Array.from({ length: callers }, () => claimCall(store, 'abc', new Date(T0))));
    assert.equal(results.filter(Boolean).length, 30, `${callers} callers`);
    assert.equal(store.claims.size, 30);
  }
});

test('rate limit: slots are the documented storage names, probed at most once each from a random start', async () => {
  const minute = Math.floor(T0 / 60_000);
  const starts = new Set<string>();
  for (let n = 0; n < 200; n += 1) {
    const store = new MemoryTokens();
    await claimCall(store, 'abc', new Date(T0));
    assert.equal(store.claimTries.length, 1, 'an idle token needs one try');
    starts.add(must(store.claimTries[0]));
  }
  assert.ok(starts.size > 15, `only ${starts.size} different starts`);
  const store = new MemoryTokens();
  const names = Array.from({ length: 30 }, (_, slot) => BRAIN_STORAGE.agentCall('abc', minute, slot));
  for (const name of names) store.claims.add(name);
  assert.equal(await claimCall(store, 'abc', new Date(T0)), false);
  assert.deepEqual([...store.claimTries].sort(), [...names].sort());
  const order = store.claimTries.map((name) => names.indexOf(name));
  for (let n = 1; n < order.length; n += 1) assert.equal(order[n], (must(order[n - 1]) + 1) % 30, 'circular');
  // The last free slot is found wherever the probing starts.
  store.claims.delete(must(names[17]));
  assert.equal(await claimCall(store, 'abc', new Date(T0)), true);
});

test('rate limit: storage that cannot answer is an error, never a free call', async () => {
  const broken = { claimOnce: async (): Promise<boolean> => Promise.reject(new Error('storage down')) };
  await assert.rejects(claimCall(broken, 'abc', new Date(T0)), /storage down/);
});

// --- the admin page ---------------------------------------------------------------------------

const ALLOW = async () => true;
const DENY = async () => false;
const CANNOT_SAY = async (): Promise<boolean> => Promise.reject(new Error('mypermissions: HTTP 500'));

interface AdminHarness {
  readonly deps: AgentAccessDeps;
  readonly tokens: MemoryTokens;
  readonly events: BrainAuditEvent[];
  readonly lines: string[];
  readonly clock: { now: number };
  endpointCalls: number;
  auditFails: boolean;
  endpointFails: boolean;
}

/** Captures everything written to the console until the test ends. */
function adminHarness(t: TestContext, pairing: PairingPhase = 'ACTIVE'): AdminHarness {
  const tokens = new MemoryTokens();
  const events: BrainAuditEvent[] = [];
  const lines: string[] = [];
  const clock = { now: T0 };
  for (const method of ['log', 'error', 'warn', 'info', 'debug'] as const) t.mock.method(console, method, (...parts: unknown[]) => void lines.push(parts.map(String).join(' ')));
  const store: Pick<BrainStore, 'appendAudit'> = {
    appendAudit: async (event) => {
      if (harness.auditFails) throw new Error('audit storage down');
      events.push(event);
    },
  };
  const harness: AdminHarness = {
    tokens,
    events,
    lines,
    clock,
    endpointCalls: 0,
    auditFails: false,
    endpointFails: false,
    deps: {
      tokens,
      brain: {
        // Only the audit log is reachable; touching anything else would throw.
        store: store as BrainStore,
        signingKey: pairing === 'UNPAIRED' ? null : KEY,
        pairing,
        workspaceUuid: pairing === 'UNPAIRED' ? null : WS,
        now: () => new Date(clock.now),
      },
      endpoint: async () => {
        harness.endpointCalls += 1;
        if (harness.endpointFails) throw new Error('web trigger lookup failed');
        return ENDPOINT;
      },
    },
  };
  return harness;
}

test('admin: a viewer without ADMINISTER is refused on all three methods, and nothing is read or written', async (t) => {
  const h = adminHarness(t);
  const { id } = await issued(h.tokens);
  h.tokens.calls.length = 0;
  for (const [check, status] of [[DENY, 'FORBIDDEN'], [CANNOT_SAY, 'UNAVAILABLE']] as const) {
    const view = await agentAccess(h.deps, check);
    assert.equal(view.status, status);
    assert.deepEqual(Object.keys(view).sort(), ['message', 'status']);
    const issue = await issueAgentToken(h.deps, check, ADMIN, REQUEST);
    assert.equal(issue.ok, false);
    assert.equal(issue.token, null);
    assert.equal(issue.view.status, status);
    const revoke = await revokeAgentToken(h.deps, check, ADMIN, { id });
    assert.equal(revoke.ok, false);
    assert.equal(revoke.view.status, status);
  }
  assert.deepEqual(h.tokens.calls, []);
  assert.equal(h.endpointCalls, 0);
  assert.deepEqual(h.events, []);
  assert.equal(h.tokens.records.get(id)?.revokedAt, null);
});

test('admin: the check is made on every call, not remembered', async (t) => {
  const h = adminHarness(t);
  let asked = 0;
  const once = async () => (asked += 1) === 1;
  assert.equal((await agentAccess(h.deps, once)).status, 'READY');
  assert.equal((await agentAccess(h.deps, once)).status, 'FORBIDDEN');
  assert.equal((await issueAgentToken(h.deps, once, ADMIN, REQUEST)).ok, false);
  assert.equal((await revokeAgentToken(h.deps, once, ADMIN, { id: '0'.repeat(16) })).view.status, 'FORBIDDEN');
  assert.equal(asked, 4);
});

test('admin: issue, list and revoke, with one sealed audit event each', async (t) => {
  const h = adminHarness(t);
  assert.deepEqual(await agentAccess(h.deps, ALLOW), { status: 'READY', endpoint: ENDPOINT, tokens: [] });
  const issue = await issueAgentToken(h.deps, ALLOW, ADMIN, { label: 'CI', repositories: ['Acme/App', 'acme/two'], days: 7 });
  assert.equal(issue.ok, true);
  const token = must(issue.token);
  assert.ok((await authenticateToken(h.tokens, at(T0), token)).ok);
  const id = token.slice(4, 20);
  const listed = { id, label: 'CI', issuedBy: ADMIN, repositories: ['acme/app', 'acme/two'], issuedAt: '2026-11-30T10:00:00.000Z', expiresAt: '2026-12-07T10:00:00.000Z', status: 'ACTIVE' };
  assert.deepEqual(issue.view, { status: 'READY', endpoint: ENDPOINT, tokens: [listed] });

  h.clock.now += 1000;
  const revoke = await revokeAgentToken(h.deps, ALLOW, ADMIN, { id });
  assert.equal(revoke.ok, true);
  assert.deepEqual(revoke.view, { status: 'READY', endpoint: ENDPOINT, tokens: [{ ...listed, status: 'REVOKED' }] });
  assert.deepEqual(await authenticateToken(h.tokens, at(T0), token), REFUSED);
  const again = await revokeAgentToken(h.deps, ALLOW, ADMIN, { id });
  assert.equal(again.ok, true, 'revoking again is not an error');

  const detail = { id, label: 'CI', issuedBy: ADMIN, repositories: 'acme/app,acme/two' };
  assert.deepEqual(h.events.map(({ kind, detail: facts, at: when }) => ({ kind, facts, when })), [
    { kind: 'AGENT_TOKEN_ISSUED', facts: detail, when: '2026-11-30T10:00:00.000Z' },
    { kind: 'AGENT_TOKEN_REVOKED', facts: { ...detail, revokedBy: ADMIN }, when: '2026-11-30T10:00:01.000Z' },
  ]);
  for (const event of h.events) assert.ok(auditHolds(event, KEY));
});

test('admin: the secret and its hash are never in a view, the audit or the log', async (t) => {
  const h = adminHarness(t);
  const issue = await issueAgentToken(h.deps, ALLOW, ADMIN, REQUEST);
  const token = must(issue.token);
  const secret = token.slice(21);
  const id = token.slice(4, 20);
  const refused = await issueAgentToken(h.deps, ALLOW, ADMIN, { ...REQUEST, days: 0 });
  const revoked = await revokeAgentToken(h.deps, ALLOW, ADMIN, { id: token });
  await authenticateToken(h.tokens, at(T0), token);
  await authenticateToken(h.tokens, at(T0), `${token}x`);
  h.auditFails = true;
  await issueAgentToken(h.deps, ALLOW, ADMIN, REQUEST);
  await revokeAgentToken(h.deps, ALLOW, ADMIN, { id });
  const { token: _shownOnce, ...rest } = issue;
  const visible = JSON.stringify([rest, refused, revoked, await agentAccess(h.deps, ALLOW), h.events, h.lines]);
  assert.ok(h.lines.length > 0, 'the log was captured');
  for (const hidden of [secret, sha256(secret), 'secretHash', 'rpl_']) assert.ok(!visible.includes(hidden), hidden);
  for (const record of h.tokens.records.values()) assert.ok(!visible.includes(record.secretHash));
  assert.ok(visible.includes(id), 'the id is public');
});

test('admin: the token acts for the viewer, whatever the payload says; without a viewer there is none', async (t) => {
  const h = adminHarness(t);
  const forged = await issueAgentToken(h.deps, ALLOW, ADMIN, { ...REQUEST, issuedBy: '712020:ceo' });
  assert.equal(forged.ok, false);
  const anonymous = await issueAgentToken(h.deps, ALLOW, null, REQUEST);
  assert.equal(anonymous.ok, false);
  assert.equal(anonymous.token, null);
  assert.equal(h.tokens.records.size, 0);
  await issueAgentToken(h.deps, ALLOW, ADMIN, REQUEST);
  assert.deepEqual([...h.tokens.records.values()].map((record) => record.issuedBy), [ADMIN]);
});

test('admin: no token without an ACTIVE pairing; a pending one is not enough', async (t) => {
  for (const pairing of ['UNPAIRED', 'PENDING'] as const) {
    const h = adminHarness(t, pairing);
    const issue = await issueAgentToken(h.deps, ALLOW, ADMIN, REQUEST);
    assert.equal(issue.ok, false, pairing);
    assert.equal(issue.token, null);
    assert.match(issue.message, /Pair Ripple/);
    assert.equal(issue.view.status, 'READY');
    assert.equal(h.tokens.records.size, 0);
    t.mock.restoreAll();
  }
});

test('admin: tokens can be revoked while unpaired', async (t) => {
  const h = adminHarness(t, 'UNPAIRED');
  const { id } = await issued(h.tokens);
  assert.equal((await revokeAgentToken(h.deps, ALLOW, ADMIN, { id })).ok, true);
  assert.notEqual(must(h.tokens.records.get(id)).revokedAt, null);
});

test('admin: a token that could not be audited is dead before anybody sees it', async (t) => {
  const h = adminHarness(t);
  h.auditFails = true;
  const issue = await issueAgentToken(h.deps, ALLOW, ADMIN, REQUEST);
  assert.equal(issue.ok, false);
  assert.equal(issue.token, null);
  assert.equal(h.tokens.activeCount(T0), 0);
});

test('admin: a revocation that cannot be audited still holds, and says so', async (t) => {
  const h = adminHarness(t);
  const { id, token } = await issued(h.tokens);
  h.auditFails = true;
  const revoke = await revokeAgentToken(h.deps, ALLOW, ADMIN, { id });
  assert.equal(revoke.ok, true);
  assert.match(revoke.message, /could not record/);
  assert.deepEqual(await authenticateToken(h.tokens, at(T0), token), REFUSED);
});

test('admin: failing to list afterwards does not lose a token that is shown only once', async (t) => {
  const h = adminHarness(t);
  h.endpointFails = true;
  const issue = await issueAgentToken(h.deps, ALLOW, ADMIN, REQUEST);
  assert.equal(issue.ok, true);
  assert.equal(issue.view.status, 'UNAVAILABLE');
  assert.ok((await authenticateToken(h.tokens, at(T0), must(issue.token))).ok);
});

test('admin: revoking something that is not a token says so and changes nothing', async (t) => {
  const h = adminHarness(t);
  const { id } = await issued(h.tokens);
  const before = JSON.stringify([...h.tokens.records]);
  for (const payload of [undefined, null, {}, { id: 5 }, { id: '' }, { id: 'pairing' }, { id: id.toUpperCase() === id ? `${id}0` : id.toUpperCase() }, { id: '0'.repeat(16) }, id, [id]]) {
    const revoke = await revokeAgentToken(h.deps, ALLOW, ADMIN, payload);
    assert.equal(revoke.ok, false, JSON.stringify(payload));
    assert.match(revoke.message, /no such token/);
  }
  assert.equal(JSON.stringify([...h.tokens.records]), before);
  assert.deepEqual(h.events, []);
});
