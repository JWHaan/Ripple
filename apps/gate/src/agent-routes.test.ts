/** The routes behind the agent tools: they report what the merge check decides, and can change none of it. */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  claimPeriods,
  GATE_ROUTES,
  MAX_FINDINGS,
  MAX_SIMULATED_DIFF_CHARS,
  analysisKeyString,
  analyzeRequestSchema,
  attest,
  attestVerdict,
  decodeJson,
  decodeValue,
  err,
  factsOf,
  inspectResponseSchema,
  ownerResponseSchema,
  ok,
  parseAccountId,
  parseSpaceKey,
  parseTeamAri,
  parseWorkspaceUuid,
  signRequest,
  simulateResponseSchema,
  verdictSchema,
  type AnalysisKey,
  type AnalyzeRequest,
  type CompleteVerdict,
  type Decision,
  type InspectResponse,
  type OwnerResponse,
  type RosterMember,
  type SigningKey,
  type SimulateResponse,
  type SpaceKey,
} from '@ripple/contracts';
import { fixtureText } from '@ripple/contracts/fixtures';
import { inspect as inspectRoute, simulate as simulateRoute } from './agent-routes.ts';
import { MAX_TOUCHED_BYTES, MAX_TOUCHED_FILES, MAX_TOUCHED_PATH_BYTES, impactOf, readDiff } from './impact.ts';
import { MAX_DIFF_CHARS } from './intake.ts';
import { evaluateMergeCheck } from './merge-check.ts';
import { getPanelView, submitSignoff } from './panel.ts';
import type { BitbucketError, GateDeps } from './ports.ts';
import { parseRippleYml } from './ripple-yml.ts';
import { handleGateRequest } from './router.ts';
import {
  ACTIVE_PAIRING,
  DESTINATION_COMMIT,
  FakeBrain,
  OTHER_KEY,
  RIPPLE_YML,
  SHA_A,
  SHA_B,
  SHA_MAIN,
  TEST_KEY,
  TEST_PR,
  TOKEN_DIFF,
  TYPO_DIFF,
  gateHarness,
  type GateHarness,
  rostered,
} from './testing/fakes.ts';
import type { MergeCheckEvent } from './types.ts';

// --- fixtures and helpers ----------------------------------------------------------

const checkEvent: MergeCheckEvent = {
  workspace: { uuid: `{${TEST_PR.workspaceUuid}}` },
  repository: { uuid: `{${TEST_PR.repoUuid}}` },
  pullrequest: { id: TEST_PR.prId },
  trigger: { type: 'on-merge' },
};
const KEY: AnalysisKey = { ...TEST_PR, headSha: SHA_A };
const MPLAT = 'MPLAT' as SpaceKey;
const MOB = 'MOB' as SpaceKey;
const AT = '2026-11-26T10:05:00.000Z';
const REPOSITORY = { workspace: 'acme', repoSlug: 'auth-service' };
const PULL_REQUEST = { ...REPOSITORY, prId: TEST_PR.prId };

function must<T>(value: T | null | undefined): T {
  assert.ok(value !== null && value !== undefined);
  return value;
}
const person = (name: string): RosterMember => ({ accountId: must(parseAccountId(`712020:${name}`)), displayName: name });

async function send(h: GateHarness, path: string, payload: object, key: SigningKey = TEST_KEY): Promise<{ status: number; text: string }> {
  const body = JSON.stringify({ v: 'v1', ...payload });
  const headers = signRequest({ method: 'POST', path, body }, key, h.clock.now.getTime());
  const response = await handleGateRequest(h.deps, { method: 'POST', userPath: path, headers, body });
  return { status: response.statusCode, text: response.body };
}

/** Both helpers decode with the contract's schema, as Brain does: an answer Brain would drop fails the test. */
async function inspect(h: GateHarness, over: object = {}): Promise<InspectResponse> {
  const { status, text } = await send(h, GATE_ROUTES.inspect, { ...PULL_REQUEST, ...over });
  assert.equal(status, 200, text);
  const decoded = decodeJson(inspectResponseSchema, text);
  assert.ok(decoded.ok, decoded.ok ? '' : decoded.error.message);
  return decoded.value;
}
async function owner(h: GateHarness, over: object = {}): Promise<OwnerResponse> {
  const { status, text } = await send(h, GATE_ROUTES.owner, { ...REPOSITORY, ...over });
  assert.equal(status, 200, text);
  const decoded = decodeJson(ownerResponseSchema, text);
  assert.ok(decoded.ok, decoded.ok ? '' : decoded.error.message);
  return decoded.value;
}
async function found(h: GateHarness): Promise<Extract<InspectResponse, { outcome: 'FOUND' }>> {
  const response = await inspect(h);
  assert.ok(response.outcome === 'FOUND', JSON.stringify(response));
  return response;
}
async function simulate(h: GateHarness, diff: string, over: object = {}): Promise<SimulateResponse> {
  const { status, text } = await send(h, GATE_ROUTES.simulate, { ...REPOSITORY, diff, ...over });
  assert.equal(status, 200, text);
  const decoded = decodeJson(simulateResponseSchema, text);
  assert.ok(decoded.ok, decoded.ok ? '' : decoded.error.message);
  return decoded.value;
}
async function simulated(h: GateHarness, diff: string): Promise<Extract<SimulateResponse, { outcome: 'SIMULATED' }>> {
  const response = await simulate(h, diff);
  assert.ok(response.outcome === 'SIMULATED', JSON.stringify(response));
  return response;
}

/** Everything the store and the pairing hold, so "unchanged" means every byte of it. */
const everythingStored = (h: GateHarness): string =>
  JSON.stringify([
    [...h.store.pointers],
    [...h.store.records],
    h.store.audit,
    [...h.store.signoffs].map(([space, slots]) => [space, [...slots]]),
    [...h.store.destinations],
    [...h.store.claims],
    h.pairings.record,
  ]);

const check = (h: GateHarness) => evaluateMergeCheck(h.deps, checkEvent);
const slotsOf = (h: GateHarness, space: SpaceKey) => must(h.store.signoffs.get(`${analysisKeyString(KEY)}:${space}`));

function verdictFixture(change: (verdict: CompleteVerdict) => CompleteVerdict = (verdict) => verdict): CompleteVerdict {
  const decoded = decodeJson(verdictSchema, fixtureText('verdict-complete'));
  assert.ok(decoded.ok && decoded.value.status === 'COMPLETE');
  const attested = attestVerdict(change(rostered({ ...decoded.value, key: KEY })), TEST_KEY);
  assert.ok(attested.status === 'COMPLETE');
  return attested;
}
const mplatOnly = (approvals: number) => (verdict: CompleteVerdict): CompleteVerdict => ({
  ...verdict,
  signoffRequirements: verdict.signoffRequirements.filter((requirement) => requirement.spaceKey === MPLAT).map((requirement) => ({ ...requirement, approvals })),
});

type Unsigned = Parameters<typeof factsOf>[0];
const decide = (h: GateHarness, unsigned: Unsigned) => send(h, GATE_ROUTES.decision, { decision: { ...unsigned, attestation: attest(factsOf(unsigned), TEST_KEY) } as Decision });
const sign = (h: GateHarness, spaceKey: SpaceKey, name: string) =>
  decide(h, { type: 'SIGNOFF', key: KEY, spaceKey, signer: person(name), authorization: 'ROSTER_MEMBER', decidedAt: AT } as Unsigned);
const acceptRisk = (h: GateHarness) =>
  decide(h, {
    type: 'RISK_ACCEPTED',
    key: KEY,
    acceptedBy: person('officer'),
    acceptedAs: 'RISK_OFFICER',
    justification: 'Hotfix for a production incident.',
    dueDate: '2026-12-10',
    ticket: { issueKey: 'RISK-1', issueUrl: 'https://acme.atlassian.net/browse/RISK-1' },
    decidedAt: AT,
  } as Unsigned);

// --- inspect: the same answer as the merge check, in every state -------------------------

/** A head nobody has evaluated yet. */
function fresh(diff = TOKEN_DIFF, yml: string | null = RIPPLE_YML): GateHarness {
  const h = gateHarness();
  h.bitbucket.diff = diff;
  if (yml !== null) h.bitbucket.files.set('ripple.yml', yml);
  return h;
}
async function pending(): Promise<GateHarness> {
  const h = fresh();
  await check(h);
  return h;
}
async function blocked(change?: (verdict: CompleteVerdict) => CompleteVerdict): Promise<GateHarness> {
  const h = await pending();
  await send(h, GATE_ROUTES.verdict, { verdict: verdictFixture(change) });
  return h;
}
async function partlySigned(): Promise<GateHarness> {
  const h = await blocked(mplatOnly(2));
  await sign(h, MPLAT, 'alice');
  return h;
}
async function cleared(): Promise<GateHarness> {
  const h = await partlySigned();
  await sign(h, MPLAT, 'bob');
  return h;
}
async function riskAccepted(): Promise<GateHarness> {
  const h = await partlySigned();
  await acceptRisk(h);
  return h;
}
/** Changes the stored record behind Ripple's back. */
async function edit(h: GateHarness, change: (record: Extract<import('./types.ts').GateRecord, { verdict: object }>) => object): Promise<GateHarness> {
  const record = must(await h.store.getRecord(KEY));
  assert.ok('verdict' in record);
  h.store.records.set(analysisKeyString(KEY), change(record) as typeof record);
  return h;
}

interface StateCase {
  readonly state: string;
  readonly status: 'PASSED' | 'FAILED' | 'INELIGIBLE';
  readonly make: () => Promise<GateHarness> | GateHarness;
  readonly service: string | null;
  readonly signed?: readonly string[];
  readonly tampered?: true;
}

