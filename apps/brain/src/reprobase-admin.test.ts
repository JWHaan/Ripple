import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { parseAccountId, type AccountId } from '@ripple/contracts';
import { authenticateCapsuleToken, CAPSULE_TOKENS, issueCapsuleToken, listCapsuleTokens, revokeCapsuleToken, type CapsuleTokenRecord, type CapsuleTokenStore } from './capsule-tokens.ts';
import { authenticateToken } from './mcp/tokens.ts';
import { issueCliToken, reprobaseAdmin, revokeCliToken, saveMode, type ReprobaseAdminDeps } from './reprobase-admin.ts';
import { DEFAULT_REPROBASE_CONFIG, parseExportUrl, parseModeChange, type ReprobaseConfig, type ReprobaseConfigStore } from './reprobase-config.ts';
import { MemoryBrainStore, TEST_KEY, TEST_WS } from './testing/fakes.ts';
import type { ReprobaseAdminView } from './ui-contract.ts';

function must<T>(value: T | null): T {
  assert.ok(value !== null);
  return value;
}

const ADMIN: AccountId = must(parseAccountId('712020:admin'));
const T0 = Date.parse('2026-12-08T10:00:00.000Z');
const ENDPOINT = 'https://c0ffee00-0000-4000-8000-0000000000c1.webtrigger.atlassian.app/reprobase-api/v1';
const SECRET = 's'.repeat(40);

class MemoryCapsuleTokens implements CapsuleTokenStore {
  readonly records = new Map<string, CapsuleTokenRecord>();
  ids: readonly string[] = [];
  readonly claims = new Set<string>();
  async getToken(id: string): Promise<CapsuleTokenRecord | null> {
    return structuredClone(this.records.get(id) ?? null);
  }
  async putToken(record: CapsuleTokenRecord): Promise<void> {
    this.records.set(record.id, structuredClone(record));
  }
  async listTokenIds(): Promise<readonly string[]> {
    return [...this.ids];
  }
  async putTokenIds(ids: readonly string[]): Promise<void> {
    this.ids = [...ids];
  }
  async claimOnce(name: string): Promise<boolean> {
    if (this.claims.has(name)) return false;
    this.claims.add(name);
    return true;
  }
}

class MemoryConfig implements ReprobaseConfigStore {
  config: ReprobaseConfig = DEFAULT_REPROBASE_CONFIG;
  secret: string | null = null;
  async getConfig(): Promise<ReprobaseConfig> {
    return this.config;
  }
  async putConfig(config: ReprobaseConfig): Promise<void> {
    this.config = config;
  }
  async hasSecret(): Promise<boolean> {
    return this.secret !== null;
  }
  async putSecret(secret: string): Promise<void> {
    this.secret = secret;
  }
}

interface Harness {
  readonly deps: ReprobaseAdminDeps;
  readonly config: MemoryConfig;
  readonly tokens: MemoryCapsuleTokens;
  readonly store: MemoryBrainStore;
  clock: number;
}

function harness(): Harness {
  const config = new MemoryConfig();
  const tokens = new MemoryCapsuleTokens();
  const store = new MemoryBrainStore();
  const h: Harness = {
    config,
    tokens,
    store,
    clock: T0,
    deps: { config, tokens, brain: { store, signingKey: TEST_KEY, now: () => new Date(h.clock) }, endpoint: async () => ENDPOINT },
  };
  return h;
}

const yes = async (): Promise<boolean> => true;
const no = async (): Promise<boolean> => false;
const broken = async (): Promise<boolean> => {
  throw new Error('jira down');
};

function ready(view: ReprobaseAdminView): Extract<ReprobaseAdminView, { readonly status: 'READY' }> {
  assert.equal(view.status, 'READY');
  return view;
}

// --- config parsing ----------------------------------------------------------------------

