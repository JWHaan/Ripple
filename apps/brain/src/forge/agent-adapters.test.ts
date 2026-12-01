/** The Forge side of the agent tools, over a stand-in for the fetch that Forge injects. */
import assert from 'node:assert/strict';
import { beforeEach, test } from 'node:test';
import { decodeJson, parseAccountId, parseCommitSha, parseJiraIssueKey, parseRepoUuid, parseSpaceKey, parseWorkspaceUuid, verdictSchema, type AccountId, type JiraIssueKey } from '@ripple/contracts';
import { fixtureText } from '@ripple/contracts/fixtures';
import { petitionDocument, petitionId } from '../mcp/petition.ts';
import { CALLS_PER_MINUTE, issueToken } from '../mcp/tokens.ts';
import { TEST_GATE_URL, TEST_KEY, TEST_WS } from '../testing/fakes.ts';
import { BRAIN_STORAGE, MAX_PETITIONS_PER_PR, MAX_SPONSORS, type AdfDocument } from '../types.ts';

interface Sent {
  readonly options: { readonly type?: string; readonly provider?: string; readonly accountId?: string };
  readonly path: string;
  readonly method: string;
  readonly body: unknown;
}

type Init = { readonly method?: string; readonly body?: string };
type Reply = { readonly status: number; readonly body?: unknown };
const forge = globalThis as unknown as { __forge_runtime__: object; __forge_fetch__: (options: Sent['options'], path: string, init?: Init) => Promise<Response>; fetch: (url: string, init?: Init) => Promise<Response> };

const nothing = (): Reply => assert.fail('nothing should have been sent');
let log: Sent[] = [];
let answer: (sent: Sent) => Reply = nothing;

async function send(options: Sent['options'], path: string, init?: Init): Promise<Response> {
  const sent: Sent = { options, path, method: init?.method ?? 'GET', body: init?.body === undefined ? null : JSON.parse(init.body) };
  log.push(sent);
  const { status, body } = answer(sent);
  return new Response(status === 204 ? null : JSON.stringify(body ?? {}), { status });
}

// `fetch` from @forge/api is the global one as it was when that package loaded, so both ways out
// are replaced before it does: no test here can reach a network.
forge.__forge_fetch__ = send;
forge.fetch = (url, init) => send({ type: 'external' }, url, init);
// Some @forge packages look for the runtime while they load, so it has to be there first.
forge.__forge_runtime__ ??= {};
const { issueComments } = await import('./comments.ts');
const { getBlockingPoliciesAction, petitionConsentAction, simulateImpactAction } = await import('./mcp-actions.ts');
const { mcpApi } = await import('./mcp-api.ts');
const { store } = await import('./store.ts');
const { tokenStore } = await import('./token-store.ts');

/** Answers every request with `reply` and reports what was sent. */
function forgeAnswers(reply: (sent: Sent) => Reply): Sent[] {
  log = [];
  answer = reply;
  return log;
}

function must<T>(value: T | null | undefined): T {
  assert.ok(value !== null && value !== undefined);
  return value;
}

const ISSUE: JiraIssueKey = must(parseJiraIssueKey('MPLAT-3'));
const MPLAT = must(parseSpaceKey('MPLAT'));
const KEY = { workspaceUuid: TEST_WS, repoUuid: must(parseRepoUuid('22222222-2222-4222-8222-222222222222')), prId: 7, headSha: must(parseCommitSha('a'.repeat(40))) };
const someone = (id: string): AccountId => must(parseAccountId(`712020:${id}`));
const BODY: AdfDocument = { type: 'doc', version: 1, content: [{ type: 'paragraph', content: [{ type: 'text', text: 'hello' }] }] };

beforeEach(() => {
  forgeAnswers(nothing);
});

test('comments: posted as the app; a reply without a usable id is a failure', async () => {
  const sent = forgeAnswers(() => ({ status: 201, body: { id: '10042' } }));
  assert.deepEqual(await issueComments.post(ISSUE, BODY), { ok: true, value: { commentId: '10042' } });
  assert.deepEqual(sent.map(({ options, path, method, body }) => [options.provider, path, method, body]), [['app', '/rest/api/3/issue/MPLAT-3/comment', 'POST', { body: BODY }]]);
  for (const [status, body, kind] of [[201, {}, 'FAILED'], [201, { id: '../1' }, 'FAILED'], [400, {}, 'INVALID'], [403, {}, 'FORBIDDEN'], [503, {}, 'FAILED']] as const) {
    forgeAnswers(() => ({ status, body }));
    const result = await issueComments.post(ISSUE, BODY);
    assert.equal(result.ok ? 'ok' : result.error.kind, kind, `${status}`);
  }
});