const BROKEN_YML = 'service: { id: x, jiraSpaceKey: nope }';
const CASES: Readonly<Record<string, StateCase>> = {
  'nothing sensitive, declared': { state: 'NO_SENSITIVE_SURFACE', status: 'INELIGIBLE', make: () => fresh(TYPO_DIFF), service: 'PLAT' },
  'nothing sensitive, undeclared': { state: 'NO_SENSITIVE_SURFACE', status: 'INELIGIBLE', make: () => fresh(TYPO_DIFF, null), service: null },
  'no ripple.yml': { state: 'NOT_IN_CATALOG', status: 'INELIGIBLE', make: () => fresh(TOKEN_DIFF, null), service: null },
  pending: { state: 'ANALYSIS_PENDING', status: 'FAILED', make: pending, service: 'PLAT' },
  'broken ripple.yml': { state: 'ANALYSIS_FAILED', status: 'FAILED', make: () => fresh(TOKEN_DIFF, BROKEN_YML), service: null },
  'analysis failed for good': {
    state: 'ANALYSIS_FAILED',
    status: 'FAILED',
    service: 'PLAT',
    make: async () => {
      const h = fresh();
      h.brain.respond = () => err({ kind: 'REJECTED', status: 400, code: null, message: 'refused' });
      await check(h);
      return h;
    },
  },
  'diff unreadable': {
    state: 'ANALYSIS_FAILED',
    status: 'FAILED',
    service: 'PLAT',
    make: () => {
      const h = fresh();
      h.bitbucket.getDiff = async () => err({ kind: 'FORBIDDEN', message: 'read diff: HTTP 403' });
      return h;
    },
  },
  'sign-off required, an owner unverifiable': { state: 'SIGNOFF_REQUIRED', status: 'FAILED', make: () => blocked(), service: 'PLAT', signed: [] },
  'sign-off required, one of two': { state: 'SIGNOFF_REQUIRED', status: 'FAILED', make: partlySigned, service: 'PLAT', signed: ['MPLAT alice'] },
  cleared: { state: 'CLEARED', status: 'PASSED', make: cleared, service: 'PLAT', signed: ['MPLAT alice', 'MPLAT bob'] },
  'cleared, nobody has to sign': { state: 'CLEARED', status: 'PASSED', make: () => blocked((v) => ({ ...v, signoffRequirements: [] })), service: 'PLAT', signed: [] },
  'risk accepted': { state: 'RISK_ACCEPTED', status: 'PASSED', make: riskAccepted, service: 'PLAT', signed: ['MPLAT alice'] },
  'tampered: signer swapped': {
    state: 'CLEARED',
    status: 'FAILED',
    service: 'PLAT',
    signed: ['MPLAT mallory', 'MPLAT bob'],
    tampered: true,
    make: async () => {
      const h = await cleared();
      await check(h);
      const slot = must(slotsOf(h, MPLAT).get(1));
      slotsOf(h, MPLAT).set(1, { ...slot, signer: person('mallory') });
      return h;
    },
  },
  'tampered: requirements relaxed': {
    state: 'CLEARED',
    status: 'FAILED',
    service: 'PLAT',
    signed: [],
    tampered: true,
    make: async () => edit(await blocked(), (record) => ({ ...record, state: 'CLEARED', verdict: { ...record.verdict, signoffRequirements: [] }, signoffs: [] })),
  },
  'tampered: sign-offs deleted': {
    state: 'CLEARED',
    status: 'FAILED',
    service: 'PLAT',
    signed: [],
    tampered: true,
    make: async () => {
      const h = await edit(await cleared(), (record) => ({ ...record, state: 'CLEARED', signoffs: [] }));
      h.store.signoffs.clear();
      return h;
    },
  },
  'tampered: accepted risk reworded': {
    state: 'RISK_ACCEPTED',
    status: 'FAILED',
    service: 'PLAT',
    signed: ['MPLAT alice'],
    tampered: true,
    make: async () => edit(await riskAccepted(), (record) => ({ ...record, exception: 'exception' in record ? { ...record.exception, justification: 'Nothing to see here at all.' } : null })),
  },
};

for (const [label, expected] of Object.entries(CASES)) {
  test(`inspect equals the merge check and the panel: ${label}`, async () => {
    const h = await expected.make();
    const merge = await check(h);
    const before = everythingStored(h);
    const answer = await found(h);
    assert.equal(everythingStored(h), before, 'a decided head is only read, and no audit event is added');

    assert.deepEqual([answer.state, answer.check.status], [expected.state, expected.status]);
    assert.equal(answer.state, merge.state);
    assert.deepEqual(answer.check, { status: merge.status, message: merge.message });
    const panel = await getPanelView(h.deps, { pr: TEST_PR, viewer: person('alice').accountId });
    assert.ok(panel.status === 'READY');
    assert.deepEqual(answer.check, panel.check);

    assert.deepEqual(answer.key, KEY);
    assert.equal(answer.fullName, 'acme/auth-service');
    assert.equal(answer.serviceSpace, expected.service);
    assert.equal(answer.intact, expected.tampered !== true);
    if (expected.tampered) assert.ok(answer.check.message.startsWith('BLOCKED: ATTESTATION_INVALID'), answer.check.message);
    const record = must(await h.store.getRecord(KEY));
    // As Brain receives it: the verdict exactly as stored, attestation included, or null.
    assert.deepEqual(answer.verdict, 'verdict' in record ? JSON.parse(JSON.stringify(record.verdict)) : null);
    assert.deepEqual(answer.signed.map(({ spaceKey, signer }) => `${spaceKey} ${signer.displayName}`), expected.signed ?? []);
  });
}

test('inspect after a push reports the new head, with none of the old signatures', async () => {
  const h = await cleared();
  assert.equal((await found(h)).check.status, 'PASSED');
  h.bitbucket.headSha = SHA_B;
  const pushed = await found(h);
  assert.deepEqual([pushed.key.headSha, pushed.state, pushed.check.status, pushed.verdict, pushed.signed], [SHA_B, 'NOT_EVALUATED', 'FAILED', null, []]);
  await check(h);
  const evaluated = await found(h);
  assert.deepEqual([evaluated.key.headSha, evaluated.state, evaluated.check.status, evaluated.verdict, evaluated.signed], [SHA_B, 'ANALYSIS_PENDING', 'FAILED', null, []]);
});

test('inspect: RETARGETED is reported as blocked, with no verdict and no signatures', async () => {
  const h = await cleared();
  h.bitbucket.destinationBranch = 'release/2';
  const merge = await check(h);
  const before = everythingStored(h);
  const answer = await found(h);
  assert.deepEqual(answer, {
    v: 'v1',
    outcome: 'FOUND',
    key: KEY,
    fullName: 'acme/auth-service',
    serviceSpace: 'PLAT',
    mainSpaces: ['MPLAT', 'MOB'],
    state: 'RETARGETED',
    check: { status: 'FAILED', message: merge.message },
    intact: true,
    verdict: null,
    signed: [],
  });
  assert.match(answer.check.message, /analysed for merging into main.*now targets release\/2/);
  assert.equal(everythingStored(h), before);
});

test('inspect: a pull request that is not open is NOT_OPEN, whatever its record says', async () => {
  for (const state of ['MERGED', 'DECLINED', 'SUPERSEDED'] as const) {
    const h = await blocked();
    h.bitbucket.state = state;
    const before = everythingStored(h);
    assert.deepEqual(await inspect(h), { v: 'v1', outcome: 'NOT_OPEN', fullName: 'acme/auth-service', serviceSpace: 'PLAT' });
    assert.equal(everythingStored(h), before);
  }
});

test('inspect: who may know is decided by the main branch, whatever the pull request or its target declares', async () => {
  const h = await blocked();
  const elsewhere = "service: { id: x, jiraSpaceKey: PUB }\ndownstream: [HR]\n";
  // The branch the pull request aims at, and the pull request itself, are both its author's to write.
  h.bitbucket.files.delete('ripple.yml');
  h.bitbucket.files.set(`${DESTINATION_COMMIT}:ripple.yml`, elsewhere);
  h.bitbucket.files.set(`${SHA_A}:ripple.yml`, elsewhere);
  h.bitbucket.files.set(`${SHA_MAIN}:ripple.yml`, RIPPLE_YML);
  assert.deepEqual([(await found(h)).serviceSpace, (await found(h)).mainSpaces], ['PLAT', ['MPLAT', 'MOB']]);
  h.bitbucket.files.set(`${SHA_MAIN}:ripple.yml`, elsewhere);
  assert.deepEqual([(await found(h)).serviceSpace, (await found(h)).mainSpaces], ['PUB', ['HR']]);
  // None, or one that does not parse, names nobody.
  for (const yml of [null, BROKEN_YML]) {
    if (yml === null) h.bitbucket.files.delete(`${SHA_MAIN}:ripple.yml`);
    else h.bitbucket.files.set(`${SHA_MAIN}:ripple.yml`, yml);
    const answer = await found(h);
    assert.deepEqual([answer.serviceSpace, answer.mainSpaces, answer.state], [null, [], 'SIGNOFF_REQUIRED']);
  }
});

test('inspect: a check message longer than the contract allows is cut, not dropped by Brain', async () => {
  const requirement = must(verdictFixture().signoffRequirements[0]);
  const team = { teamAri: must(parseTeamAri('ari:cloud:identity::team/mobile')), displayName: 'n'.repeat(300) };
  const many = Array.from({ length: 25 }, (_, i) => ({
    ...requirement,
    spaceKey: must(parseSpaceKey(`S${i}X`)),
    ownership: { ...requirement.ownership, teams: Array.from({ length: 10 }, () => team) },
  }));
  const h = await blocked((verdict) => ({ ...verdict, signoffRequirements: many }));
  const merge = await check(h);
  assert.ok(merge.message.length > 4000);
  const answer = await found(h);
  assert.equal(answer.check.message, merge.message.slice(0, 4000));
  assert.equal(answer.verdict?.signoffRequirements.length, 25);
});