test('export URLs: https only, no credentials, query or fragment; trailing slashes dropped', () => {
  assert.deepEqual(parseExportUrl('  '), { ok: true, value: '' });
  assert.deepEqual(parseExportUrl('https://state.example.com/api/'), { ok: true, value: 'https://state.example.com/api' });
  assert.deepEqual(parseExportUrl('https://state.example.com'), { ok: true, value: 'https://state.example.com' });
  for (const bad of ['http://state.example.com', 'https://user:pw@state.example.com', 'https://state.example.com/?token=x', 'https://state.example.com/#x', 'not a url', `https://e.com/${'a'.repeat(300)}`]) {
    assert.equal(parseExportUrl(bad).ok, false, bad);
  }
});

test('Live mode needs a URL and a secret, new or stored; a secret must be long and without spaces', () => {
  assert.ok(parseModeChange({ mode: 'DEMO_LAB', exportUrl: '', secret: null }, false).ok);
  assert.equal(parseModeChange({ mode: 'LIVE', exportUrl: '', secret: SECRET }, false).ok, false);
  assert.equal(parseModeChange({ mode: 'LIVE', exportUrl: 'https://e.com', secret: null }, false).ok, false);
  assert.deepEqual(parseModeChange({ mode: 'LIVE', exportUrl: 'https://e.com', secret: null }, true), { ok: true, value: { config: { mode: 'LIVE', exportUrl: 'https://e.com' }, secret: null } });
  assert.deepEqual(parseModeChange({ mode: 'LIVE', exportUrl: 'https://e.com', secret: '' }, true), { ok: true, value: { config: { mode: 'LIVE', exportUrl: 'https://e.com' }, secret: null } });
  assert.equal(parseModeChange({ mode: 'LIVE', exportUrl: 'https://e.com', secret: 'short' }, false).ok, false);
  assert.equal(parseModeChange({ mode: 'LIVE', exportUrl: 'https://e.com', secret: `${'a'.repeat(20)} ${'b'.repeat(20)}` }, false).ok, false);
  assert.equal(parseModeChange({ mode: 'LIVE', exportUrl: 'https://e.com', secret: 'x'.repeat(257) }, false).ok, false);
  assert.equal(parseModeChange({ mode: 'ON', exportUrl: '', secret: null }, false).ok, false);
  assert.equal(parseModeChange({ mode: 'DEMO_LAB', exportUrl: '', secret: null, extra: 1 }, false).ok, false);
});

// --- CLI tokens ----------------------------------------------------------------------------

test('a CLI token is rpb_, stored only as a hash, and opens the capsule API until revoked or expired', async () => {
  const tokens = new MemoryCapsuleTokens();
  const now = new Date(T0);
  const issued = await issueCapsuleToken(tokens, now, ADMIN, { label: 'pipelines', days: 7, rerun: false });
  assert.ok(issued.ok);
  const { token, record } = issued.value;
  assert.match(token, /^rpb_[0-9a-f]{16}_[A-Za-z0-9_-]{43}$/);
  assert.deepEqual(record.scopes, ['read']);
  // The secret is everything after rpb_<id>_, and may itself contain "_".
  const secret = token.slice(`rpb_${record.id}_`.length);
  const stored = must(await tokens.getToken(record.id));
  assert.ok(!JSON.stringify(stored).includes(secret));
  assert.equal(stored.secretHash, createHash('sha256').update(secret).digest('hex'));

  assert.deepEqual(await authenticateCapsuleToken(tokens, now, token), { tokenId: record.id, label: 'pipelines', issuedBy: ADMIN, scopes: ['read'] });
  assert.equal(await authenticateCapsuleToken(tokens, now, `${token}x`), null);
  assert.equal(await authenticateCapsuleToken(tokens, new Date(T0 + 8 * 86_400_000), token), null);

  const views = await listCapsuleTokens(tokens, now);
  assert.equal(views.length, 1);
  assert.ok(!JSON.stringify(views).includes('secretHash'));

  assert.equal((await revokeCapsuleToken(tokens, now, record.id))?.changed, true);
  assert.equal((await revokeCapsuleToken(tokens, now, record.id))?.changed, false);
  assert.equal(await authenticateCapsuleToken(tokens, now, token), null);
  assert.equal((await listCapsuleTokens(tokens, now))[0]?.status, 'REVOKED');
});