test('comments: replaced in place, notifying nobody', async () => {
  const sent = forgeAnswers(() => ({ status: 200, body: { id: '10042' } }));
  assert.deepEqual(await issueComments.replace(ISSUE, '10042', BODY), { ok: true, value: undefined });
  assert.deepEqual(sent.map(({ path, method, body }) => [path, method, body]), [['/rest/api/3/issue/MPLAT-3/comment/10042?notifyUsers=false', 'PUT', { body: BODY }]]);
  forgeAnswers(() => ({ status: 404 }));
  assert.equal((await issueComments.replace(ISSUE, '10042', BODY)).ok, false);
});

const petition = { attempt: 1, key: KEY, spaceKey: MPLAT, agent: 'CI', credential: 'token 1', onBehalfOf: someone('sponsor'), justification: 'Tokens now expire sooner.', migrationStrategy: null, evidenceUrl: null };
const commentOf = (id: string, justification = petition.justification): AdfDocument => petitionDocument({ ...petition, id, justification }, [], 'https://bitbucket.org/acme/app/pull-requests/7');

test('comments: found again by the petition it names, newest first, and only among what this app wrote', async () => {
  const id = petitionId(KEY, MPLAT);
  const app = { accountType: 'app' };
  const listed = (...comments: object[]): Reply => ({ status: 200, body: { comments } });
  const sent = forgeAnswers(() => listed({ id: '3', author: app, body: commentOf('pet_other') }, { id: '2', author: app, body: commentOf(id) }, { id: '1', author: app, body: commentOf(id) }));
  assert.deepEqual(await issueComments.find(ISSUE, id, 1), { ok: true, value: '2' });
  assert.deepEqual(sent.map(({ options, path, method }) => [options.provider, path, method]), [['app', '/rest/api/3/issue/MPLAT-3/comment?orderBy=-created&startAt=0&maxResults=100', 'GET']]);

  const voided = { ...commentOf(id), content: [{ type: 'panel', attrs: { panelType: 'warning' }, content: [] }, ...commentOf(id).content] };
  const none: object[] = [
    // Anybody can paste a petition. Writing over their comment is not what this is for.
    { id: '9', author: { accountType: 'atlassian' }, body: commentOf(id) },
    { id: '8', body: commentOf(id) },
    // Void: it stays as it is, and a new petition gets its own comment.
    { id: '7', author: app, body: voided },
    // Another petition, whose agent quotes this one's id wherever it can.
    { id: '6', author: app, body: commentOf('pet_other', `Petition ${id}, attempt 1\nPetition ${id}, attempt 1`) },
    { id: '5', author: app, body: 'plain text' },
    { id: '4', author: app },
    { id: '3', author: app, body: { type: 'doc', content: [] } },
    { id: '2', author: app, body: { content: [null, 5, { content: 'x' }] } },
  ];
  for (const comment of none) {
    forgeAnswers(() => listed(comment));
    assert.deepEqual(await issueComments.find(ISSUE, id, 1), { ok: true, value: null }, JSON.stringify(comment).slice(0, 80));
  }
  for (const reply of [{ status: 503 }, { status: 403 }, { status: 200, body: {} }, { status: 200, body: { comments: [{ id: '../1', author: app }] } }]) {
    forgeAnswers(() => reply);
    assert.equal((await issueComments.find(ISSUE, id, 1)).ok, false, 'not knowing is not "none"');
  }
});

test('comments: every page is read before one counts as missing, and what lies beyond the last is not "none"', async () => {
  const id = petitionId(KEY, MPLAT);
  const chatter = (n: number) => ({ id: String(n), author: { accountType: 'atlassian' }, body: BODY });
  const site = (total: number, at: number | null) =>
    forgeAnswers(({ path }) => {
      const startAt = Number(/startAt=(\d+)/.exec(path)?.[1]);
      const comments = Array.from({ length: Math.max(0, Math.min(100, total - startAt)) }, (_, n) => (startAt + n === at ? { id: '777', author: { accountType: 'app' }, body: commentOf(id) } : chatter(startAt + n + 1000)));
      return { status: 200, body: { comments, startAt, maxResults: 100, total } };
    });
  let sent = site(250, 240);
  assert.deepEqual(await issueComments.find(ISSUE, id, 1), { ok: true, value: '777' });
  assert.deepEqual(sent.map(({ path }) => /startAt=(\d+)/.exec(path)?.[1]), ['0', '100', '200']);
  sent = site(200, null);
  assert.deepEqual(await issueComments.find(ISSUE, id, 1), { ok: true, value: null });
  site(1500, 1400);
  assert.equal((await issueComments.find(ISSUE, id, 1)).ok, false);
  // The same petition's other attempt is another comment.
  site(5, 3);
  assert.deepEqual(await issueComments.find(ISSUE, id, 2), { ok: true, value: null });
});