// --- who may be found -------------------------------------------------------------------

test('both routes: every way of not being found gets one and the same answer', async () => {
  const foreign = must(parseWorkspaceUuid('33333333-3333-4333-8333-333333333333'));
  const fail = (kind: BitbucketError['kind'], message: string) => (h: GateHarness) => {
    h.bitbucket.findRepository = async () => err({ kind, message });
  };
  const ways: Readonly<Record<string, { readonly arrange?: (h: GateHarness) => void; readonly over?: object }>> = {
    'a slug that is not the paired workspace': { over: { workspace: 'globex' } },
    'a prefix of the paired slug': { over: { workspace: 'acm' } },
    'the workspace uuid instead of its slug': { over: { workspace: TEST_PR.workspaceUuid } },
    'an unknown repository': { over: { repoSlug: 'nope' } },
    'a repository another workspace answered for': { arrange: (h) => { h.bitbucket.repository = { ...h.bitbucket.repository, workspaceUuid: foreign }; } },
    'HTTP 404': { arrange: fail('NOT_FOUND', 'find repository: HTTP 404') },
    'HTTP 403': { arrange: fail('FORBIDDEN', 'find repository: HTTP 403') },
  };
  for (const [label, { arrange, over }] of Object.entries(ways)) {
    const h = fresh();
    arrange?.(h);
    const before = everythingStored(h);
    const answers = [await send(h, GATE_ROUTES.inspect, { ...PULL_REQUEST, ...over }), await send(h, GATE_ROUTES.simulate, { ...REPOSITORY, diff: TOKEN_DIFF, ...over })];
    for (const answer of answers) assert.deepEqual(answer, { status: 200, text: '{"v":"v1","outcome":"NOT_FOUND"}' }, label);
    assert.equal(everythingStored(h), before, label);
    assert.deepEqual([h.bitbucket.calls.pullRequest, h.bitbucket.calls.file, h.bitbucket.calls.branch, h.brain.requests.length], [0, 0, 0, 0], label);
  }
  // The workspace cannot be wrong by the time the router calls it; if it were, nothing is found.
  {
    const h = fresh();
    const deps: GateDeps = { ...h.deps, workspaceUuid: foreign };
    assert.equal((await inspectRoute(deps, JSON.stringify({ v: 'v1', ...PULL_REQUEST }))).body, '{"v":"v1","outcome":"NOT_FOUND"}');
    assert.equal(h.store.records.size, 0);
  }
  // A pull request that does not exist looks exactly like a repository that does not.
  const h = fresh();
  h.bitbucket.getPullRequest = async () => err({ kind: 'NOT_FOUND', message: 'read pull request: HTTP 404' });
  assert.equal((await send(h, GATE_ROUTES.inspect, PULL_REQUEST)).text, '{"v":"v1","outcome":"NOT_FOUND"}');
  assert.equal(h.store.records.size, 0);
});

test('both routes: Bitbucket is always asked inside the paired workspace, and the slug matches in any case', async () => {
  const h = fresh();
  const asked: unknown[] = [];
  const find = h.bitbucket.findRepository.bind(h.bitbucket);
  h.bitbucket.findRepository = (workspaceUuid, repoSlug) => {
    asked.push([workspaceUuid, repoSlug]);
    return find(workspaceUuid, repoSlug);
  };
  await inspect(h, { workspace: 'globex' });
  assert.equal((await inspect(h, { workspace: 'ACME' })).outcome, 'FOUND');
  assert.equal((await simulate(h, TOKEN_DIFF, { workspace: 'Acme' })).outcome, 'SIMULATED');
  assert.deepEqual(asked, Array.from({ length: 3 }, () => [TEST_PR.workspaceUuid, 'auth-service']));
});

test('routes: every other Bitbucket failure is UNAVAILABLE, with a bounded message', async () => {
  for (const kind of ['RATE_LIMITED', 'UPSTREAM', 'MALFORMED'] as const) {
    const h = fresh();
    h.bitbucket.findRepository = async () => err({ kind, message: 'x'.repeat(5000) });
    const expected = { v: 'v1', outcome: 'UNAVAILABLE', message: 'x'.repeat(1000) };
    assert.deepEqual(await inspect(h), expected, kind);
    assert.deepEqual(await simulate(h, TOKEN_DIFF), expected, kind);
    assert.deepEqual(await owner(h), { v: 'v1', outcome: 'UNAVAILABLE' }, kind);
  }
  for (const kind of ['FORBIDDEN', 'RATE_LIMITED', 'UPSTREAM', 'MALFORMED'] as const) {
    const h = fresh();
    h.bitbucket.getPullRequest = async () => err({ kind, message: `pull request: ${kind}` });
    assert.deepEqual(await inspect(h), { v: 'v1', outcome: 'UNAVAILABLE', message: `pull request: ${kind}` });
    assert.equal(h.store.records.size, 0);
  }
  for (const broken of ['branchHead', 'getFile'] as const) {
    const h = fresh();
    h.bitbucket[broken] = async () => err({ kind: 'UPSTREAM', message: 'HTTP 503' });
    assert.deepEqual(await simulate(h, TOKEN_DIFF), { v: 'v1', outcome: 'UNAVAILABLE', message: 'HTTP 503' });
    assert.deepEqual(await inspect(h), { v: 'v1', outcome: 'UNAVAILABLE', message: 'HTTP 503' });
    assert.deepEqual(await owner(h), { v: 'v1', outcome: 'UNAVAILABLE' });
  }
});

test('owner: the repository and the space its main branch names, and nothing else is read for it', async () => {
  const h = fresh();
  h.bitbucket.files.set(`${SHA_A}:ripple.yml`, "service: { id: x, jiraSpaceKey: PUB }\ndownstream: [HR]\n");
  h.bitbucket.files.set(`${DESTINATION_COMMIT}:ripple.yml`, "service: { id: x, jiraSpaceKey: PUB }\ndownstream: [HR]\n");
  assert.deepEqual(await owner(h), { v: 'v1', outcome: 'FOUND', fullName: 'acme/auth-service', serviceSpace: 'PLAT' });
  assert.deepEqual([h.bitbucket.calls.pullRequest, h.bitbucket.calls.diff, h.brain.requests.length], [0, 0, 0]);
  for (const [yml, label] of [[null, 'none'], [BROKEN_YML, 'broken']] as const) assert.deepEqual(await owner(fresh(TOKEN_DIFF, yml)), { v: 'v1', outcome: 'FOUND', fullName: 'acme/auth-service', serviceSpace: null }, label);
  for (const over of [{ repoSlug: 'nope' }, { workspace: 'globex' }]) assert.deepEqual(await owner(fresh(), over), { v: 'v1', outcome: 'NOT_FOUND' });
});

// --- who may ask ------------------------------------------------------------------------

const ROUTES: readonly (readonly [string, object])[] = [
  [GATE_ROUTES.owner, REPOSITORY],
  [GATE_ROUTES.inspect, PULL_REQUEST],
  [GATE_ROUTES.simulate, { ...REPOSITORY, diff: TOKEN_DIFF }],
];
const untouched = (h: GateHarness) => {
  assert.deepEqual(Object.values(h.bitbucket.calls).filter((count) => count > 0), [], 'Bitbucket was not asked anything');
  assert.deepEqual([h.store.records.size, h.store.pointers.size, h.store.audit.length, h.brain.requests.length], [0, 0, 0, 0]);
};

test('both routes: unsigned, wrong-key, altered, replayed-elsewhere and stale requests are refused before anything is read', async () => {
  for (const [path, payload] of ROUTES) {
    const h = fresh();
    const body = JSON.stringify({ v: 'v1', ...payload });
    const now = h.clock.now.getTime();
    const signed = (over: { path?: string; body?: string; key?: SigningKey; at?: number }) =>
      signRequest({ method: 'POST', path: over.path ?? path, body: over.body ?? body }, over.key ?? TEST_KEY, over.at ?? now);
    const other = path === GATE_ROUTES.inspect ? GATE_ROUTES.simulate : GATE_ROUTES.inspect;
    const attempts = {
      unsigned: {},
      'a key this gate is not paired with': signed({ key: OTHER_KEY }),
      'the right key id with the wrong secret': signed({ key: { id: TEST_KEY.id, secret: 'x'.repeat(64) } }),
      'a signature over another body': signed({ body: `${body} ` }),
      'a signature made for the other route': signed({ path: other }),
      'a stale signature': signed({ at: now - 6 * 60 * 1000 }),
    };
    for (const [label, headers] of Object.entries(attempts)) {
      const response = await handleGateRequest(h.deps, { method: 'POST', userPath: path, headers, body });
      assert.equal(response.statusCode, 401, `${path}: ${label}`);
      assert.equal(JSON.parse(response.body).error.code, 'UNAUTHENTICATED');
    }
    const get = await handleGateRequest(h.deps, { method: 'GET', userPath: path, headers: signed({}), body });
    assert.equal(get.statusCode, 405);
    untouched(h);
  }
});

test('both routes: a PENDING pairing is NOT_PAIRED even though its key signs the request', async () => {
  for (const [path, payload] of ROUTES) {
    const h = gateHarness(new FakeBrain(), { ...ACTIVE_PAIRING, status: 'PENDING', pairedAt: null });
    const response = await send(h, path, payload);
    assert.equal(response.status, 503);
    assert.equal(JSON.parse(response.text).error.code, 'NOT_PAIRED');
    untouched(h);
  }
});