test('CLI and agent tokens cannot stand in for each other', async () => {
  const tokens = new MemoryCapsuleTokens();
  const now = new Date(T0);
  const issued = await issueCapsuleToken(tokens, now, ADMIN, { label: 'laptop', days: 1, rerun: true });
  assert.ok(issued.ok);
  assert.deepEqual(issued.value.record.scopes, ['read', 'rerun']);
  const asAgent = issued.value.token.replace(/^rpb_/, 'rpl_');
  assert.equal(await authenticateCapsuleToken(tokens, now, asAgent), null);
  // The agent side reads its own records, which never hold a capsule token, and wants rpl_.
  const agentStore = { getToken: async () => null };
  assert.equal((await authenticateToken(agentStore, { now: () => now, workspaceUuid: TEST_WS }, issued.value.token)).ok, false);
  assert.equal(CAPSULE_TOKENS.prefix, 'rpb');
});

test('a CLI token request is strict, and at most 20 are active', async () => {
  const tokens = new MemoryCapsuleTokens();
  const now = new Date(T0);
  for (const bad of [{ label: '', days: 1, rerun: false }, { label: 'x', days: 0, rerun: false }, { label: 'x', days: 91, rerun: false }, { label: 'x', days: 1 }, { label: 'x', days: 1, rerun: false, scopes: ['admin'] }, { label: 'Ripple bot', days: 1, rerun: false }]) {
    assert.equal((await issueCapsuleToken(tokens, now, ADMIN, bad)).ok, false, JSON.stringify(bad));
  }
  for (let n = 0; n < CAPSULE_TOKENS.maxActive; n += 1) assert.ok((await issueCapsuleToken(tokens, now, ADMIN, { label: `t${n}`, days: 1, rerun: false })).ok);
  assert.equal((await issueCapsuleToken(tokens, now, ADMIN, { label: 'one-more', days: 1, rerun: false })).ok, false);
});

// --- the admin page ------------------------------------------------------------------------

test('only Jira administrators see or change Reprobase; a failed check is unavailable, not forbidden', async () => {
  const h = harness();
  assert.equal((await reprobaseAdmin(h.deps, no)).status, 'FORBIDDEN');
  assert.equal((await reprobaseAdmin(h.deps, broken)).status, 'UNAVAILABLE');
  const save = await saveMode(h.deps, no, ADMIN, { mode: 'LIVE', exportUrl: 'https://e.com', secret: SECRET });
  assert.equal(save.ok, false);
  const issue = await issueCliToken(h.deps, no, ADMIN, { label: 'x', days: 1, rerun: false });
  assert.equal(issue.token, null);
  assert.equal((await revokeCliToken(h.deps, broken, ADMIN, { id: 'x' })).view.status, 'UNAVAILABLE');
  assert.equal(h.config.config.mode, 'DEMO_LAB');
  assert.equal(h.config.secret, null);
  assert.equal(h.tokens.records.size, 0);
  assert.equal(h.store.audit.length, 0);
});