test('comments: one that is gone is told apart from one that could not be reached', async () => {
  for (const [status, kind] of [[404, 'GONE'], [503, 'FAILED'], [403, 'FORBIDDEN']] as const) {
    forgeAnswers(() => ({ status }));
    const result = await issueComments.replace(ISSUE, '10042', BODY);
    assert.equal(result.ok ? 'ok' : result.error.kind, kind);
  }
});

test('issues: a search answer that cannot be read is not "there is none": a second issue would be opened', async () => {
  const { consentTasks } = await import('./risk-tickets.ts');
  forgeAnswers(() => ({ status: 200, body: { issues: [] } }));
  assert.deepEqual(await consentTasks.findByLabel('x'), { ok: true, value: null });
  for (const body of [{}, { issues: 'x' }, { issues: [{}] }]) {
    forgeAnswers(() => ({ status: 200, body }));
    assert.equal((await consentTasks.findByLabel('x')).ok, false, JSON.stringify(body));
  }
});

// --- storage ------------------------------------------------------------------------

/** Forge storage in memory, with write-once keys. `other` answers everything else. */
interface Site {
  readonly values: Map<string, unknown>;
  readonly secrets: Map<string, unknown>;
  readonly writes: { readonly key: string; readonly options: unknown }[];
  down: boolean;
}
function siteWith(other: (sent: Sent) => Reply = nothing): Site {
  const site: Site = { values: new Map(), secrets: new Map(), writes: [], down: false };
  forgeAnswers((sent) => {
    const match = /\/api\/v1\/(secret\/)?(get|set)$/.exec(sent.path);
    if (match === null) return other(sent);
    if (site.down) return { status: 503, body: { code: 'UNAVAILABLE', message: 'x' } };
    const { key, value, options } = sent.body as { readonly key: string; readonly value?: unknown; readonly options?: { readonly keyPolicy?: string } };
    const kept = match[1] === undefined ? site.values : site.secrets;
    if (match[2] === 'get') return kept.has(key) ? { status: 200, body: { key, value: kept.get(key) } } : { status: 404, body: { code: 'KEY_NOT_FOUND', message: 'x' } };
    if (options?.keyPolicy === 'FAIL_IF_EXISTS' && kept.has(key)) return { status: 409, body: { code: 'KEY_ALREADY_EXISTS', message: 'x' } };
    site.writes.push({ key, options });
    kept.set(key, value);
    return { status: 204 };
  });
  return site;
}

test('storage: a claim is won once, says when, and is never mistaken for lost when storage is down', async () => {
  const site = siteWith();
  assert.equal(await store.claimedAt('deciding:x'), null);
  const before = Date.now();
  assert.equal(await store.claimOnce('deciding:x'), true);
  assert.equal(await store.claimOnce('deciding:x'), false);
  const at = Date.parse(must(await store.claimedAt('deciding:x')));
  assert.ok(at >= before && at <= Date.now());
  assert.deepEqual(site.writes.map(({ options }) => options), [{ keyPolicy: 'FAIL_IF_EXISTS' }], 'no expiry: it has to outlive the commit');
  site.down = true;
  await assert.rejects(store.claimOnce('deciding:y'));
  await assert.rejects(store.claimedAt('deciding:x'));
});

/** Storage that does what it is told, and then loses the answer to the next write. */
function losingAnswers(site: Site): void {
  const real = answer;
  let lost = false;
  answer = (sent) => {
    const reply = real(sent);
    if (lost || !/\/set$/.test(sent.path) || reply.status !== 204) return reply;
    lost = true;
    return { status: 504, body: { code: 'TIMEOUT', message: 'x' } };
  };
  site.writes.length = 0;
}

test('storage: a write whose answer is lost is recognised as one\'s own, and a claim by anybody else is not', async () => {
  let site = siteWith();
  losingAnswers(site);
  assert.equal(await store.claimOnce('petition-void:x'), true);
  assert.equal(await store.claimOnce('petition-void:x'), false);
  site = siteWith();
  losingAnswers(site);
  assert.equal(await tokenStore.claimOnce('agent-call:x'), true);
  assert.equal(await tokenStore.claimOnce('agent-call:x'), false);
  site = siteWith();
  losingAnswers(site);
  assert.equal(await store.addSponsor(KEY, someone('a'), 1), true);
  assert.equal(await store.addSponsor(KEY, someone('b'), 1), false);

  site = siteWith();
  losingAnswers(site);
  await store.appendAudit({ at: '2026-12-01T10:00:00.000Z', kind: 'AGENT_PETITIONED' } as never);
  assert.equal([...site.values.keys()].filter((key) => key.startsWith('audit:')).length, 1);
  site.down = true;
  await assert.rejects(store.appendAudit({ at: '2026-12-01T10:00:00.000Z', kind: 'AGENT_PETITIONED' } as never));
});