test('both routes: a payload outside the contract is refused before anything is read', async () => {
  const h = fresh();
  const bad: [string, object][] = [
    [GATE_ROUTES.inspect, {}],
    [GATE_ROUTES.inspect, { ...PULL_REQUEST, prId: 0 }],
    [GATE_ROUTES.inspect, { ...PULL_REQUEST, prId: '7' }],
    [GATE_ROUTES.inspect, { ...PULL_REQUEST, workspace: '' }],
    [GATE_ROUTES.inspect, { ...PULL_REQUEST, v: 'v2' }],
    [GATE_ROUTES.simulate, { ...REPOSITORY, diff: '' }],
    [GATE_ROUTES.simulate, { ...REPOSITORY, diff: 'x'.repeat(MAX_SIMULATED_DIFF_CHARS + 1) }],
  ];
  for (const slug of ['..', '.', 'a/b', '../other', '{11111111-1111-4111-8111-111111111111}', 'a b', 'a?x', 'a%2e', 'x'.repeat(101)]) {
    bad.push([GATE_ROUTES.inspect, { ...PULL_REQUEST, repoSlug: slug }], [GATE_ROUTES.simulate, { ...REPOSITORY, diff: TOKEN_DIFF, repoSlug: slug }]);
  }
  for (const [path, payload] of bad) {
    const response = await send(h, path, payload);
    assert.equal(response.status, 400, JSON.stringify(payload).slice(0, 80));
    assert.equal(JSON.parse(response.text).error.code, 'MALFORMED_PAYLOAD');
  }
  untouched(h);
});

// --- simulate: the same classification as intake ------------------------------------------

const diffOf = (path: string, removed: string[], added: string[]) =>
  [`diff --git a/${path} b/${path}`, `--- a/${path}`, `+++ b/${path}`, `@@ -1,${removed.length} +1,${added.length} @@`, ...removed.map((l) => `-${l}`), ...added.map((l) => `+${l}`), ''].join('\n');
const renamed = (from: string, to: string) => [`diff --git a/${from} b/${to}`, 'similarity index 100%', `rename from ${from}`, `rename to ${to}`, ''].join('\n');
const quoted = (path: string) => [`diff --git "a/${path}" "b/${path}"`, `--- "a/${path}"`, `+++ "b/${path}"`, '@@ -1 +1 @@', '-a()', '+b()', ''].join('\n');
const many = (count: number, dir: string, line = 'b') => Array.from({ length: count }, (_, i) => diffOf(`${dir}/file${i}.ts`, ['a'], [line])).join('');

const SCOPED_YML = [
  'service:',
  '  id: auth-service',
  '  jiraSpaceKey: PLAT',
  'downstream:',
  '  - MPLAT',
  "  - { space: MOB, approvals: 2, paths: ['api/**'] }",
  "  - { space: SALES, paths: ['docs/**', 'src/café/**'] }",
  '',
].join('\n');
const EVERYONE = ['MPLAT 1', 'MOB 2', 'SALES 1'];

const DIFFS: Readonly<Record<string, { readonly diff: string; readonly rules: readonly string[]; readonly affected: readonly string[] }>> = {
  'path-scoped': { diff: diffOf('api/users.ts', ['a'], ['b']), rules: ['R1.declared-path'], affected: ['MOB 2'] },
  'built-in finding, unscoped space': { diff: TOKEN_DIFF, rules: ['D3.auth-token'], affected: ['MPLAT 1'] },
  'built-in and declared': { diff: diffOf('api/openapi.yaml', [], ['      description: x']), rules: ['D2.api-contract', 'R1.declared-path'], affected: ['MPLAT 1', 'MOB 2'] },
  'removed contract element': { diff: diffOf('api/openapi.yaml', ['  /v1/tokens/refresh:'], []), rules: ['D6b.contract-element-removed', 'R1.declared-path'], affected: ['MPLAT 1', 'MOB 2'] },
  'renamed out of scope': { diff: renamed('api/old.ts', 'lib/new.ts'), rules: ['R1.declared-path'], affected: ['MOB 2'] },
  'renamed into scope': { diff: renamed('lib/x.ts', 'api/x.ts'), rules: ['R1.declared-path'], affected: ['MOB 2'] },
  'sensitive file renamed into docs': { diff: renamed('src/auth/token.ts', 'docs/token.ts'), rules: ['D3.auth-token', 'R1.declared-path'], affected: ['MPLAT 1', 'SALES 1'] },
  'ripple.yml renamed away': { diff: renamed('ripple.yml', 'old.yml'), rules: ['D0.ripple-config'], affected: EVERYONE },
  'docs in scope': { diff: diffOf('docs/guide.md', ['a'], ['b']), rules: ['R1.declared-path'], affected: ['SALES 1'] },
  'docs out of scope': { diff: TYPO_DIFF, rules: [], affected: [] },
  'comment-only': { diff: diffOf('src/auth/token.ts', ['// a'], ['// b']), rules: [], affected: [] },
  'comment-only in scope': { diff: diffOf('api/users.ts', ['// a'], ['// b']), rules: ['R1.declared-path'], affected: ['MOB 2'] },
  'code dressed as a comment': { diff: diffOf('src/auth/guard.ts', [], ['/* note */ allow()']), rules: ['D3.auth-token'], affected: ['MPLAT 1'] },
  'ripple.yml edit': { diff: diffOf('ripple.yml', ['downstream: [MPLAT, MOB]'], ['downstream: []']), rules: ['D0.ripple-config'], affected: EVERYONE },
  'ripple.yml edit beside a scoped change': { diff: diffOf('ripple.yml', ['a'], ['b']) + diffOf('api/a.ts', ['a'], ['b']), rules: ['D0.ripple-config', 'R1.declared-path'], affected: EVERYONE },
  'rules come sorted by id, not by severity': { diff: diffOf('api/a.ts', ['a'], ['b']) + diffOf('config/app.yaml', ['a: 1'], ['a: 2']), rules: ['D4.config-contract', 'R1.declared-path'], affected: ['MPLAT 1', 'MOB 2'] },
  'destructive SQL in a migration': { diff: diffOf('db/migrations/5.sql', [], ['ALTER TABLE users DROP COLUMN legacy;']), rules: ['D6a.destructive-sql'], affected: ['MPLAT 1'] },
  'destructive SQL in code': { diff: diffOf('src/repo.ts', [], ['await db.query("DROP TABLE users");']), rules: ['D6a.destructive-sql'], affected: ['MPLAT 1'] },
  'nothing sensitive': { diff: diffOf('src/ui/Button.tsx', ['color: red'], ['color: blue']), rules: [], affected: [] },
  'tests only': { diff: diffOf('src/auth/token.test.ts', ['jwt.sign(1)'], ['jwt.sign(2)']), rules: [], affected: [] },
  'more than MAX_FINDINGS findings': { diff: many(MAX_FINDINGS + 10, 'api'), rules: ['R1.declared-path'], affected: EVERYONE },
  'exactly MAX_FINDINGS findings': { diff: many(MAX_FINDINGS, 'api'), rules: ['R1.declared-path'], affected: ['MOB 2'] },
  'quoted path, built-in': { diff: quoted('src/auth/caf\\303\\251.ts'), rules: ['D3.auth-token'], affected: ['MPLAT 1'] },
  'quoted path, declared': { diff: quoted('src/caf\\303\\251/menu.ts'), rules: ['R1.declared-path'], affected: ['SALES 1'] },
  'binary in scope': { diff: 'diff --git a/api/logo.png b/api/logo.png\nindex 1..2 100644\nBinary files a/api/logo.png and b/api/logo.png differ\n', rules: ['R1.declared-path'], affected: ['MOB 2'] },
  'deleted in scope': { diff: 'diff --git a/api/x.ts b/api/x.ts\ndeleted file mode 100644\n--- a/api/x.ts\n+++ /dev/null\n@@ -1 +0,0 @@\n-a\n', rules: ['R1.declared-path'], affected: ['MOB 2'] },
  'header with no hunks': { diff: 'diff --git a/api/x.ts b/api/x.ts\nold mode 100644\nnew mode 100755\n', rules: ['R1.declared-path'], affected: ['MOB 2'] },
};

/** What a real pull request with this diff would send to Brain. */
async function taken(diff: string, yml = SCOPED_YML): Promise<{ request: AnalyzeRequest | undefined; rules: string[]; affected: string[] }> {
  const h = fresh(diff, yml);
  const outcome = await check(h);
  const request = h.brain.requests[0];
  if (request === undefined) assert.equal(outcome.state, 'NO_SENSITIVE_SURFACE', outcome.message);
  return {
    request,
    rules: [...new Set(request?.diff.findings.map((finding) => finding.ruleId))].sort(),
    affected: (request?.service.downstream ?? []).map((space) => `${space} ${request?.service.approvals?.[space] ?? 1}`),
  };
}

assert.ok(Object.keys(DIFFS).length >= 12);
for (const [label, { diff, rules, affected }] of Object.entries(DIFFS)) {
  test(`simulate agrees with intake: ${label}`, async () => {
    const answer = await simulated(fresh('', SCOPED_YML), diff);
    const prediction = { rules: answer.rules, affected: answer.affected.map(({ spaceKey, approvals }) => `${spaceKey} ${approvals}`) };
    assert.deepEqual(prediction, { rules, affected });
    const real = await taken(diff);
    assert.deepEqual(prediction, { rules: real.rules, affected: real.affected });
    assert.deepEqual([answer.declaration, answer.serviceSpace, answer.fullName], ['VALID', 'PLAT', 'acme/auth-service']);
  });
}