test('switching to Live stores the secret, never shows it, and is audited', async () => {
  const h = harness();
  const start = ready(await reprobaseAdmin(h.deps, yes));
  assert.deepEqual([start.mode, start.exportUrl, start.secretSet, start.endpoint, start.tokens], ['DEMO_LAB', '', false, ENDPOINT, []]);

  const refused = await saveMode(h.deps, yes, ADMIN, { mode: 'LIVE', exportUrl: 'https://state.example.com/', secret: null });
  assert.equal(refused.ok, false);
  assert.match(refused.message, /^Not saved: Live mode needs the shared secret\.$/);

  const live = await saveMode(h.deps, yes, ADMIN, { mode: 'LIVE', exportUrl: 'https://state.example.com/', secret: SECRET });
  assert.ok(live.ok);
  assert.equal(h.config.secret, SECRET);
  const view = ready(live.view);
  assert.deepEqual([view.mode, view.exportUrl, view.secretSet], ['LIVE', 'https://state.example.com', true]);
  assert.ok(!JSON.stringify(live).includes(SECRET));

  const event = h.store.audit.at(-1);
  assert.equal(event?.kind, 'REPROBASE_MODE_CHANGED');
  assert.deepEqual(event?.detail, { mode: 'LIVE', exportUrl: 'https://state.example.com', secretChanged: true, changedBy: ADMIN });
  assert.ok(!JSON.stringify(h.store.audit).includes(SECRET));

  // Back to Demo Lab keeps the stored secret, so Live can be turned on again without retyping it.
  assert.ok((await saveMode(h.deps, yes, ADMIN, { mode: 'DEMO_LAB', exportUrl: 'https://state.example.com', secret: null })).ok);
  assert.equal(h.config.secret, SECRET);
  assert.ok((await saveMode(h.deps, yes, ADMIN, { mode: 'LIVE', exportUrl: 'https://state.example.com', secret: null })).ok);
  assert.equal(h.store.audit.at(-1)?.detail.secretChanged, false);
});

test('issuing a CLI token shows it once and audits it; revoking audits once', async () => {
  const h = harness();
  const nobody = await issueCliToken(h.deps, yes, null, { label: 'x', days: 1, rerun: false });
  assert.equal(nobody.ok, false);

  const issued = await issueCliToken(h.deps, yes, ADMIN, { label: 'pipelines', days: 30, rerun: true });
  assert.ok(issued.ok && issued.token !== null);
  const listed = ready(issued.view).tokens;
  assert.equal(listed.length, 1);
  assert.ok(!JSON.stringify(issued.view).includes(issued.token));
  const id = must(listed[0] ?? null).id;
  assert.equal(h.store.audit.at(-1)?.kind, 'CAPSULE_TOKEN_ISSUED');
  assert.deepEqual(h.store.audit.at(-1)?.detail, { id, label: 'pipelines', issuedBy: ADMIN, scopes: 'read,rerun' });

  const bad = await issueCliToken(h.deps, yes, ADMIN, { label: 'x', days: 1000, rerun: false });
  assert.equal(bad.ok, false);
  assert.equal(bad.token, null);

  assert.equal((await revokeCliToken(h.deps, yes, ADMIN, { id: 'nope' })).ok, false);
  assert.equal((await revokeCliToken(h.deps, yes, ADMIN, { nope: 1 })).ok, false);
  const revoked = await revokeCliToken(h.deps, yes, ADMIN, { id });
  assert.ok(revoked.ok);
  assert.equal(ready(revoked.view).tokens[0]?.status, 'REVOKED');
  const audits = h.store.audit.length;
  assert.ok((await revokeCliToken(h.deps, yes, ADMIN, { id })).ok);
  assert.equal(h.store.audit.length, audits);
  assert.equal(h.store.audit.at(-1)?.kind, 'CAPSULE_TOKEN_REVOKED');
});

test('a token whose issue cannot be audited is revoked before anyone can use it', async () => {
  const h = harness();
  h.store.appendAudit = async () => {
    throw new Error('storage full');
  };
  const issued = await issueCliToken(h.deps, yes, ADMIN, { label: 'pipelines', days: 1, rerun: false });
  assert.equal(issued.ok, false);
  assert.equal(issued.token, null);
  assert.equal(ready(issued.view).tokens[0]?.status, 'REVOKED');

  // A mode change that cannot be audited still stands, and says so.
  const saved = await saveMode(h.deps, yes, ADMIN, { mode: 'LIVE', exportUrl: 'https://e.com', secret: SECRET });
  assert.ok(saved.ok);
  assert.match(saved.message, /could not record the change in the audit log/);
});