test('storage: an audit entry with an identity of its own is written once, and one without always', async () => {
  const site = siteWith();
  const event = (kind: string) => ({ at: '2026-12-01T10:00:00.000Z', kind }) as never;
  for (let n = 0; n < 3; n += 1) await store.appendAudit(event('AGENT_PETITION_VOIDED'), 'pet_0-1');
  await store.appendAudit(event('AGENT_PETITION_VOIDED'), 'pet_0-2');
  for (let n = 0; n < 2; n += 1) await store.appendAudit(event('AGENT_PETITIONED'));
  assert.deepEqual([...site.values.keys()].filter((key) => key.includes('pet_0')), ['audit:2026-12-01T10:00:00.000Z:pet_0-1', 'audit:2026-12-01T10:00:00.000Z:pet_0-2']);
  assert.equal(site.values.size, 4);
});

test('storage: a finished analysis and a card are written once; whoever comes second is given the first', async () => {
  const site = siteWith();
  const analysis = (analyzedAt: string) => ({ state: 'COMPLETE', v: 'v1', key: KEY, verdict: { status: 'COMPLETE', analyzedAt } }) as never;
  assert.equal(await store.getAnalysis(KEY), null);
  await store.putAnalysis({ state: 'QUEUED', v: 'v1', key: KEY } as never);
  assert.equal((await store.getAnalysis(KEY))?.state, 'QUEUED');
  assert.deepEqual(await store.finishAnalysis(analysis('first')), analysis('first'));
  assert.deepEqual(await store.finishAnalysis(analysis('second')), analysis('first'));
  // From then on nothing written to the side changes what is read.
  await store.putAnalysis({ state: 'RUNNING', v: 'v1', key: KEY } as never);
  assert.deepEqual(await store.getAnalysis(KEY), analysis('first'));
  const card = (issueKey: string) => ({ v: 'v1', prKey: 'a:b:7', spaceKey: MPLAT, issueKey }) as never;
  assert.deepEqual(await store.claimConsentTask(card('MPLAT-1')), card('MPLAT-1'));
  assert.deepEqual(await store.claimConsentTask(card('MPLAT-2')), card('MPLAT-1'));
  assert.deepEqual(await store.getConsentTask('a:b:7', MPLAT), card('MPLAT-1'));
  site.down = true;
  await assert.rejects(store.finishAnalysis(analysis('third')));
});

test('storage: sponsors fill their slots in order, once each, and read back whole; none is added beyond the last', async () => {
  const site = siteWith();
  assert.deepEqual(await store.sponsorsOf(KEY), []);
  assert.equal(log.length, 1, 'the usual case, nobody, is one read');
  assert.equal(await store.addSponsor(KEY, someone('a'), 1), true);
  assert.equal(await store.addSponsor(KEY, someone('b'), 1), false, 'taken');
  assert.equal(await store.addSponsor(KEY, someone('b'), 2), true);
  assert.deepEqual(await store.sponsorsOf(KEY), ['712020:a', '712020:b']);
  assert.deepEqual([...site.values.keys()], [1, 2].map((slot) => BRAIN_STORAGE.sponsor(KEY, slot)));
  // By commit: the same one in another pull request, repository or workspace shares them, another commit does not.
  assert.deepEqual(await store.sponsorsOf({ ...KEY, workspaceUuid: must(parseWorkspaceUuid('99999999-9999-4999-8999-999999999999')), prId: 8, repoUuid: must(parseRepoUuid('33333333-3333-4333-8333-333333333333')) }), ['712020:a', '712020:b']);
  assert.deepEqual(await store.sponsorsOf({ ...KEY, headSha: must(parseCommitSha('b'.repeat(40))) }), []);
  const raced = await Promise.all(['c', 'd', 'e'].map((id) => store.addSponsor(KEY, someone(id), 3)));
  assert.deepEqual(raced.filter(Boolean), [true], 'one place, one person');
  for (let n = 4; n <= MAX_SPONSORS; n += 1) assert.equal(await store.addSponsor(KEY, someone(`n${n}`), n), true);
  assert.equal((await store.sponsorsOf(KEY)).length, MAX_SPONSORS);
  site.down = true;
  await assert.rejects(store.sponsorsOf(KEY), 'not knowing is not "nobody"');
  await assert.rejects(store.addSponsor(KEY, someone('c'), 3));
});