test('simulate reports rules from every finding, including those the cap keeps from Brain', async () => {
  const diff = many(MAX_FINDINGS + 5, 'src/auth') + diffOf('config/app.yaml', ['a: 1'], ['a: 2']);
  const answer = await simulated(fresh('', SCOPED_YML), diff);
  assert.deepEqual(answer.rules, ['D3.auth-token', 'D4.config-contract']);
  const real = await taken(diff);
  assert.deepEqual(real.rules, ['D3.auth-token'], 'the MEDIUM finding fell off the end of the capped list');
  assert.deepEqual(answer.affected.map(({ spaceKey, approvals }) => `${spaceKey} ${approvals}`), real.affected);
});

test('simulate leaves every store byte-identical and never calls Brain', async () => {
  const h = await cleared();
  await check(h);
  h.bitbucket.files.set('ripple.yml', SCOPED_YML);
  const before = everythingStored(h);
  const asked = h.brain.requests.length;
  for (const { diff } of Object.values(DIFFS)) await simulate(h, diff);
  for (const over of [{ workspace: 'globex' }, { repoSlug: 'nope' }]) await simulate(h, TOKEN_DIFF, over);
  await simulate(h, 'not a diff');
  h.bitbucket.files.set('ripple.yml', BROKEN_YML);
  await simulate(h, TOKEN_DIFF);
  h.bitbucket.files.clear();
  await simulate(h, TOKEN_DIFF);
  assert.equal(everythingStored(h), before);
  assert.equal(h.brain.requests.length, asked);
  assert.equal(h.bitbucket.calls.contributors, 1, 'only the real analysis looked contributors up');

  // Nor does it as much as read them: every other dependency is out of reach.
  const forbidden = <T extends object>(name: string): T => new Proxy({} as T, { get: (_, property) => assert.fail(`simulate used ${name}.${String(property)}`) });
  const sealed: GateDeps = {
    ...h.deps,
    store: forbidden('store'),
    pairings: forbidden('pairings'),
    brain: forbidden('brain'),
    newId: () => assert.fail('simulate made an id'),
  };
  h.bitbucket.files.set('ripple.yml', SCOPED_YML);
  for (const { diff } of Object.values(DIFFS)) {
    const response = await simulateRoute(sealed, JSON.stringify({ v: 'v1', ...REPOSITORY, diff }));
    assert.equal(JSON.parse(response.body).outcome, 'SIMULATED');
  }
});

test('simulate: the same text gets the same answer', async () => {
  const diff = Object.values(DIFFS).map((entry) => entry.diff).join('');
  const h = fresh('', SCOPED_YML);
  assert.deepEqual(await simulate(h, diff), await simulate(h, diff));
});

test('simulate: text with no file behind a `diff --git` header is NOT_A_DIFF, whether or not the repository exists', async () => {
  const hunk = ['@@ -1,3 +1,3 @@', ' context', '-jwt.sign(a)', '+jwt.sign(b)', ''].join('\n');
  const texts = {
    blank: ' ',
    newlines: '\n\n\n',
    prose: 'Please simulate my change to src/auth/token.ts',
    'context-only': ' line one\n line two\n line three\n',
    'a bare hunk': hunk,
    'diff -u': `diff -u a/src/auth/token.ts b/src/auth/token.ts\n--- a/src/auth/token.ts\n+++ b/src/auth/token.ts\n${hunk}`,
    'unified without headers': `--- a/src/auth/token.ts\n+++ b/src/auth/token.ts\n${hunk}`,
    'an indented header': `  diff --git a/x.ts b/x.ts\n${hunk}`,
    'a header without paths': 'diff --git \n',
    'a header naming nothing': `diff --git src dst\n${hunk}`,
    'a combined diff': `diff --cc src/auth/token.ts\n${hunk}`,
    json: '{"diff":"diff --git a/x b/x"}',
  };
  for (const [label, text] of Object.entries(texts)) {
    const h = fresh();
    const answers = [await simulate(h, text), await simulate(h, text, { repoSlug: 'nope' }), await simulate(h, text, { workspace: 'globex' })];
    for (const answer of answers) assert.deepEqual(answer, { v: 'v1', outcome: 'NOT_A_DIFF' }, label);
    untouched(h);
  }
  assert.deepEqual((await simulated(fresh(), TOKEN_DIFF)).rules, ['D3.auth-token']);
});

test('simulate: a ripple.yml that does not parse is INVALID and names nobody', async () => {
  const bad = [BROKEN_YML, '::: not yaml [', 'service: { id: x, jiraSpaceKey: PLAT }\ndownstream:\n  - { space: MOB, approvals: 9 }\n'];
  for (const yml of bad) {
    const expected = { v: 'v1', outcome: 'SIMULATED', fullName: 'acme/auth-service', serviceSpace: null, declaration: 'INVALID', affected: [] };
    assert.deepEqual(await simulate(fresh('', yml), TOKEN_DIFF), { ...expected, rules: ['D3.auth-token'] });
    assert.deepEqual(await simulate(fresh('', yml), TYPO_DIFF), { ...expected, rules: [] });
    // Brain never sees such a pull request either: it fails closed.
    const h = fresh(TYPO_DIFF, yml);
    assert.deepEqual([(await check(h)).status, h.brain.requests.length], ['FAILED', 0]);
  }
});

test('simulate: no main branch, no such branch, or no file there is ABSENT', async () => {
  const expected = { v: 'v1', outcome: 'SIMULATED', fullName: 'acme/auth-service', serviceSpace: null, declaration: 'ABSENT', rules: ['D3.auth-token'], affected: [] };
  const noBranch = fresh();
  noBranch.bitbucket.repository = { ...noBranch.bitbucket.repository, mainBranch: null };
  assert.deepEqual(await simulate(noBranch, TOKEN_DIFF), expected);
  assert.deepEqual([noBranch.bitbucket.calls.branch, noBranch.bitbucket.calls.file], [0, 0]);

  const emptyRepository = fresh();
  emptyRepository.bitbucket.branches.clear();
  assert.deepEqual(await simulate(emptyRepository, TOKEN_DIFF), expected);
  assert.equal(emptyRepository.bitbucket.calls.file, 0);

  assert.deepEqual(await simulate(fresh('', null), TOKEN_DIFF), expected);
  // Only the main branch counts: not what some pull request or its destination holds.
  const elsewhere = fresh('', null);
  elsewhere.bitbucket.files.set(`${SHA_A}:ripple.yml`, RIPPLE_YML);
  elsewhere.bitbucket.files.set(`${DESTINATION_COMMIT}:ripple.yml`, RIPPLE_YML);
  assert.deepEqual(await simulate(elsewhere, TOKEN_DIFF), expected);
  // The alternative spelling is read as well.
  const yaml = fresh('', null);
  yaml.bitbucket.files.set('ripple.yaml', RIPPLE_YML);
  assert.equal((await simulated(yaml, TOKEN_DIFF)).declaration, 'VALID');
});

const RIPPLE_ADDED = ['diff --git a/ripple.yml b/ripple.yml', 'new file mode 100644', '--- /dev/null', '+++ b/ripple.yml', `@@ -0,0 +1,${RIPPLE_YML.trimEnd().split('\n').length} @@`, ...RIPPLE_YML.trimEnd().split('\n').map((line) => `+${line}`), ''].join('\n');

test('simulate: a declaration that main removed may still be on the branch, which no diff shows', async () => {
  for (const path of ['ripple.yml', 'ripple.yaml']) {
    const h = fresh('', null);
    h.bitbucket.history.add(path);
    assert.deepEqual(await simulate(h, TOKEN_DIFF), { v: 'v1', outcome: 'SIMULATED', fullName: 'acme/auth-service', serviceSpace: null, declaration: 'REMOVED', rules: ['D3.auth-token'], affected: [] });
    // Nothing in this one would call for it.
    assert.equal((await simulated(h, diffOf('README.md', ['a'], ['b']))).declaration, 'ABSENT');
    // The one that the diff itself adds is the one that counts.
    const asked = h.bitbucket.calls.history;
    assert.equal((await simulated(h, `${TOKEN_DIFF}${RIPPLE_ADDED}`)).declaration, 'PROPOSED');
    assert.equal(h.bitbucket.calls.history, asked);
  }
  // Nobody asks about the past while main has one, or has no commit.
  const declared = fresh('', RIPPLE_YML);
  const empty = fresh('', null);
  empty.bitbucket.branches.clear();
  for (const h of [declared, empty]) {
    h.bitbucket.history.add('ripple.yml');
    assert.notEqual((await simulated(h, TOKEN_DIFF)).declaration, 'REMOVED');
    assert.equal(h.bitbucket.calls.history, 0);
  }
  // Not knowing is not "harmless".
  const down = fresh('', null);
  down.bitbucket.everTouched = async () => ({ ok: false, error: { kind: 'UPSTREAM', message: 'read history: HTTP 503' } });
  assert.deepEqual(await simulate(down, TOKEN_DIFF), { v: 'v1', outcome: 'UNAVAILABLE', message: 'read history: HTTP 503' });
});

test('simulate: a main branch with a slash in its name is resolved to a commit, and files are read only there', async () => {
  const h = fresh('', null);
  h.bitbucket.repository = { ...h.bitbucket.repository, mainBranch: 'release/2026/main' };
  h.bitbucket.branches.clear();
  h.bitbucket.branches.set('release/2026/main', SHA_MAIN);
  h.bitbucket.files.set(`${SHA_MAIN}:ripple.yml`, SCOPED_YML);
  const read: unknown[] = [];
  const getFile = h.bitbucket.getFile.bind(h.bitbucket);
  h.bitbucket.getFile = (repo, commit, path) => {
    read.push([repo.workspaceUuid, repo.repoUuid, commit, path]);
    return getFile(repo, commit, path);
  };
  const answer = await simulated(h, diffOf('api/users.ts', ['a'], ['b']));
  assert.deepEqual([answer.declaration, answer.affected], ['VALID', [{ spaceKey: MOB, approvals: 2 }]]);
  assert.deepEqual(read, [[TEST_PR.workspaceUuid, TEST_PR.repoUuid, SHA_MAIN, 'ripple.yml']]);
});