test('storage: attempts are opened once each, in order, and read back whole', async () => {
  const site = siteWith();
  const record = (attempt: number, agent = 'CI') => ({ ...petition, attempt, agent, v: 'v1', id: 'pet_x', issueKey: ISSUE, state: 'OPENED', commentId: null, updatedAt: '2026-12-01T10:00:00.000Z' }) as never;
  assert.deepEqual(await store.getPetitions(KEY, MPLAT), []);
  assert.equal(log.length, 1, 'the usual case, none, is one read');
  assert.equal(await store.openPetition(record(1)), true);
  assert.equal(await store.openPetition(record(1)), false, 'not even by a call that says exactly the same');
  losingAnswers(site);
  assert.equal(await store.openPetition(record(2)), true, 'the answer was lost, the attempt was not');
  await store.putPetition(record(2, 'changed'));
  assert.deepEqual((await store.getPetitions(KEY, MPLAT)).map(({ attempt, agent }) => [attempt, agent]), [[1, 'CI'], [2, 'changed']]);
  assert.deepEqual(await store.getPetitions({ ...KEY, headSha: must(parseCommitSha('b'.repeat(40))) }, MPLAT), []);
  site.down = true;
  await assert.rejects(store.getPetitions(KEY, MPLAT), 'not knowing is not "none"');
  await assert.rejects(store.openPetition(record(3)));
});

test('storage: the commits a space was petitioned for are remembered in order, once each, and no more than there is room for', async () => {
  const site = siteWith();
  const at = (n: number) => ({ ...KEY, headSha: must(parseCommitSha(n.toString(16).padStart(40, '0'))) });
  assert.deepEqual(await store.petitionedCommits(KEY, MPLAT), []);
  assert.equal(log.length, 1, 'the usual case, none, is one read');
  assert.deepEqual(await Promise.all([1, 2, 1, 3].map((n) => store.rememberPetitioned(at(n), MPLAT))), [true, true, true, true]);
  assert.deepEqual([...(await store.petitionedCommits(KEY, MPLAT))].sort(), [1, 2, 3].map((n) => at(n).headSha));
  for (let n = 4; n <= MAX_PETITIONS_PER_PR; n += 1) assert.equal(await store.rememberPetitioned(at(n), MPLAT), true);
  assert.equal(await store.rememberPetitioned(at(99), MPLAT), false);
  assert.equal(await store.rememberPetitioned(at(2), MPLAT), true);
  assert.equal((await store.petitionedCommits(KEY, MPLAT)).length, MAX_PETITIONS_PER_PR);
  assert.deepEqual(await store.petitionedCommits({ ...KEY, prId: 8 }, MPLAT), [], 'another pull request has its own');
  site.down = true;
  await assert.rejects(store.petitionedCommits(KEY, MPLAT));
});

test('storage: every key that agents cause to be written is one Forge accepts', () => {
  const keys = [
    BRAIN_STORAGE.petition(KEY, MPLAT, 10), BRAIN_STORAGE.deciding(KEY, someone('a')), BRAIN_STORAGE.sponsor(KEY, 50), BRAIN_STORAGE.cardTurn('a:b:7', MPLAT, 14_000_000), BRAIN_STORAGE.petitioned(KEY, MPLAT, 20), BRAIN_STORAGE.petitionVoid(KEY, MPLAT, 10), BRAIN_STORAGE.petitionSettled(KEY, MPLAT, 10), BRAIN_STORAGE.finished(KEY), BRAIN_STORAGE.overrideRequested(KEY, someone('a')),
    BRAIN_STORAGE.rosterEstimate(MPLAT), BRAIN_STORAGE.agentToken('0123456789abcdef'), BRAIN_STORAGE.agentCall('rovo-0123456789abcdef', 29_000_000, 29), `agent-token-turn:${'f'.repeat(64)}:29000000`,
  ];
  for (const key of keys) assert.match(key, /^[a-zA-Z0-9:._\s#-]{1,500}$/);
  assert.equal(new Set(keys).size, keys.length);
});

test('token store: a claim is won once and expires on its own; storage being down is not a lost claim', async () => {
  const site = siteWith();
  assert.equal(await tokenStore.claimOnce('agent-call:x:1:1'), true);
  assert.equal(await tokenStore.claimOnce('agent-call:x:1:1'), false);
  assert.deepEqual(site.writes.map(({ options }) => options), [{ keyPolicy: 'FAIL_IF_EXISTS', ttl: { value: 1, unit: 'DAYS' } }]);
  site.down = true;
  await assert.rejects(tokenStore.claimOnce('agent-call:x:1:2'));
  await assert.rejects(tokenStore.getToken('0123456789abcdef'));
});

// --- the endpoint -------------------------------------------------------------------

const pairingRecord = (workspaceUuid: string = TEST_WS, status = 'ACTIVE') => ({ status, key: TEST_KEY, workspaceUuid, gateUrl: TEST_GATE_URL, pairedAt: null });
const CONTEXT = { installContext: 'ari:cloud:jira::site/0a1b2c3d-0000-4000-8000-000000000000' };
const FOUND = { v: 'v1', outcome: 'FOUND', key: KEY, fullName: 'acme/auth-service', serviceSpace: 'PLAT', mainSpaces: [], state: 'CLEARED', check: { status: 'PASSED', message: '' }, intact: true, verdict: null, signed: [] };

/** A paired site, a token for acme/auth-service and a Gate that knows one unblocked pull request. */
async function endpoint(): Promise<{ site: Site; gateCalls: Sent[]; call: () => Promise<{ status: number; text: string }> }> {
  const gateCalls: Sent[] = [];
  const site = siteWith((sent) => (sent.path.startsWith(TEST_GATE_URL) ? (gateCalls.push(sent), { status: 200, body: FOUND }) : assert.fail(sent.path)));
  site.secrets.set('pairing', pairingRecord());
  const issued = await issueToken(tokenStore, { now: () => new Date(), workspaceUuid: TEST_WS }, someone('admin'), { label: 'Claude Code', repositories: ['acme/auth-service'], days: 1 });
  assert.ok(issued.ok);
  const body = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'ripple_get_blocking_policies', arguments: { pr_id: '7', repo_slug: 'auth-service', workspace: 'acme' } } });
  const headers = { Authorization: [`Bearer ${issued.value.token}`], 'Content-Type': ['application/json'], Accept: ['application/json, text/event-stream'], 'MCP-Protocol-Version': ['2025-11-25'] };
  const call = async () => {
    const response = await mcpApi({ method: 'POST', path: '/x/mcp', userPath: '/mcp', headers, body } as never, CONTEXT);
    return { status: response.statusCode, text: response.body ?? '' };
  };
  return { site, gateCalls, call };
}

test('endpoint: a token reaches the tools, and a revoked or forged one reaches nothing', async () => {
  const { site, gateCalls, call } = await endpoint();
  const first = await call();
  assert.deepEqual([first.status, first.text.includes('PASSED'), gateCalls.length], [200, true, 1]);
  const [name, record] = must([...site.values].find(([key]) => /^agent-token:[0-9a-f]{16}$/.test(key)));
  site.values.set(name, { ...(record as object), revokedAt: new Date().toISOString() });
  assert.equal((await call()).status, 401);
  site.values.set(name, { ...(record as object), secretHash: '0'.repeat(64) });
  assert.equal((await call()).status, 401);
  site.values.delete(name);
  assert.equal((await call()).status, 401);
  assert.equal(gateCalls.length, 1);
});

test('endpoint: a pairing that is missing, pending, or to another workspace makes every token worthless', async () => {
  const { site, gateCalls, call } = await endpoint();
  for (const pairing of [undefined, pairingRecord(TEST_WS, 'PENDING'), pairingRecord('99999999-9999-4999-8999-999999999999')]) {
    if (pairing === undefined) site.secrets.delete('pairing');
    else site.secrets.set('pairing', pairing);
    assert.equal((await call()).status, 401);
  }
  assert.equal(gateCalls.length, 0);
});

test('endpoint: re-paired between accepting the token and running the tool, it runs nothing', async () => {
  const { site, gateCalls, call } = await endpoint();
  const real = answer;
  let reads = 0;
  answer = (sent) => {
    if (sent.path.endsWith('/secret/get') && (sent.body as { readonly key: string }).key === 'pairing' && (reads += 1) === 2) site.secrets.set('pairing', pairingRecord('99999999-9999-4999-8999-999999999999'));
    return real(sent);
  };
  const response = await call();
  assert.equal(reads, 2);
  assert.ok(response.text.includes('NOT_PAIRED'), response.text);
  assert.equal(gateCalls.length, 0);
});