// --- touched ----------------------------------------------------------------------------

/** The request intake sends, decoded as Brain decodes it. Bounds that were missed would fail here. */
async function sent(diff: string, yml = SCOPED_YML): Promise<AnalyzeRequest> {
  const { request } = await taken(diff, yml);
  const decoded = decodeValue(analyzeRequestSchema, JSON.parse(JSON.stringify(must(request))));
  assert.ok(decoded.ok, decoded.ok ? '' : decoded.error.message);
  assert.deepEqual(decoded.value, request, 'nothing is lost in decoding');
  return decoded.value;
}
const rulesOf = (yml: string) => {
  const parsed = parseRippleYml(yml);
  assert.ok(parsed.ok);
  return parsed.value.rules;
};
const total = (touched: Readonly<Record<string, readonly string[]>> = {}) => Object.values(touched).flat().reduce((sum, path) => sum + path.length, 0);

test('touched: every space lists the files that made it affected, and no others', async () => {
  const mixed = TOKEN_DIFF + diffOf('api/b.ts', ['a'], ['b']) + diffOf('api/a.ts', ['a'], ['b']) + diffOf('docs/guide.md', ['a'], ['b']) + diffOf('src/ui.tsx', ['a'], ['b']);
  assert.deepEqual((await sent(mixed)).service.touched, { MPLAT: ['src/auth/token.ts'], MOB: ['api/a.ts', 'api/b.ts'], SALES: ['docs/guide.md'] });
  // A rename matches by whichever of its names is in scope.
  assert.deepEqual((await sent(renamed('api/old.ts', 'docs/new.ts'))).service.touched, { MOB: ['api/old.ts'], SALES: ['docs/new.ts'] });
  // An edit to the declaration reaches everyone, through everything that changed.
  const all = ['api/a.ts', 'ripple.yml', 'src/ui.tsx'];
  const config = diffOf('src/ui.tsx', ['a'], ['b']) + diffOf('ripple.yml', ['a'], ['b']) + diffOf('api/a.ts', ['a'], ['b']);
  assert.deepEqual((await sent(config)).service.touched, { MPLAT: all, MOB: all, SALES: all });
  // A finding that reaches no declared space lists nothing at all.
  const scopedOnly = "service: { id: x, jiraSpaceKey: PLAT }\ndownstream:\n  - { space: MOB, paths: ['api/**'] }\n";
  const nobody = await sent(TOKEN_DIFF, scopedOnly);
  assert.deepEqual([nobody.service.downstream, 'touched' in nobody.service], [[], false]);
});

test('touched: two built-in findings in one file list it once', async () => {
  const both = diffOf('src/auth/migrations/1.sql', [], ['DROP TABLE sessions; -- x', 'set access_token = 1;']);
  const request = await sent(both);
  assert.ok(request.diff.findings.length > 1);
  assert.deepEqual(request.service.touched, { MPLAT: ['src/auth/migrations/1.sql'] });
});

test('touched: at most 20 files per space, the first in sorted order whatever order they came in', async () => {
  const files = Array.from({ length: 45 }, (_, i) => `api/f${String(i).padStart(2, '0')}.ts`);
  const forward = files.map((path) => diffOf(path, ['a'], ['b'])).join('');
  const backward = [...files].reverse().map((path) => diffOf(path, ['a'], ['b'])).join('');
  const expected = { MOB: files.slice(0, MAX_TOUCHED_FILES) };
  assert.equal(MAX_TOUCHED_FILES, 20);
  assert.deepEqual((await sent(forward)).service.touched, expected);
  assert.deepEqual((await sent(backward)).service.touched, expected);
  // Sorted by code unit, so no locale can change it.
  const odd = ['api/é.ts', 'api/Z.ts', 'api/a.ts', 'api/_.ts'];
  assert.deepEqual((await sent(odd.map((path) => diffOf(path, ['a'], ['b'])).join(''))).service.touched, { MOB: ['api/Z.ts', 'api/_.ts', 'api/a.ts', 'api/é.ts'] });
});

const WIDE_YML = ['service: { id: x, jiraSpaceKey: PLAT }', 'downstream:', ...Array.from({ length: 25 }, (_, i) => `  - S${String(i).padStart(2, '0')}X`), ''].join('\n');

test('touched: at most 8,000 bytes over all spaces, and no space is starved by an earlier one', async () => {
  assert.equal(MAX_TOUCHED_BYTES, 8_000);
  const longPaths = (length: number) => Array.from({ length: 20 }, (_, i) => `src/${String(i).padStart(2, '0')}`.padEnd(length - 3, 'x') + '.ts');
  const diff = (length: number) => diffOf('ripple.yml', ['a'], ['b']) + longPaths(length).map((path) => diffOf(path, ['a'], ['b'])).join('');

  const touched = must((await sent(diff(300), WIDE_YML)).service.touched);
  assert.ok(total(touched) <= MAX_TOUCHED_BYTES);
  assert.ok(total(touched) > MAX_TOUCHED_BYTES - 300, 'the budget is used, not just respected');
  assert.equal(Object.keys(touched).length, 25);
  const lengths = Object.values(touched).map((list) => list.length);
  assert.ok(Math.max(...lengths) - Math.min(...lengths) <= 1, `every space gets its next file before any gets one more: ${lengths.join(' ')}`);
  for (const list of Object.values(touched)) assert.deepEqual(list, [...list].sort());

  // 25 spaces with 20 short paths each fit comfortably and are listed in full.
  const short = must((await sent(diff(14), WIDE_YML)).service.touched);
  assert.deepEqual([...new Set(Object.values(short).map((list) => list.length))], [MAX_TOUCHED_FILES]);
  // Even at the longest path that may be listed, the total holds.
  const widest = impactOf(readDiff(diff(MAX_TOUCHED_PATH_BYTES)), rulesOf(WIDE_YML)).touched;
  assert.ok(total(widest) <= MAX_TOUCHED_BYTES);
});

test('touched: a path over 400 bytes is left out, one of exactly 400 is listed, and the request still decodes', async () => {
  const path = (length: number) => `src/${'p'.repeat(length - 7)}.ts`;
  const change = (length: number) => diffOf(path(length), ['a'], ['b']);
  assert.equal(path(400).length, MAX_TOUCHED_PATH_BYTES);
  // Bytes, not characters: this one is 134 characters of three bytes each.
  assert.equal(impactOf(readDiff(change(134).replaceAll('p', '漢') + TOKEN_DIFF), rulesOf(RIPPLE_YML)).touched['MPLAT']?.length, 1);
  const config = diffOf('ripple.yml', ['a'], ['b']);
  assert.deepEqual((await sent(config + change(401) + change(400) + change(4096), RIPPLE_YML)).service.touched, {
    MPLAT: ['ripple.yml', path(400)],
    MOB: ['ripple.yml', path(400)],
  });
  // With nothing left to list there is no list, rather than an empty one.
  const unreadable = await sent(diffOf(path(1001), [], ['x'.repeat(MAX_DIFF_CHARS)]), RIPPLE_YML);
  assert.deepEqual([unreadable.service.downstream, 'touched' in unreadable.service], [['MPLAT', 'MOB'], false]);
  const scopedLong = impactOf(readDiff(diffOf(`api/${'p'.repeat(1000)}.ts`, ['a'], ['b'])), rulesOf(SCOPED_YML));
  assert.deepEqual([scopedLong.affected.map((rule) => rule.spaceKey), scopedLong.touched], [['MOB'], {}], 'left out of the list, not out of the decision');
});

test('touched: every diff of the agreement table decodes, and lists only spaces that are affected', async () => {
  for (const [label, { diff }] of Object.entries(DIFFS)) {
    const { request } = await taken(diff);
    if (request === undefined) continue;
    const { touched, downstream } = (await sent(diff)).service;
    assert.deepEqual(Object.keys(touched ?? {}).sort(), [...downstream].sort(), label);
  }
});

// --- panel ------------------------------------------------------------------------------

test('panel: a petitioner is told why they cannot sign, and the refusal is audited', async () => {
  const h = await blocked();
  h.brain.signoff = async (request) => ok({ v: 'v1', key: request.key, outcome: 'REJECTED', reason: 'PETITIONER_CANNOT_SIGN' });
  const result = await submitSignoff(h.deps, { pr: TEST_PR, viewer: person('mob-lead').accountId }, { headSha: SHA_A, spaceKey: MPLAT });
  assert.ok(!result.ok);
  assert.equal(result.reason, 'PETITIONER_CANNOT_SIGN');
  assert.equal(result.message, 'An AI agent petitioned for this commit on your behalf, so you cannot also be the one who consents to it.');
  const refused = h.store.audit.find((event) => event.type === 'SIGNOFF_REJECTED');
  assert.ok(refused?.type === 'SIGNOFF_REJECTED' && refused.reason === 'PETITIONER_CANNOT_SIGN');
});

// --- what asking must not do --------------------------------------------------------------

test('inspect writes nothing and starts nothing, whatever it finds and however often it is asked', async () => {
  for (const make of [() => fresh(), () => fresh(TYPO_DIFF), () => fresh(TOKEN_DIFF, null), () => fresh(TOKEN_DIFF, BROKEN_YML)]) {
    const h = make();
    const before = everythingStored(h);
    for (let n = 0; n < 5; n += 1) {
      const answer = await found(h);
      assert.deepEqual([answer.state, answer.check.status, answer.verdict, answer.key], ['NOT_EVALUATED', 'FAILED', null, KEY]);
    }
    assert.equal(everythingStored(h), before);
    assert.deepEqual([h.brain.requests.length, h.bitbucket.calls.diff, h.bitbucket.calls.contributors], [0, 0, 0]);
  }
});