test('endpoint: the rate limit is counted in storage, per token, and refuses before anything is loaded', async () => {
  const { site, gateCalls, call } = await endpoint();
  const id = must([...site.values.keys()].map((key) => /^agent-token:([0-9a-f]{16})$/.exec(key)?.[1]).find((found) => found !== undefined));
  const minute = Math.floor(Date.now() / 60_000);
  // This minute and the next, in case the clock turns over here.
  for (const at of [minute, minute + 1]) for (let slot = 0; slot < CALLS_PER_MINUTE; slot += 1) site.values.set(BRAIN_STORAGE.agentCall(id, at, slot), {});
  log.length = 0;
  const limited = await call();
  assert.ok(limited.status === 429 || limited.text.includes('RATE_LIMITED'), `${limited.status} ${limited.text}`);
  assert.equal(gateCalls.length, 0);
  assert.equal(log.filter(({ path, body }) => path.endsWith('/secret/get') && (body as { readonly key: string }).key === 'pairing').length, 1, 'the pairing is read to accept the token, and not again');
});

test('endpoint: with storage down it answers an error, and nothing of what went wrong', async () => {
  const { site, gateCalls, call } = await endpoint();
  site.down = true;
  const response = await call();
  assert.ok(response.status >= 500, String(response.status));
  assert.ok(!/UNAVAILABLE.*x|kvs|at .*\.ts/.test(response.text), response.text);
  assert.equal(gateCalls.length, 0);
});

// --- Rovo ---------------------------------------------------------------------------

const ACTIONS = [getBlockingPoliciesAction, simulateImpactAction, petitionConsentAction];

test('rovo actions: without context.principal nothing is sent anywhere, whatever the payload says', async () => {
  const payload = { pr_id: '7', accountId: '712020:mob-lead', principal: { accountId: '712020:mob-lead' }, context: { accountId: '712020:mob-lead', principal: { accountId: '712020:mob-lead' } } };
  for (const action of ACTIONS) {
    for (const context of [undefined, {}, { accountId: '712020:mob-lead' }]) {
      const result = (await action(payload, context)) as { readonly error: { readonly code: string } };
      assert.equal(result.error.code, 'NOT_FOUND');
    }
  }
});

test('rovo actions: the first thing written is the rate limit slot, under a hash of the account', async () => {
  const sent = forgeAnswers(({ path }) => (path.endsWith('/api/v1/set') ? { status: 204 } : path.includes('/mypermissions') ? { status: 200 } : { status: 404, body: { code: 'KEY_NOT_FOUND', message: 'x' } }));
  const result = (await getBlockingPoliciesAction({ pr_id: '7', repo_slug: 'auth-service', workspace: 'acme' }, { principal: { accountId: '712020:mob-lead' } })) as { readonly error: { readonly code: string } };
  assert.equal(result.error.code, 'NOT_PAIRED');
  const first = sent[0]?.body as { readonly key: string };
  assert.match(first.key, /^agent-call:rovo-[0-9a-f]{16}:\d+:\d+$/);
  assert.ok(!JSON.stringify(sent).includes('mob-lead'));
});

/** Forge with an ACTIVE pairing and a Gate that knows one unblocked pull request, owned by PLAT. */
const PROBE = '/rest/api/3/mypermissions?permissions=BROWSE_PROJECTS';
const OWNER = { v: 'v1', outcome: 'FOUND', fullName: 'acme/auth-service', serviceSpace: 'PLAT' };
function pairedSite(permission: () => Reply, probe: () => Reply = () => ({ status: 200 })): Sent[] {
  const pairing = { status: 'ACTIVE', key: TEST_KEY, workspaceUuid: TEST_WS, gateUrl: TEST_GATE_URL, pairedAt: null };
  const key = { workspaceUuid: TEST_WS, repoUuid: '22222222-2222-4222-8222-222222222222', prId: 7, headSha: 'a'.repeat(40) };
  const found = { v: 'v1', outcome: 'FOUND', key, fullName: 'acme/auth-service', serviceSpace: 'PLAT', mainSpaces: [], state: 'CLEARED', check: { status: 'PASSED', message: '' }, intact: true, verdict: null, signed: [] };
  return forgeAnswers(({ path }) => {
    if (path === PROBE) return probe();
    if (path.includes('/mypermissions')) return permission();
    if (path.endsWith('/v1/owner')) return { status: 200, body: OWNER };
    if (path.endsWith('/v1/inspect')) return { status: 200, body: found };
    if (path.endsWith('/secret/get')) return { status: 200, body: { key: 'pairing', value: pairing } };
    return path.endsWith('/api/v1/set') ? { status: 204 } : { status: 404, body: { code: 'KEY_NOT_FOUND', message: 'x' } };
  });
}

const ask = async () => (await getBlockingPoliciesAction({ pr_id: '7', repo_slug: 'auth-service', workspace: 'acme' }, { principal: { accountId: '712020:mob-lead' } })) as { readonly merge_status?: string; readonly error?: { readonly code: string } };

test('rovo actions: Jira decides who may know, asked as the person chatting about the space that owns the repository', async () => {
  const permissions = (havePermission: boolean) => ({ permissions: { BROWSE_PROJECTS: { havePermission } } });
  const sent = pairedSite(() => ({ status: 200, body: permissions(true) }));
  assert.equal((await ask()).merge_status, 'PASSED');
  const [probed, asked] = sent.filter(({ path }) => path.includes('/mypermissions'));
  assert.deepEqual([probed?.path, probed?.options.provider], [PROBE, 'user']);
  assert.deepEqual([asked?.path, asked?.method, asked?.options.provider], ['/rest/api/3/mypermissions?projectKey=PLAT&permissions=BROWSE_PROJECTS', 'GET', 'user']);
  assert.ok([probed, asked].every((request) => request?.options.accountId === undefined), 'no impersonation: the caller is the only person it can be');

  // Of a repository that exists, so every way of not being told "yes" looks like one that does not.
  for (const [status, body] of [[200, permissions(false)], [404, {}], [401, {}], [403, {}], [500, {}], [200, {}]] as const) {
    pairedSite(() => ({ status, body }));
    assert.equal((await ask()).error?.code, 'NOT_FOUND', `${status} ${JSON.stringify(body)}`);
  }
  pairedSite(() => {
    throw new Error('connection reset');
  });
  assert.equal((await ask()).error?.code, 'NOT_FOUND');
});

test('rovo actions: a space whose permission Jira refuses to discuss is withheld, and does not fail the rest', async () => {
  const decoded = decodeJson(verdictSchema, fixtureText('verdict-complete'));
  assert.ok(decoded.ok && decoded.value.status === 'COMPLETE');
  const verdict = { ...decoded.value, key: KEY };
  const found = { ...FOUND, state: 'SIGNOFF_REQUIRED', check: { status: 'FAILED', message: 'x' }, mainSpaces: verdict.signoffRequirements.map((requirement) => requirement.spaceKey), verdict };
  const analysis = { state: 'COMPLETE', v: 'v1', key: KEY, verdict, pullRequest: { title: 't', url: 'https://bitbucket.org/acme/app/pull-requests/7', authorAccountId: '712020:author', sourceBranch: 'a', destinationBranch: 'main' } };
  for (const status of [401, 403, 404]) {
    const site = siteWith(({ path }) => {
      if (path.includes('projectKey=PLAT&')) return { status: 200, body: { permissions: { BROWSE_PROJECTS: { havePermission: true } } } };
      if (path.includes('/mypermissions?projectKey=')) return { status };
      if (path.endsWith('/v1/owner')) return { status: 200, body: OWNER };
      return path === PROBE ? { status: 200 } : path.endsWith('/v1/inspect') ? { status: 200, body: found } : assert.fail(path);
    });
    site.secrets.set('pairing', pairingRecord());
    site.values.set(BRAIN_STORAGE.analysis(KEY), analysis);
    const answer = (await ask()) as { readonly blockers?: readonly { readonly team_name: string }[] };
    assert.ok(answer.blockers !== undefined && answer.blockers.length > 0, `${status}: ${JSON.stringify(answer)}`);
    assert.ok(answer.blockers.every((blocker) => blocker.team_name === 'Withheld'));
  }
});

test('rovo actions: if Jira cannot be asked as the person at all, nothing is looked for and the answer is always the same', async () => {
  const unreachable = (): Reply => {
    throw new Error('connection reset');
  };
  for (const probe of [() => ({ status: 401 }), () => ({ status: 403 }), () => ({ status: 500 }), unreachable]) {
    const sent = pairedSite(() => assert.fail('no space is asked about'), probe);
    assert.equal((await ask()).error?.code, 'UPSTREAM_UNAVAILABLE');
    assert.ok(sent.every(({ path }) => !path.startsWith(TEST_GATE_URL)), 'Gate is not asked');
  }
});

test('rovo actions: a person who has not let the app act for them is asked to by Forge, whatever repository they named', async () => {
  const { NeedsAuthenticationError } = await import('@forge/api');
  const sent = pairedSite(() => assert.fail('no space is asked about'), () => {
    throw new NeedsAuthenticationError('Authentication Required', 'atlassian-token-service-key');
  });
  await assert.rejects(ask(), NeedsAuthenticationError);
  assert.ok(sent.every(({ path }) => !path.startsWith(TEST_GATE_URL)));
});