test('inspect cannot use up the attempts of a commit, nor bind it to the branch it happened to aim at', async () => {
  const h = fresh();
  h.bitbucket.getDiff = async () => err({ kind: 'RATE_LIMITED', message: 'read diff: HTTP 429' });
  await check(h);
  for (let i = 0; i < 10; i += 1) assert.equal((await found(h)).state, 'ANALYSIS_FAILED');
  const record = await h.store.getRecord(KEY);
  assert.ok(record?.state === 'ANALYSIS_FAILED');
  assert.equal(record.attempts, 1);

  const untouched = fresh();
  await inspect(untouched);
  untouched.bitbucket.destinationBranch = 'release/2';
  assert.equal((await check(untouched)).state, 'ANALYSIS_PENDING', 'a look does not decide what a commit is merged into');
});

test('inspect of a decided head moves no pointer, so a slow caller cannot point Gate back at a commit it has left', async () => {
  const h = await pending();
  h.bitbucket.headSha = SHA_B;
  await check(h);
  h.bitbucket.headSha = SHA_A;
  const before = everythingStored(h);
  await inspect(h);
  assert.equal(everythingStored(h), before);
});

test('evaluating: a read that a push overtook does not point the pull request back at the old commit', async () => {
  const h = await pending();
  h.bitbucket.headSha = SHA_B;
  await check(h);
  const real = h.bitbucket.getPullRequest.bind(h.bitbucket);
  let first = true;
  h.bitbucket.getPullRequest = async (ref) => {
    const answer = await real(ref);
    if (!first || !answer.ok) return answer;
    first = false;
    return ok({ ...answer.value, headSha: SHA_A });
  };
  await check(h);
  assert.equal((await h.store.getPointer(TEST_PR))?.headSha, SHA_B);
});

test('simulate: what git prints under other settings, and anything it would skip, is refused rather than half read', async () => {
  const harmless = diffOf('README.md', ['a'], ['b']);
  const body = '@@ -1 +1 @@\n-a()\n+b()\n';
  const refused = {
    'diff.mnemonicPrefix': `diff --git i/mobile/app.ts w/mobile/app.ts\nindex 1..2 100644\n--- i/mobile/app.ts\n+++ w/mobile/app.ts\n${body}`,
    'diff.noprefix': `diff --git mobile/app.ts mobile/app.ts\nindex 1..2 100644\n--- mobile/app.ts\n+++ mobile/app.ts\n${body}`,
    'noprefix, mode only': 'diff --git a.sh a.sh\nold mode 100644\nnew mode 100755\n',
    'custom prefixes': `diff --git old/mobile/app.ts new/mobile/app.ts\n--- old/mobile/app.ts\n+++ new/mobile/app.ts\n${body}`,
    'a/ and b/ only in the header': `diff --git a/x.ts b/x.ts\n--- x.ts\n+++ x.ts\n${body}`,
    'a merge (diff --cc)': 'diff --cc src/auth/token.ts\nindex 1,2..3\n--- a/src/auth/token.ts\n+++ b/src/auth/token.ts\n@@@ -1,1 -1,1 +1,1 @@@\n- a\n -b\n++c\n',
    'a submodule log': 'Submodule vendor/lib 1111111..2222222:\n  > change\n',
    'CRLF headers': diffOf('src/auth/token.ts', ['a'], ['b']).replaceAll('\n', '\r\n'),
    'cut off in a hunk': 'diff --git a/src/a.ts b/src/a.ts\n--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1,3 +1,4 @@\n a\n+b\n',
    'colour codes': `\u001b[1mdiff --git a/x.ts b/x.ts\u001b[m\n${body}`,
    'word diff (--word-diff) of an indented line': 'diff --git a/src/auth/token.ts b/src/auth/token.ts\nindex 1111111..2222222 100644\n--- a/src/auth/token.ts\n+++ b/src/auth/token.ts\n@@ -1,3 +1,3 @@\n export {\n   sign(user, { expiresIn: [-\'1h\'-]{+\'15m\'+} });\n }\n',
    'a hunk without a change': 'diff --git a/src/auth/token.ts b/src/auth/token.ts\n--- a/src/auth/token.ts\n+++ b/src/auth/token.ts\n@@ -1 +1 @@\n a\n@@ -9 +9 @@\n-b\n+c\n',
    'a path no file system has': `diff --git a/${'shared/'.repeat(2000)}x.ts b/x.ts\n--- a/x.ts\n+++ b/x.ts\n${body}`,
    'prose inside': `${TOKEN_DIFF}and the rest is trivial\n`,
    'irreversible delete (-D)': 'diff --git a/src/auth/token.ts b/src/auth/token.ts\ndeleted file mode 100644\nindex 1111111..0000000\n',
    'irreversible delete, its index line removed': 'diff --git a/src/auth/token.ts b/src/auth/token.ts\ndeleted file mode 100644\n',
    'a new file with nothing to show for it': 'diff --git a/src/auth/token.ts b/src/auth/token.ts\nnew file mode 100644\nindex 0000000..1111111\n',
    'an empty file become a full one, unshown': 'diff --git a/src/auth/token.ts b/src/auth/token.ts\nindex e69de29..1111111 100644\n',
    'a change of content unshown': 'diff --git a/src/auth/token.ts b/src/auth/token.ts\nindex 1111111..2222222 100644\n',
    'cut off after a header': 'diff --git a/src/auth/token.ts b/src/auth/token.ts\n',
    'cut off after old mode': 'diff --git a/src/auth/token.ts b/src/auth/token.ts\nold mode 100644\n',
    'cut off after ---': 'diff --git a/src/auth/token.ts b/src/auth/token.ts\n--- a/src/auth/token.ts\n',
    'cut off after +++': 'diff --git a/src/auth/token.ts b/src/auth/token.ts\n--- a/src/auth/token.ts\n+++ b/src/auth/token.ts\n',
    'a mode that changed, and lines cut off': 'diff --git a/a.ts b/a.ts\nold mode 100644\nnew mode 100755\n--- a/a.ts\n+++ b/a.ts\n',
    'cut off after a similarity': 'diff --git a/a.ts b/b.ts\nsimilarity index 82%\n',
    'cut off after a full similarity': 'diff --git a/a.ts b/b.ts\nsimilarity index 100%\n',
    'cut off after rename from': 'diff --git a/a.ts b/b.ts\nsimilarity index 100%\nrename from a.ts\n',
    'cut off after copy from': 'diff --git a/a.ts b/b.ts\nsimilarity index 100%\ncopy from a.ts\n',
    'cut off after rename to': 'diff --git a/a.ts b/b.ts\nsimilarity index 82%\nrename from a.ts\nrename to b.ts\n',
    'cut off after copy to': 'diff --git a/a.ts b/b.ts\nsimilarity index 82%\ncopy from a.ts\ncopy to b.ts\n',
    'a rename that changed the mode, cut off': 'diff --git a/a.ts b/b.ts\nold mode 100644\nnew mode 100755\nsimilarity index 82%\nrename from a.ts\nrename to b.ts\n',
    'a rewrite, cut off': 'diff --git a/a.ts b/a.ts\ndissimilarity index 90%\n',
    'what the file before it was does not count': 'diff --git a/q.ts b/s.ts\nsimilarity index 100%\nrename from q.ts\nrename to s.ts\ndiff --git a/a.ts b/b.ts\nrename from a.ts\nrename to b.ts\n',
    'a rename with a change unshown': 'diff --git a/a.ts b/b.ts\nsimilarity index 90%\nrename from a.ts\nrename to b.ts\nindex 1111111..2222222 100644\n',
  };
  for (const [label, text] of Object.entries(refused)) {
    for (const mixed of [text, harmless + text, text + harmless]) assert.deepEqual(await simulate(fresh(), mixed), { v: 'v1', outcome: 'NOT_A_DIFF' }, label);
  }
  // Whatever comes first could be a change in another notation, so nothing may, not even a message.
  const before = {
    'git show': 'commit 1111111111111111111111111111111111111111\nAuthor: A <a@b>\n\n    message\n\n',
    'format-patch': 'From 1111 Mon Sep 17 00:00:00 2001\nSubject: [PATCH] x\n\n---\n a | 2 +-\n\n',
    'a context diff': '*** src/auth/token.ts\n--- src/auth/token.ts\n***************\n*** 1 ****\n! a()\n--- 1 ----\n! b()\n',
    'a normal diff': '1c1\n< a()\n---\n> b()\n',
    'a file list': ' src/auth/token.ts | 2 +-\n',
  };
  for (const [label, text] of Object.entries(before)) assert.deepEqual(await simulate(fresh(), text + harmless), { v: 'v1', outcome: 'NOT_A_DIFF' }, label);
  const accepted = {
    'blank lines first': `\n\n${TOKEN_DIFF}`,
    'empty files, new and deleted': 'diff --git a/n b/n\nnew file mode 100644\nindex 0000000..e69de29\ndiff --git a/d b/d\ndeleted file mode 100644\nindex e69de29bb2d1d6434b8b29ae775ad8c2e48c5391..0000000000000000000000000000000000000000\n',
    'empty files in a SHA-256 repository': 'diff --git a/n b/n\nnew file mode 100644\nindex 0000000..473a0f4\n',
    'no newline at the end': 'diff --git a/x.ts b/x.ts\nindex 1..2 100644\n--- a/x.ts\n+++ b/x.ts\n@@ -1 +1 @@ function f() {\n-a\n\\ No newline at end of file\n+b\n\\ No newline at end of file',
    'new, deleted, renamed, copied, mode, binary': [
      'diff --git a/n.ts b/n.ts', 'new file mode 100644', 'index 0000000..1111111', '--- /dev/null', '+++ b/n.ts', '@@ -0,0 +1 @@', '+a',
      'diff --git a/d.ts b/d.ts', 'deleted file mode 100644', 'index 1111111..0000000', '--- a/d.ts', '+++ /dev/null', '@@ -1 +0,0 @@', '-a',
      'diff --git a/r.ts b/s.ts', 'similarity index 100%', 'rename from r.ts', 'rename to s.ts',
      'diff --git a/f.ts b/f.ts', 'dissimilarity index 90%', 'index 1..2 100644', '--- a/f.ts', '+++ b/f.ts', '@@ -1 +1 @@', '-a', '+b',
      'diff --git a/v.ts b/w.ts', 'old mode 100644', 'new mode 100755', 'similarity index 100%', 'rename from v.ts', 'rename to w.ts',
      'diff --git a/y.ts b/z.ts', 'similarity index 100%', 'copy from y.ts', 'copy to z.ts',
      'diff --git a/c.ts b/e.ts', 'similarity index 90%', 'copy from c.ts', 'copy to e.ts', 'index 1..2 100644', '--- a/c.ts', '+++ b/e.ts', '@@ -1 +1 @@', '-a', '+b',
      'diff --git a/m.sh b/m.sh', 'old mode 100644', 'new mode 100755',
      'diff --git a/i.png b/i.png', 'index 1..2 100644', 'Binary files a/i.png and b/i.png differ',
      'diff --git a/j.png b/j.png', 'index 1..2 100644', 'GIT binary patch', 'literal 3', 'Kcmb', '', 'literal 0', 'HcmV?d00001', '',
      'diff --git "a/caf\\303\\251.ts" "b/caf\\303\\251.ts"', '--- "a/caf\\303\\251.ts"', '+++ "b/caf\\303\\251.ts"', '@@ -1 +1 @@', '-a', '+b',
      'diff --git a/with space.ts b/with space.ts', '--- a/with space.ts\t', '+++ b/with space.ts\t', '@@ -1 +1 @@', '-a', '+b', '',
    ].join('\n'),
    'a removed line that looks like a header': 'diff --git a/x.sql b/x.sql\n--- a/x.sql\n+++ b/x.sql\n@@ -1,2 +1 @@\n--- a comment\n-diff --git a/y b/y\n+x\n',
    'an empty context line': 'diff --git a/x.ts b/x.ts\n--- a/x.ts\n+++ b/x.ts\n@@ -1,3 +1,3 @@\n a\n\n-b\n+c\n',
  };
  for (const [label, text] of Object.entries(accepted)) assert.equal((await simulate(fresh(), text)).outcome, 'SIMULATED', label);
});

test('simulate: a ripple.yml the diff itself introduces counts, as it does for the pull request', async () => {
  const added = (yml: string) => `diff --git a/ripple.yml b/ripple.yml\nnew file mode 100644\n--- /dev/null\n+++ b/ripple.yml\n@@ -0,0 +1,${yml.trimEnd().split('\n').length} @@\n${yml.trimEnd().split('\n').map((line) => `+${line}`).join('\n')}\n`;
  for (const [yml, declaration, affected] of [[RIPPLE_YML, 'PROPOSED', ['MPLAT', 'MOB']], [BROKEN_YML, 'INVALID', []]] as const) {
    const said = await simulated(fresh('', null), added(yml) + TOKEN_DIFF);
    assert.deepEqual([said.declaration, said.affected.map(({ spaceKey }) => spaceKey), said.serviceSpace], [declaration, affected, null]);
    const h = fresh(added(yml) + TOKEN_DIFF, null);
    h.bitbucket.files.set(`${SHA_A}:ripple.yml`, yml);
    const real = await check(h);
    assert.equal(real.status, 'FAILED');
    assert.deepEqual(h.brain.requests[0]?.service.downstream ?? [], affected);
  }
  // One that exists on the main branch is what counts; the edit only makes everyone affected.
  assert.equal((await simulated(fresh('', RIPPLE_YML), diffOf('ripple.yml', ['a'], ['b']))).declaration, 'VALID');
  // An edit of a file that is not there cannot be read back, so it is not called harmless.
  assert.equal((await simulated(fresh('', null), diffOf('ripple.yml', ['a'], ['b']))).declaration, 'INVALID');
});

test('declared paths too costly to match make every space affected, quickly, instead of timing out', async () => {
  const glob = `${'**a'.repeat(60)}b`;
  const yml = ['service: { id: x, jiraSpaceKey: PLAT }', 'downstream:', ...Array.from({ length: 25 }, (_, n) => `  - { space: S${n}X, paths: ['${glob}', '${glob}c', '${glob}d'] }`), ''].join('\n');
  const diff = Array.from({ length: 60 }, (_, n) => diffOf(`docs/${'a'.repeat(800)}${n}.md`, ['a'], ['b'])).join('');
  const started = performance.now();
  const { affected, findings } = impactOf(readDiff(diff), rulesOf(yml));
  assert.ok(performance.now() - started < 1500);
  assert.deepEqual([affected.length, findings.map((finding) => finding.ruleId)], [25, ['D0.unread-diff']]);
  assert.equal((await taken(diff, yml)).request?.service.downstream.length, 25, 'and the real evaluation does the same');
});

test('sizes: the largest record Gate can be made to store before analysis fits into one stored value', async () => {
  const path = (n: number) => `src/auth/${'漢'.repeat(1000)}${n}.ts`;
  const request = (await sent(Array.from({ length: 60 }, (_, n) => diffOf(path(n), ['漢'.repeat(900)], ['漢'.repeat(900)])).join(''), WIDE_YML));
  assert.ok(Buffer.byteLength(JSON.stringify(request)) < 220_000, `${Buffer.byteLength(JSON.stringify(request))}`);
});

test('claims: callers less than a period apart share a name, and no name ever comes back', () => {
  const period = 180_000;
  for (const apart of [0, 1, 179_999]) for (const start of [0, 1, 90_000, 179_999]) {
    const [a, b] = [claimPeriods(start, period), claimPeriods(start + apart, period)];
    assert.ok(a.some((name) => b.includes(name)), `${start} + ${apart}`);
  }
  assert.ok(!claimPeriods(0, period).some((name) => claimPeriods(2 * period, period).includes(name)), 'a dead claim frees itself');
});

test('classifier: no line or path, however it is made, takes it long', () => {
  const body = (path: string, line: string) => `diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n@@ -1 +1 @@\n-${line}\n+x\n`;
  const slow: [string, string][] = [
    ['spaces after a name in a contract file', body('api.graphql', `a${' '.repeat(390_000)}`)],
    ['tabs after a name in a contract file', body('a/openapi.yaml', `a${'\t'.repeat(390_000)}`)],
    ['a name that is secret all over', `diff --git a/src/auth/token.ts b/src/auth/token.ts\n--- a/src/auth/token.ts\n+++ b/src/auth/token.ts\n@@ -1,390 +0,0 @@\n${Array.from({ length: 390 }, () => `-${'key'.repeat(333)}`).join('\n')}\n`],
    ['dots in between', `diff --git a/src/auth/token.ts b/src/auth/token.ts\n--- a/src/auth/token.ts\n+++ b/src/auth/token.ts\n@@ -1,390 +0,0 @@\n${Array.from({ length: 390 }, () => `-${'key.'.repeat(250)}`).join('\n')}\n`],
    ['a long path', body(`${'openapi'.repeat(570)}`, 'x')],
  ];
  for (const [label, diff] of slow) {
    const started = performance.now();
    impactOf(readDiff(diff), []);
    assert.ok(performance.now() - started < 1000, `${label}: ${Math.round(performance.now() - started)} ms`);
  }
});

test('classifier: GraphQL fields and secrets are recognised as before', () => {
  const removed = (line: string) => impactOf(readDiff(diffOf('api.graphql', [line], ['x'])), []).findings.map((finding) => finding.ruleId);
  for (const line of ['  user: User!', 'user(id: ID!): User', 'user (id: ID!)  : [User!]!', '\tname  :  String']) assert.ok(removed(line).includes('D6b.contract-element-removed'), line);
  for (const line of ['user', 'user(id: ID!', 'a b: C']) assert.ok(!removed(line).includes('D6b.contract-element-removed'), line);
  const excerpt = (line: string) => impactOf(readDiff(diffOf('src/auth/token.ts', [], [line])), []).findings[0]?.excerpt;
  for (const [line, shown] of [['const apiKey = "abc"', '+const apiKey = <redacted>'], ['  my-secret_token: hunter2', '+  my-secret_token: <redacted>'], ["x['password'] => 'p'", "+x['password'] => <redacted>"], ['credentialsFile?: string', '+credentialsFile?: <redacted>'], ['monkey business', '+monkey business']] as const) assert.equal(excerpt(line), shown);
});

test('simulate: what is not a diff in form is refused before it is classified, so its size buys nothing', async () => {
  const hunk = '--- a/x\n+++ b/x\n@@ -1 +1 @@\n-a\n+b\n';
  for (const [label, text] of [
    ['a header that says " b/" all over', `diff --git a/x${' b/'.repeat(130_000)}\rz\n${hunk}`],
    ['a path that says "openapi" all over', `diff --git a/x b/x\n--- a/x\n+++ b/${'openapi'.repeat(55_000)}\n@@ -1 +1 @@\n-a\n+b\n`],
    ['a path that says "config/" all over', `diff --git a/x b/x\n--- a/x\n+++ b/${'config/'.repeat(55_000)}\n@@ -1 +1 @@\n-a\n+b\n`],
  ] as const) {
    const started = performance.now();
    assert.deepEqual(await simulate(fresh(), text), { v: 'v1', outcome: 'NOT_A_DIFF' }, label);
    assert.ok(performance.now() - started < 1000, `${label}: ${Math.round(performance.now() - started)} ms`);
  }
});
