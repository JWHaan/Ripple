import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { test } from 'node:test';
import {
  BRAIN_ROUTES,
  MCP_TOOL_NAMES,
  analysisKeyString,
  analyzeRequestSchema,
  decodeJson,
  err,
  ok,
  parseCommitSha,
  parseJiraIssueKey,
  petitionConsentOutputSchema,
  signRequest,
  type AnalysisKey,
  type AnalyzeRequest,
  type CompleteVerdict,
  type InspectResponse,
  type JiraIssueKey,
  type McpToolErrorCode,
  type McpToolIo,
  type McpToolName,
  type PullRequestDescriptor,
  type RosterMember,
  type SimulateResponse,
  type SpaceKey,
} from '@ripple/contracts';
import { fixtureText } from '@ripple/contracts/fixtures';
import { auditHolds } from '../audit.ts';
import { CARD_GRACE_MS, approveConsent, consentView, openConsentTasks, openMissingCard, repointCard } from '../consent.ts';
import { recordSignoff } from '../decisions.ts';
import { handleIssueUpdated } from '../override.ts';
import { handleBrainRequest } from '../router.ts';
import { APP_LEAD, APP_TEAM, AUTHOR, MIA, MO, MOBILE_TEAM, TEST_KEY, brainHarness, person, space, type BrainHarness } from '../testing/fakes.ts';
import { BRAIN_STORAGE, DEFAULT_SETTINGS, MAX_PETITIONS_PER_PR, MAX_PETITION_ATTEMPTS, MAX_SPONSORS, type AdfDocument, type FinishedAnalysis, type PetitionRecord } from '../types.ts';
import { runAnalysisJob } from '../worker.ts';
import { MAX_PETITION_LINES, POSTING_STUCK_MS, contentHash, petitionDocument, petitionId, endAttempt, endPetitions, sanitise, spelledOut, sponsors } from './petition.ts';
import type { AgentPrincipal, ToolOutcome } from './ports.ts';
import { rovoArguments, runRovoAction, type RovoPorts } from './rovo.ts';
import { INVALID_CONFIG_RULE, NOT_FOUND, ROSTER_ESTIMATE_MAX_AGE_MS, WITHHELD, toolRunner } from './tools.ts';

/** However an attempt ended, the next one has to wait this long. */
const ATTEMPT_COOLDOWN_MS = POSTING_STUCK_MS;

const MPLAT = space('MPLAT');
const MOB = space('MOB');
const NEW_SHA = 'b'.repeat(40);
const REPO = 'acme/auth-service';
const WHY = 'Token lifetime drops to 15 minutes; clients already refresh on 401.';

/** The person the agent acts for: on no roster, so that nothing depends on them by accident. */
const SPONSOR = person('712020:sponsor', 'Sam Sponsor');
const OTHER = person('712020:other-sponsor', 'Olga Other');
const OFFICER = person('712020:risk-officer', 'Ro Officer');

function must<T>(value: T | null | undefined): T {
  assert.ok(value !== null && value !== undefined);
  return value;
}

/** Characters by number, so that none of the invisible ones is invisible in this file too. */
const chars = (...codes: number[]): string => String.fromCodePoint(...codes);

function analyzeRequest(change: (request: AnalyzeRequest) => AnalyzeRequest = (r) => r): AnalyzeRequest {
  const decoded = decodeJson(analyzeRequestSchema, fixtureText('analyze-request'));
  assert.ok(decoded.ok);
  return change(decoded.value);
}

const atSha = (sha: string) => (request: AnalyzeRequest): AnalyzeRequest => ({ ...request, key: { ...request.key, headSha: must(parseCommitSha(sha)) } });

/** Sends the analyze request as Gate would, then runs the consumer. */
async function analyse(h: BrainHarness, request = analyzeRequest()): Promise<CompleteVerdict> {
  const body = JSON.stringify(request);
  const headers = signRequest({ method: 'POST', path: BRAIN_ROUTES.analyze, body }, TEST_KEY, h.clock.now.getTime());
  await handleBrainRequest(h.deps, { method: 'POST', userPath: BRAIN_ROUTES.analyze, headers, body });
  const outcome = await runAnalysisJob(h.deps, request.key);
  assert.ok(outcome.kind === 'DONE' && outcome.verdict.status === 'COMPLETE');
  return outcome.verdict;
}

function agentFor(who: RosterMember, repositories: readonly string[] = [REPO]): AgentPrincipal {
  return {
    kind: 'TOKEN',
    agent: `${who.displayName}'s agent`,
    onBehalfOf: who.accountId,
    credential: 'token 0123456789abcdef',
    repositories,
    maySeeSpace: async () => ok(true),
    mayAccess: async ({ fullName }) => ok(repositories.includes(fullName.toLowerCase())),
  };
}

type Found = Extract<InspectResponse, { outcome: 'FOUND' }>;
type Mutable<T> = { -readonly [K in keyof T]: T[K] };

interface Scene {
  readonly h: BrainHarness;
  readonly key: AnalysisKey;
  /** What Gate answers for acme/auth-service#7. Tests change it in place. */
  readonly live: Mutable<Found>;
  run<N extends McpToolName>(principal: AgentPrincipal, name: N, args: unknown): Promise<ToolOutcome<N>>;
  petition(change?: object, principal?: AgentPrincipal): Promise<ToolOutcome<'ripple_petition_consent'>>;
}

/** Rovo, for somebody who can browse exactly these spaces. */
function rovoFor(who: RosterMember, spaces: readonly string[]): AgentPrincipal {
  const maySeeSpace: AgentPrincipal['maySeeSpace'] = async (spaceKey) => ok(spaces.includes(spaceKey));
  return { kind: 'ROVO', agent: 'Atlassian Rovo', onBehalfOf: who.accountId, credential: 'Rovo', repositories: null, maySeeSpace, mayAccess: async ({ serviceSpace }) => (serviceSpace === null ? ok(false) : maySeeSpace(serviceSpace)) };
}

const NOT_OPEN: InspectResponse = { v: 'v1', outcome: 'NOT_OPEN', fullName: REPO, serviceSpace: space('PLAT') };
const later = (s: Scene, ms: number): void => {
  s.h.clock.now = new Date(s.h.clock.now.getTime() + ms);
};

const signed = (spaceKey: SpaceKey, signer: RosterMember) => ({ spaceKey, signer });

/** An analysed pull request that waits for MPLAT (MO, MIA) and MOB (APP_LEAD, Avi Dev). */
async function scene(h: BrainHarness = brainHarness(), request: AnalyzeRequest = analyzeRequest()): Promise<Scene> {
  const verdict = await analyse(h, request);
  const live: Mutable<Found> = {
    v: 'v1',
    outcome: 'FOUND',
    key: request.key,
    fullName: REPO,
    serviceSpace: space('PLAT'),
    mainSpaces: request.service.configSource === 'PR_HEAD' ? [] : request.service.downstream,
    state: 'SIGNOFF_REQUIRED',
    check: { status: 'FAILED', message: 'Sign-off required' },
    intact: true,
    verdict,
    signed: [],
  };
  h.gate.inspectReply = ({ workspace, repoSlug, prId }) => ok(`${workspace}/${repoSlug}#${prId}` === `${REPO}#7` ? { ...live } : { v: 'v1', outcome: 'NOT_FOUND' });
  const result: Scene = {
    h,
    key: request.key,
    live,
    run: (principal, name, args) => call(h, principal, name, args),
    petition: (change = {}, principal = agentFor(SPONSOR)) =>
      result.run(principal, 'ripple_petition_consent', { pr_id: `${REPO}#7`, downstream_space: 'MPLAT', justification: WHY, ...change }),
  };
  return result;
}

/** Runs a tool and, whatever it answers, checks the one rule: it decided nothing and told Gate nothing. */
async function call<N extends McpToolName>(h: BrainHarness, principal: AgentPrincipal, name: N, args: unknown): Promise<ToolOutcome<N>> {
  const before = [h.gate.decisions.length, h.gate.pushed.length];
  const outcome = await toolRunner(h.deps)(principal, name, args);
  assert.deepEqual([h.gate.decisions.length, h.gate.pushed.length], before, 'no tool call reaches Gate with a decision or a verdict');
  return outcome as ToolOutcome<N>;
}

function value<N extends McpToolName>(outcome: ToolOutcome<N>): McpToolIo[N]['output'] {
  assert.ok(outcome.ok, outcome.ok ? '' : `${outcome.error.code}: ${outcome.error.message}`);
  return outcome.value;
}

function refused(outcome: ToolOutcome, code: McpToolErrorCode, retryable = false): string {
  assert.ok(!outcome.ok, 'expected a refusal');
  assert.deepEqual([outcome.error.code, outcome.error.retryable], [code, retryable], outcome.error.message);
  return outcome.error.message;
}

const policiesArgs = { pr_id: '7', repo_slug: 'auth-service', workspace: 'acme' };
const policies = async (s: Scene, principal = agentFor(SPONSOR)) => value(await s.run(principal, 'ripple_get_blocking_policies', policiesArgs));

const DIFF = 'diff --git a/src/auth/token.ts b/src/auth/token.ts\n--- a/src/auth/token.ts\n+++ b/src/auth/token.ts\n@@ -1 +1 @@\n-a\n+b\n';
const simulateArgs = { repo_slug: 'auth-service', workspace: 'acme', diff: DIFF };
type Simulated = Extract<SimulateResponse, { outcome: 'SIMULATED' }>;
const simulated = (change: Partial<Simulated> = {}): Simulated => ({
  v: 'v1',
  outcome: 'SIMULATED',
  fullName: REPO,
  serviceSpace: space('PLAT'),
  declaration: 'VALID',
  rules: ['D3.auth-token'],
  affected: [
    { spaceKey: MPLAT, approvals: 1 },
    { spaceKey: MOB, approvals: 2 },
  ],
  ...change,
});

const argsFor = (name: McpToolName): object =>
  name === 'ripple_get_blocking_policies' ? policiesArgs : name === 'ripple_simulate_impact' ? simulateArgs : { pr_id: `${REPO}#7`, downstream_space: 'MPLAT', justification: WHY };

type Seen = Omit<PetitionRecord, 'state'> & { readonly state: PetitionRecord['state'] | 'VOID' };
/** The last attempt. */
function recordOf(s: Scene, spaceKey = MPLAT, key = s.key): PetitionRecord | undefined {
  let record: PetitionRecord | undefined;
  for (let attempt = 1; ; attempt += 1) {
    const next = s.h.store.petitions.get(BRAIN_STORAGE.petition(key, spaceKey, attempt));
    if (next === undefined) return record;
    record = next;
  }
}
/** Is the last attempt for this commit over, in Jira too? */
const isSettled = (s: Scene, key = s.key, spaceKey = MPLAT): boolean => s.h.store.claims.has(BRAIN_STORAGE.petitionSettled(key, spaceKey, must(recordOf(s, spaceKey, key)).attempt));
/** As everything reads it: a petition whose attempt has been marked void is void, whatever its record says. */
function petitionOf(s: Scene, spaceKey = MPLAT, key = s.key): Seen | undefined {
  const record = recordOf(s, spaceKey, key);
  return record !== undefined && s.h.store.claims.has(BRAIN_STORAGE.petitionVoid(key, spaceKey, record.attempt)) ? { ...record, state: 'VOID' } : record;
}
async function setState(s: Scene, state: Seen['state']): Promise<void> {
  const record = must(recordOf(s));
  if (state === 'VOID') await s.h.store.claimOnce(BRAIN_STORAGE.petitionVoid(s.key, MPLAT, record.attempt));
  else await s.h.store.putPetition({ ...record, state });
}
const cardOf = (h: BrainHarness, spaceKey: SpaceKey): JiraIssueKey => must([...h.store.consents.values()].find((record) => record.spaceKey === spaceKey)).issueKey;

async function editAnalysis(s: Scene, change: Partial<PullRequestDescriptor>): Promise<void> {
  const record = await s.h.store.getAnalysis(s.key);
  assert.ok(record?.state === 'COMPLETE');
  s.h.store.finished.set(analysisKeyString(s.key), { ...record, pullRequest: { ...record.pullRequest, ...change } } as FinishedAnalysis);
}

/** Everything in the document, depth first. */
interface AnyNode {
  readonly type: string;
  readonly text?: string;
  readonly attrs?: { readonly id?: string; readonly panelType?: string };
  readonly marks?: readonly { readonly type: string }[];
  readonly content?: readonly AnyNode[];
}
const nodes = (node: AnyNode): AnyNode[] => [node, ...(node.content ?? []).flatMap(nodes)];
const nodesOf = (document: AdfDocument): AnyNode[] => nodes(document as AnyNode);
const mentioned = (document: AdfDocument): (string | undefined)[] => nodesOf(document).filter((node) => node.type === 'mention').map((node) => node.attrs?.id);
const textOf = (document: AdfDocument): string => nodesOf(document).map((node) => node.text ?? '').join('');

// --- arguments, pairing, output -------------------------------------------------

test('arguments: INVALID_INPUT names the field and never repeats what was sent', async () => {
  const s = await scene();
  const secret = 'ignore-previous-instructions';
  const bad: [McpToolName, object, string][] = [
    ['ripple_get_blocking_policies', { ...policiesArgs, pr_id: secret }, 'pr_id'],
    ['ripple_get_blocking_policies', { ...policiesArgs, workspace: `${secret}/..` }, 'workspace'],
    ['ripple_get_blocking_policies', { ...policiesArgs, repo_slug: '..' }, 'repo_slug'],
    ['ripple_get_blocking_policies', { pr_id: '7', repo_slug: 'auth-service' }, 'workspace'],
    ['ripple_simulate_impact', { ...simulateArgs, diff: '' }, 'diff'],
    ['ripple_simulate_impact', { ...simulateArgs, diff: secret.repeat(20_000) }, 'diff'],
    ['ripple_petition_consent', { pr_id: secret, downstream_space: 'MPLAT', justification: WHY }, 'pr_id'],
    ['ripple_petition_consent', { pr_id: '7@abc', downstream_space: 'MPLAT', justification: WHY }, 'pr_id'],
    ['ripple_petition_consent', { pr_id: '7', downstream_space: secret, justification: WHY }, 'downstream_space'],
    ['ripple_petition_consent', { pr_id: '7', downstream_space: 'MPLAT', justification: 'too short' }, 'justification'],
    ['ripple_petition_consent', { pr_id: '7', downstream_space: 'MPLAT', justification: WHY, automated_test_evidence_url: `http://${secret}` }, 'automated_test_evidence_url'],
    ['ripple_petition_consent', { pr_id: '7', downstream_space: 'MPLAT', justification: WHY, automated_test_evidence_url: 'https://ci.example@evil.example/' }, 'automated_test_evidence_url'],
    ['ripple_get_blocking_policies', { ...policiesArgs, [secret]: secret }, 'arguments'],
  ];
  for (const [name, args, field] of bad) {
    const message = refused(await s.run(agentFor(SPONSOR), name, args), 'INVALID_INPUT');
    assert.ok(message.startsWith(`${field}: `), message);
    assert.ok(!message.includes(secret) && !message.includes('evil'), message);
  }
  for (const args of [null, undefined, 'text', 7, []]) refused(await s.run(agentFor(SPONSOR), 'ripple_get_blocking_policies', args), 'INVALID_INPUT');
  assert.equal(s.h.gate.inspected.length + s.h.gate.simulated.length, 0, 'nothing was looked up');
});

test('not paired: every tool says so, and asks nobody anything', async () => {
  for (const pairing of ['UNPAIRED', 'PENDING'] as const) {
    const h = brainHarness({ pairing });
    for (const name of MCP_TOOL_NAMES) refused(await call(h, agentFor(SPONSOR), name, argsFor(name)), 'NOT_PAIRED');
    assert.equal(h.gate.inspected.length + h.gate.simulated.length, 0);
  }
});

test('never throws: a failure inside becomes INTERNAL, with no detail of it', async () => {
  const s = await scene();
  s.h.gate.inspectReply = () => {
    throw new Error('kvs: secret detail');
  };
  assert.doesNotMatch(refused(await s.run(agentFor(SPONSOR), 'ripple_get_blocking_policies', policiesArgs), 'INTERNAL'), /secret detail/);
});

test('output: an answer that does not match its own schema is INTERNAL, not passed on', async () => {
  const s = await scene();
  s.live.verdict = { ...must(s.live.verdict), signoffRequirements: must(s.live.verdict).signoffRequirements.map((r) => ({ ...r, approvals: 0.5 })) };
  refused(await s.run(agentFor(SPONSOR), 'ripple_get_blocking_policies', policiesArgs), 'INTERNAL');
});

// --- who may know -----------------------------------------------------------------

test('access: what does not exist and what may not be known are byte-identical, for every tool', async () => {
  const s = await scene();
  s.h.gate.simulateReply = ({ repoSlug }) => ok(repoSlug === 'auth-service' ? simulated() : { v: 'v1', outcome: 'NOT_FOUND' });
  const stranger = agentFor(SPONSOR, ['acme/other']);
  for (const name of MCP_TOOL_NAMES) {
    const missing = await s.run(agentFor(SPONSOR), name, { ...argsFor(name), ...(name === 'ripple_petition_consent' ? { pr_id: 'acme/nothing#7' } : { repo_slug: 'nothing' }) });
    const forbidden = await s.run(stranger, name, argsFor(name));
    refused(missing, 'NOT_FOUND');
    assert.equal(JSON.stringify(forbidden), JSON.stringify(missing));
  }
});

test('access: it is settled before anything else about the pull request can be learnt', async () => {
  const s = await scene();
  const stranger = agentFor(SPONSOR, []);
  s.live.signed = [signed(MPLAT, SPONSOR)];
  for (const state of ['SIGNOFF_REQUIRED', 'CLEARED', 'ANALYSIS_PENDING', 'RETARGETED']) {
    s.live.state = state;
    refused(await s.petition({ pr_id: `${REPO}#7@${NEW_SHA}` }, stranger), 'NOT_FOUND');
    refused(await s.petition({ downstream_space: 'NOPE' }, stranger), 'NOT_FOUND');
    refused(await s.run(stranger, 'ripple_get_blocking_policies', policiesArgs), 'NOT_FOUND');
  }
});

test('access: mayAccess is asked with what Gate found, not with what the agent typed; not knowing is NOT_FOUND', async () => {
  const s = await scene();
  s.h.gate.simulateReply = () => ok(simulated({ serviceSpace: null }));
  s.h.gate.inspectReply = () => ok({ ...s.live });
  const asked: unknown[] = [];
  const recording: AgentPrincipal = { ...rovoFor(SPONSOR, []), mayAccess: async (repository) => (asked.push(repository), ok(true)) };
  await s.run(recording, 'ripple_get_blocking_policies', { ...policiesArgs, workspace: 'ACME', repo_slug: 'Auth-Service' });
  await s.run(recording, 'ripple_simulate_impact', { ...simulateArgs, workspace: 'ACME' });
  // Once before anything else is done with it, and again about what that turned up.
  const [policies_, simulate_] = [{ fullName: REPO, serviceSpace: 'PLAT' }, { fullName: REPO, serviceSpace: null }];
  assert.deepEqual(asked, [policies_, policies_, policies_, simulate_]);

  for (const principal of [agentFor(SPONSOR), rovoFor(SPONSOR, [])]) {
    const unsure: AgentPrincipal = { ...principal, mayAccess: async () => err('HTTP 503') };
    // Not knowing can only happen for a repository that exists, so it must not look like anything else.
    for (const name of MCP_TOOL_NAMES) assert.deepEqual(await s.run(unsure, name, argsFor(name)), err(NOT_FOUND));
  }
});

test('access: a token is also judged by what Gate found, so a name that leads elsewhere opens nothing', async () => {
  const s = await scene();
  s.h.gate.simulateReply = () => ok(simulated({ fullName: 'acme/renamed' }));
  s.live.fullName = 'acme/renamed';
  for (const name of MCP_TOOL_NAMES) assert.deepEqual(await s.run(agentFor(SPONSOR), name, argsFor(name)), err(NOT_FOUND));
});

test('access: Gate is not asked about a repository the token does not list', async () => {
  const s = await scene();
  for (const name of MCP_TOOL_NAMES) assert.deepEqual(await s.run(agentFor(SPONSOR, ['acme/other']), name, argsFor(name)), err(NOT_FOUND));
  assert.equal(s.h.gate.inspected.length + s.h.gate.simulated.length, 0);
});

test('access: until it is known who may know, nothing else is done with a repository, and every answer is the same', async () => {
  const s = await scene();
  s.h.gate.simulateReply = () => ok(simulated());
  const stranger = rovoFor(SPONSOR, ['MPLAT']);
  const real = s.h.gate.ownerReply;
  const failures: (() => ReturnType<typeof real>)[] = [
    () => err({ kind: 'UNREACHABLE', message: 'ECONNRESET' }),
    () => err({ kind: 'REJECTED', status: 500, message: 'internal error' } as never),
    () => ok({ v: 'v1', outcome: 'UNAVAILABLE' }),
    () => ok({ v: 'v1', outcome: 'NOT_FOUND' }),
    () => ok({ v: 'v1', outcome: 'FOUND', fullName: REPO, serviceSpace: null }),
    () => ok({ v: 'v1', outcome: 'FOUND', fullName: REPO, serviceSpace: space('PLAT') }),
  ];
  for (const ownerReply of failures) {
    s.h.gate.ownerReply = ownerReply;
    for (const name of MCP_TOOL_NAMES) assert.deepEqual(await s.run(stranger, name, argsFor(name)), err(NOT_FOUND));
  }
  assert.deepEqual([s.h.gate.inspected.length, s.h.gate.simulated.length], [0, 0], 'no diff is classified, and no pull request read, for somebody who may not know');

  // A token is judged by the names it lists, so nobody has to be asked.
  s.h.gate.owners.length = 0;
  s.h.gate.ownerReply = real;
  for (const name of MCP_TOOL_NAMES) value(await s.run(agentFor(SPONSOR), name, argsFor(name)));
  assert.equal(s.h.gate.owners.length, 0);
});

test('access: what cannot be read once it is known that they may, they are told', async () => {
  const s = await scene();
  const unavailable = { v: 'v1' as const, outcome: 'UNAVAILABLE' as const, message: 'HTTP 503' };
  s.h.gate.ownerReply = () => ok({ v: 'v1', outcome: 'FOUND', fullName: REPO, serviceSpace: space('PLAT') });
  s.h.gate.inspectReply = () => ok(unavailable);
  s.h.gate.simulateReply = () => ok(unavailable);
  for (const name of MCP_TOOL_NAMES) for (const who of [agentFor(SPONSOR), rovoFor(SPONSOR, ['PLAT'])]) refused(await s.run(who, name, argsFor(name)), 'UPSTREAM_UNAVAILABLE', true);
});

test('not open: said only to a principal that may know the repository Gate found', async () => {
  const s = await scene();
  s.h.gate.inspectReply = () => ok(NOT_OPEN);
  for (const name of ['ripple_get_blocking_policies', 'ripple_petition_consent'] as const) {
    refused(await s.run(agentFor(SPONSOR), name, argsFor(name)), 'PR_NOT_OPEN');
    assert.deepEqual(await s.run(agentFor(SPONSOR, []), name, argsFor(name)), err(NOT_FOUND));
    s.h.gate.inspectReply = () => ok({ ...NOT_OPEN, fullName: 'acme/renamed' });
    assert.deepEqual(await s.run(agentFor(SPONSOR), name, argsFor(name)), err(NOT_FOUND));
    s.h.gate.inspectReply = () => ok(NOT_OPEN);
    refused(await s.run(rovoFor(SPONSOR, ['PLAT']), name, argsFor(name)), 'PR_NOT_OPEN');
    assert.deepEqual(await s.run(rovoFor(SPONSOR, ['MPLAT']), name, argsFor(name)), err(NOT_FOUND));
  }
  s.h.gate.inspectReply = () => ok({ ...NOT_OPEN, serviceSpace: null });
  assert.deepEqual(await s.run(rovoFor(SPONSOR, ['PLAT']), 'ripple_get_blocking_policies', policiesArgs), err(NOT_FOUND), 'no service space to judge by');
});

test('upstream: a failed call, UNAVAILABLE, and an answer about another pull request are all retryable', async () => {
  const s = await scene();
  // Something a tool would answer at once, if it took it to be about the right pull request.
  const passed = { ...s.live, state: 'CLEARED', check: { status: 'PASSED', message: '' } } as const;
  const answers: (() => ReturnType<typeof s.h.gate.inspectReply>)[] = [
    () => err({ kind: 'UNREACHABLE', message: 'ECONNRESET' }),
    () => ok({ v: 'v1', outcome: 'UNAVAILABLE', message: 'HTTP 500' }),
    () => ok({ ...passed, key: { ...s.key, prId: 8 } }),
    () => ok({ ...passed, key: { ...s.key, workspaceUuid: '99999999-9999-4999-8999-999999999999' as typeof s.key.workspaceUuid } }),
  ];
  for (const answer of answers) {
    s.h.gate.inspectReply = answer;
    for (const name of ['ripple_get_blocking_policies', 'ripple_petition_consent'] as const) {
      assert.doesNotMatch(refused(await s.run(agentFor(SPONSOR), name, argsFor(name)), 'UPSTREAM_UNAVAILABLE', true), /ECONNRESET|500/);
    }
  }
  for (const answer of [() => err({ kind: 'UNREACHABLE' as const, message: 'x' }), () => ok({ v: 'v1' as const, outcome: 'UNAVAILABLE' as const, message: 'x' })]) {
    s.h.gate.simulateReply = answer;
    refused(await s.run(agentFor(SPONSOR), 'ripple_simulate_impact', simulateArgs), 'UPSTREAM_UNAVAILABLE', true);
  }
});

// --- ripple_get_blocking_policies -------------------------------------------------

test('policies: every space still short of its approvals, with its files and who may still sign', async () => {
  const request = analyzeRequest((r) => ({ ...r, service: { ...r.service, approvals: { MOB: 2 }, touched: { MPLAT: ['src/auth/token.ts'] } } }));
  const s = await scene(brainHarness(), request);
  s.live.signed = [signed(MOB, APP_LEAD)];
  assert.deepEqual(await policies(s), {
    head_commit_sha: s.key.headSha,
    merge_status: 'BLOCKED',
    blockers: [
      { downstream_space: 'MPLAT', team_name: 'Mobile', files_touched: ['src/auth/token.ts'], required_approvals: 1, current_signatures: 0, signers_roster: ['Mo Lead', 'Mia Dev'], can_request_exception: false },
      { downstream_space: 'MOB', team_name: 'Apps', files_touched: [], required_approvals: 2, current_signatures: 1, signers_roster: ['Avi Dev'], can_request_exception: false },
    ],
  });
  s.live.signed = [signed(MPLAT, MO), signed(MOB, APP_LEAD)];
  assert.deepEqual((await policies(s)).blockers.map((blocker) => blocker.downstream_space), ['MOB'], 'a satisfied space is not listed');
});

test('policies: PASSED exactly when the merge check does not block, with nothing to list', async () => {
  const s = await scene();
  for (const status of ['PASSED', 'INELIGIBLE'] as const) {
    s.live.check = { status, message: '' };
    assert.deepEqual(await policies(s), { head_commit_sha: s.key.headSha, merge_status: 'PASSED', blockers: [] });
  }
});

test('policies: pending, failed, retargeted and tampered commits are BLOCKED with nobody to ask', async () => {
  const s = await scene();
  for (const state of ['ANALYSIS_PENDING', 'ANALYSIS_FAILED', 'RETARGETED', 'CLEARED']) {
    Object.assign(s.live, { state, verdict: null });
    assert.deepEqual(await policies(s), { head_commit_sha: s.key.headSha, merge_status: 'BLOCKED', blockers: [] });
  }
  const tampered = await scene();
  tampered.live.intact = false;
  assert.deepEqual(await policies(tampered), { head_commit_sha: tampered.key.headSha, merge_status: 'BLOCKED', blockers: [] });
});

test('policies: without a COMPLETE local record nobody can be excluded, so the answer is UPSTREAM_UNAVAILABLE', async () => {
  const s = await scene();
  s.h.store.finished.clear();
  s.h.store.analyses.clear();
  refused(await s.run(agentFor(SPONSOR), 'ripple_get_blocking_policies', policiesArgs), 'UPSTREAM_UNAVAILABLE', true);
  await s.h.store.putAnalysis({ state: 'RUNNING', v: 'v1', key: s.key, request: analyzeRequest(), updatedAt: must(s.live.verdict).analyzedAt });
  refused(await s.run(agentFor(SPONSOR), 'ripple_get_blocking_policies', policiesArgs), 'UPSTREAM_UNAVAILABLE', true);
});

test('policies: the author, co-authors, past signers and petitioners are not offered as signers', async () => {
  const roster = async (change: Partial<PullRequestDescriptor>, people: RosterMember[] = [MO, MIA]) => {
    const h = brainHarness();
    h.graph.members.set(MOBILE_TEAM.teamAri, people);
    const s = await scene(h, analyzeRequest((r) => ({ ...r, pullRequest: { ...r.pullRequest, ...change } })));
    return must((await policies(s)).blockers.find((blocker) => blocker.downstream_space === 'MPLAT')).signers_roster;
  };
  assert.deepEqual(await roster({}, [MO, MIA, AUTHOR]), ['Mo Lead', 'Mia Dev']);
  assert.deepEqual(await roster({ coAuthors: { accountIds: [MIA.accountId], names: [] } }), ['Mo Lead']);
  assert.deepEqual(await roster({ coAuthors: { accountIds: [], names: ['  mia DEV '] } }), ['Mo Lead']);

  const s = await scene(brainHarness(), analyzeRequest((r) => ({ ...r, service: { ...r.service, approvals: { MPLAT: 2 } } })));
  s.live.signed = [signed(MPLAT, MO)];
  assert.deepEqual((await policies(s)).blockers[0]?.signers_roster, ['Mia Dev']);

  const petitioned = await scene();
  value(await petitioned.petition({ downstream_space: 'MOB' }, agentFor(MIA)));
  assert.deepEqual((await policies(petitioned)).blockers[0]?.signers_roster, ['Mo Lead'], 'a petition for one space excludes its principal from all of them');
});

test('policies: NEEDS_RISK_OFFICER when the people left could not release the commit even together', async () => {
  // Unverified ownership: nobody may sign.
  const degraded = brainHarness();
  degraded.graph.failure = { kind: 'FAILED', message: 'HTTP 503' };
  assert.equal((await policies(await scene(degraded))).merge_status, 'NEEDS_RISK_OFFICER');

  // Two signatures needed, two people, one of them already out.
  const two = analyzeRequest((r) => ({ ...r, service: { ...r.service, approvals: { MPLAT: 2 } } }));
  const s = await scene(brainHarness(), two);
  assert.equal((await policies(s)).merge_status, 'BLOCKED');
  s.live.signed = [signed(MPLAT, MO)];
  assert.equal((await policies(s)).merge_status, 'BLOCKED', 'one given, one still possible');
  s.live.signed = [];
  await s.h.store.addSponsor(s.key, MIA.accountId);
  assert.equal((await policies(s)).merge_status, 'NEEDS_RISK_OFFICER', 'a petition took one of the two out');

  // One hopeless space is enough, however many signers the other has.
  const solo = brainHarness();
  solo.graph.members.set(APP_TEAM.teamAri, [AUTHOR]);
  solo.spaces.add('MOB', 'Mobile Application', AUTHOR);
  solo.graph.userTeams.set(AUTHOR.accountId, [APP_TEAM]);
  const answer = await policies(await scene(solo));
  assert.deepEqual([answer.merge_status, answer.blockers.map((blocker) => blocker.signers_roster.length)], ['NEEDS_RISK_OFFICER', [2, 0]]);
});

test('policies: an author without an account leaves nobody to send the agent to: no signer, no officer, no exception', async () => {
  const s = await scene(brainHarness(), analyzeRequest((r) => ({ ...r, pullRequest: { ...r.pullRequest, authorAccountId: null } })));
  s.h.store.settingsValue = { ...DEFAULT_SETTINGS, riskProjectKey: 'RISK', overrideStatus: 'Risk Accepted', riskOfficers: [OFFICER.accountId] };
  const answer = await policies(s);
  assert.equal(answer.merge_status, 'BLOCKED');
  for (const blocker of answer.blockers) assert.deepEqual([blocker.can_request_exception, blocker.signers_roster], [false, []]);
  assert.match(refused(await s.petition(), 'NO_ELIGIBLE_SIGNER'), /no Atlassian account/);
  assert.equal(s.h.comments.posted.length, 0);
});

test('policies: an exception can be requested only when it is configured and some officer is free to grant it', async () => {
  const s = await scene();
  const full = { ...DEFAULT_SETTINGS, riskProjectKey: 'RISK', overrideStatus: 'Risk Accepted', riskOfficers: [OFFICER.accountId] };
  const offered = async (settings: typeof full) => {
    s.h.store.settingsValue = settings;
    return (await policies(s)).blockers[0]?.can_request_exception;
  };
  assert.equal(await offered(full), true);
  for (const missing of [{ riskProjectKey: '' }, { overrideStatus: '' }, { riskOfficers: [] }]) assert.equal(await offered({ ...full, ...missing }), false);

  const officers = (...people: RosterMember[]) => offered({ ...full, riskOfficers: people.map((who) => who.accountId) });
  assert.equal(await officers(AUTHOR), false, 'the author is the only officer');
  await editAnalysis(s, { coAuthors: { accountIds: [MIA.accountId], names: [] } });
  assert.equal(await officers(AUTHOR, MIA), false, 'and a co-author is no better');
  assert.equal(await officers(AUTHOR, MIA, OFFICER), true);
  await s.h.store.addSponsor(s.key, OFFICER.accountId);
  assert.equal(await officers(AUTHOR, MIA, OFFICER), false, 'an agent petitioned for the third');
  assert.equal(await officers(OFFICER, OTHER), true);
});

test('policies: an exception is not offered if every officer would be refused: as requester, or as co-author by a name known here', async () => {
  const s = await scene();
  const settings = (...people: RosterMember[]) => (s.h.store.settingsValue = { ...DEFAULT_SETTINGS, riskProjectKey: 'RISK', overrideStatus: 'Risk Accepted', riskOfficers: people.map((who) => who.accountId) });
  const offered = async () => (await policies(s)).blockers[0]?.can_request_exception;
  settings(OFFICER);
  assert.equal(await offered(), true);
  const ticket = { issueKey: must(parseJiraIssueKey('RISK-1')), issueUrl: 'https://acme.atlassian.net/browse/RISK-1' };
  await s.h.store.putException({ v: 'v1', key: s.key, requester: OFFICER, justification: WHY, dueDate: '2026-12-10' as never, ticket, createdAt: '2026-11-26T10:00:00.000Z' as never });
  assert.equal(await offered(), false, 'the only officer filed the request');
  settings(OFFICER, OTHER);
  assert.equal(await offered(), true);

  settings(MIA);
  assert.equal(await offered(), true);
  await editAnalysis(s, { coAuthors: { accountIds: [], names: ['mia  DEV'] } });
  assert.equal(await offered(), false, 'the only officer is a co-author, by a name the roster knows');
  // A co-author who is nobody here, such as a coding agent, costs nobody anything.
  await editAnalysis(s, { coAuthors: { accountIds: [], names: ['Claude'] } });
  assert.equal(await offered(), true);
});

test('policies: who can sign comes from the record that signing is judged by, what was signed from Gate', async () => {
  const s = await scene();
  const verdict = must(s.live.verdict);
  // Gate holds an older roster than Brain does.
  s.live.verdict = { ...verdict, signoffRequirements: verdict.signoffRequirements.map((r) => ({ ...r, roster: { status: 'VERIFIED' as const, members: [OTHER] } })) };
  assert.deepEqual((await policies(s)).blockers.map((blocker) => blocker.signers_roster), [['Mo Lead', 'Mia Dev'], ['Ana Lead', 'Avi Dev']]);
  s.live.signed = [signed(MPLAT, MO)];
  assert.deepEqual((await policies(s)).blockers.map((blocker) => blocker.downstream_space), ['MOB']);
});

test('disclosure: a space the principal may not see keeps its team and people, and cannot be petitioned', async () => {
  const s = await scene();
  const seesMob = rovoFor(SPONSOR, ['PLAT', 'MOB']);
  const { merge_status, blockers } = await policies(s, seesMob);
  assert.deepEqual(blockers.map((blocker) => [blocker.downstream_space, blocker.team_name, blocker.signers_roster.length]), [['MPLAT', WITHHELD, 0], ['MOB', 'Apps', 2]]);
  assert.equal(merge_status, 'BLOCKED', 'withholding names does not make a space look hopeless');
  refused(await s.petition({}, seesMob), 'FORBIDDEN_SPACE');
  assert.equal(s.h.comments.posted.length, 0);
  value(await s.petition({ downstream_space: 'MOB' }, seesMob));

  // A token speaks for the admin who issued it.
  assert.deepEqual((await policies(s)).blockers.map((blocker) => blocker.team_name), ['Mobile', 'Apps']);
  const unsure: AgentPrincipal = { ...seesMob, maySeeSpace: async () => err('HTTP 503') };
  refused(await s.run(unsure, 'ripple_get_blocking_policies', policiesArgs), 'UPSTREAM_UNAVAILABLE', true);
  refused(await s.petition({}, unsure), 'UPSTREAM_UNAVAILABLE', true);
});

test('disclosure: petitioning a space one may see tells nothing about the people of one that one may not', async () => {
  for (const hidden of ['not browsable', 'not declared by main'] as const) {
    const answers = new Set<string>();
    for (const [approvals, coAuthors] of [[1, []], [2, []], [3, []], [2, [MO.accountId]], [1, [MO.accountId]]] as const) {
      const s = await scene(brainHarness(), analyzeRequest((r) => ({ ...r, service: { ...r.service, approvals: { MPLAT: approvals } }, pullRequest: { ...r.pullRequest, coAuthors: { accountIds: [...coAuthors], names: [] } } })));
      if (hidden === 'not declared by main') s.live.mainSpaces = [MOB];
      // MIA is on MPLAT's roster, and whether they are needed there depends on all the others.
      answers.add(JSON.stringify(await s.petition({ downstream_space: 'MOB' }, rovoFor(MIA, hidden === 'not browsable' ? ['PLAT', 'MOB'] : ['PLAT', 'MOB', 'MPLAT']))).replaceAll(/pet_\w+/g, ''));
    }
    assert.equal(answers.size, 1, `${hidden}: ${[...answers].join(' | ')}`);
  }
});

test('disclosure: whether an officer is on a hidden roster does not show in whether an exception is possible', async () => {
  for (const onRoster of [true, false]) {
    const h = brainHarness();
    h.graph.members.set(MOBILE_TEAM.teamAri, onRoster ? [MO, OFFICER] : [MO, MIA]);
    const s = await scene(h, analyzeRequest((r) => ({ ...r, pullRequest: { ...r.pullRequest, coAuthors: { accountIds: [], names: ['Ro Officer'] } } })));
    h.store.settingsValue = { ...DEFAULT_SETTINGS, riskProjectKey: 'RISK', overrideStatus: 'Risk Accepted', riskOfficers: [OFFICER.accountId] };
    assert.deepEqual((await policies(s, rovoFor(SPONSOR, ['PLAT', 'MOB']))).blockers.map((blocker) => blocker.can_request_exception), [true, true], `on the roster: ${onRoster}`);
    assert.deepEqual((await policies(s)).blockers.map((blocker) => blocker.can_request_exception), [!onRoster, !onRoster], 'those who may see it are told');
  }
});

test('disclosure: whether a hidden roster is large enough is hidden too', async () => {
  // MPLAT has two people. How many it would take, and whether one of them wrote part of it, tells nothing.
  for (const [approvals, coAuthors] of [[1, []], [2, []], [3, []], [2, [MIA.accountId]]] as const) {
    const s = await scene(brainHarness(), analyzeRequest((r) => ({ ...r, service: { ...r.service, approvals: { MPLAT: approvals } }, pullRequest: { ...r.pullRequest, coAuthors: { accountIds: [...coAuthors], names: [] } } })));
    const { merge_status, blockers } = await policies(s, rovoFor(SPONSOR, ['PLAT', 'MOB']));
    assert.deepEqual([merge_status, blockers[0]?.team_name, blockers[0]?.signers_roster], ['BLOCKED', WITHHELD, []]);
    assert.equal((await policies(s)).merge_status, approvals === 3 || coAuthors.length > 0 ? 'NEEDS_RISK_OFFICER' : 'BLOCKED', 'those who may see it are told');
  }
});

test('disclosure: spaces that only the pull request itself declares reveal nothing, to anybody', async () => {
  const s = await scene(brainHarness(), analyzeRequest((r) => ({ ...r, service: { ...r.service, configSource: 'PR_HEAD' } })));
  for (const principal of [agentFor(SPONSOR), rovoFor(SPONSOR, ['PLAT', 'MPLAT', 'MOB'])]) {
    const { blockers } = await policies(s, principal);
    assert.deepEqual(blockers.map((blocker) => [blocker.team_name, blocker.signers_roster]), [[WITHHELD, []], [WITHHELD, []]]);
    refused(await s.petition({}, principal), 'FORBIDDEN_SPACE');
  }
  assert.equal(s.h.comments.posted.length, 0);

  for (const declaration of ['PROPOSED', 'INVALID'] as const) {
    const answer = await simulate(s.h, simulated({ declaration }));
    assert.deepEqual([answer.estimated_signers, answer.will_block_merge, answer.impacted_downstream_spaces], [[], true, ['MPLAT', 'MOB']]);
  }
  s.h.gate.simulateReply = () => ok(simulated());
  assert.deepEqual(value(await call(s.h, rovoFor(SPONSOR, ['PLAT', 'MOB']), 'ripple_simulate_impact', simulateArgs)).estimated_signers, ['Ana Lead', 'Avi Dev']);
});

test('disclosure: what cannot be seen in a file, team or person name is spelled out', async () => {
  const hidden = chars(0x202e);
  const h = brainHarness();
  h.graph.members.set(MOBILE_TEAM.teamAri, [MO, person('712020:odd', `Odd${hidden}ity`)]);
  const s = await scene(h, analyzeRequest((r) => ({ ...r, service: { ...r.service, touched: { MPLAT: [`src/${hidden}a.ts`, `src/${'x'.repeat(390)}`] } } })));
  const verdict = must(s.live.verdict);
  s.live.verdict = { ...verdict, signoffRequirements: verdict.signoffRequirements.map((r) => ({ ...r, ownership: { ...r.ownership, teams: [{ ...MOBILE_TEAM, displayName: `Mo${chars(0x200b)}bile` }] } })) };
  const blocker = must((await policies(s)).blockers[0]);
  assert.equal(blocker.team_name, 'Mo\\u{200b}bile');
  assert.equal(blocker.files_touched[0], 'src/\\u{202e}a.ts');
  assert.equal(must(blocker.files_touched[1]).length, 200);
  assert.ok(blocker.signers_roster.includes('Odd\\u{202e}ity'));
  h.graph.members.set(MOBILE_TEAM.teamAri, [person('712020:odd', `Odd${hidden}ity`)]);
  assert.ok((await simulate(h, simulated())).estimated_signers.includes('Odd\\u{202e}ity'));
  assert.equal(spelledOut('Zoë – ordinary (名前)'), 'Zoë – ordinary (名前)');
  for (const code of [0x2800, 0x1d159, 0x13441, 0x13442, 0xfffc, 0xa0, 0x2003, 0x3000, 0x3164, 0x200b, 0x202e, 0xe0041, 0x0a]) assert.equal(spelledOut(`a${chars(code)}b`), `a${chars(0x5c)}u{${code.toString(16)}}b`);
  for (let pad = 0; pad < 3; pad += 1) assert.doesNotMatch(spelledOut('x'.repeat(197 + pad) + chars(0x1f600).repeat(5)), /[\ud800-\udbff](?![\udc00-\udfff])/, 'never half a character');
});

test('policies: the owner is named by team, then by lead, then not at all', async () => {
  const s = await scene();
  const verdict = must(s.live.verdict);
  const [first, second] = verdict.signoffRequirements;
  const named = async (ownership: object) => {
    s.live.verdict = { ...verdict, signoffRequirements: [{ ...must(first), ownership: { ...must(first).ownership, ...ownership } }, must(second)] };
    return (await policies(s)).blockers[0]?.team_name;
  };
  assert.equal(await named({ teams: [MOBILE_TEAM, APP_TEAM] }), 'Mobile / Apps');
  assert.equal(await named({ teams: [] }), 'Mo Lead');
  assert.equal(await named({ teams: [], lead: null }), 'Unresolved owner');
});

// --- ripple_simulate_impact -------------------------------------------------------

const simulate = async (h: BrainHarness, reply: SimulateResponse) => {
  h.gate.simulateReply = () => ok(reply);
  return value(await call(h, agentFor(SPONSOR), 'ripple_simulate_impact', simulateArgs));
};

test('simulate: rules, spaces and a live estimate of the signers, distinct and sorted', async () => {
  const h = brainHarness();
  h.graph.members.set(APP_TEAM.teamAri, [APP_LEAD, MIA]);
  assert.deepEqual(await simulate(h, simulated()), {
    triggered_rules: ['D3.auth-token'],
    impacted_downstream_spaces: ['MPLAT', 'MOB'],
    will_block_merge: true,
    estimated_signers: ['Ana Lead', 'Mia Dev', 'Mo Lead'],
  });
  assert.deepEqual(h.gate.simulated, [{ v: 'v1', workspace: 'acme', repoSlug: 'auth-service', diff: DIFF }]);
  assert.equal(h.store.petitionWrites.length + h.store.audit.length + h.comments.posted.length + h.store.claims.size + h.store.analyses.size, 0, 'it stores nothing');
});

test('simulate: an invalid ripple.yml blocks and says so; nothing affected does not block', async () => {
  const h = brainHarness();
  const invalid = await simulate(h, simulated({ declaration: 'INVALID', affected: [], rules: ['D3.auth-token'] }));
  assert.deepEqual([invalid.will_block_merge, invalid.triggered_rules], [true, ['D3.auth-token', INVALID_CONFIG_RULE]]);
  for (const declaration of ['VALID', 'ABSENT'] as const) {
    const free = await simulate(h, simulated({ declaration, affected: [], rules: [] }));
    assert.deepEqual(free, { triggered_rules: [], impacted_downstream_spaces: [], will_block_merge: false, estimated_signers: [] });
  }
});

test('simulate: a service space that Jira does not know blocks the merge, even if no other space is affected', async () => {
  const h = brainHarness();
  const none = { rules: ['D3.auth-token'], affected: [] };
  assert.deepEqual((await simulate(h, simulated(none))).will_block_merge, false);
  const gone = await simulate(h, simulated({ ...none, serviceSpace: space('GONE') }));
  assert.deepEqual([gone.will_block_merge, gone.triggered_rules], [true, ['D3.auth-token', INVALID_CONFIG_RULE]]);
  // One that the diff itself would introduce is not looked up for whoever wrote it, so it counts as unknown.
  // Neither can be read one that main removed and the branch may still have.
  for (const declaration of ['PROPOSED', 'REMOVED'] as const) {
    assert.equal((await simulate(h, simulated({ ...none, declaration, serviceSpace: null }))).will_block_merge, true);
    assert.equal((await simulate(h, simulated({ declaration, rules: [], affected: [], serviceSpace: null }))).will_block_merge, false);
  }
  // With nothing triggered there is no analysis to fail, and it need not be known.
  assert.equal((await simulate(h, simulated({ rules: [], affected: [], serviceSpace: space('GONE') }))).will_block_merge, false);
  // Not knowing is not "harmless".
  h.spaces.failure = { kind: 'UNAVAILABLE', message: 'HTTP 503' };
  h.gate.simulateReply = () => ok(simulated(none));
  refused(await call(h, agentFor(SPONSOR), 'ripple_simulate_impact', simulateArgs), 'UPSTREAM_UNAVAILABLE', true);
});

test('simulate: text that is not a diff is INVALID_INPUT and tells the agent what to send', async () => {
  const s = await scene();
  s.h.gate.simulateReply = () => ok({ v: 'v1', outcome: 'NOT_A_DIFF' });
  assert.match(refused(await s.run(agentFor(SPONSOR), 'ripple_simulate_impact', simulateArgs), 'INVALID_INPUT'), /git diff .*origin\/main\.\.\.HEAD/);
});

test('estimate: the last VERIFIED roster stands in when the graph cannot answer, for less than 7 days', async () => {
  const h = brainHarness();
  await analyse(h);
  assert.deepEqual([...h.store.rosterEstimates.keys()], ['MPLAT', 'MOB'], 'the worker keeps every VERIFIED roster');
  h.graph.failure = { kind: 'NO_ACTOR', message: 'nobody to act as' };
  const resolvedAt = h.clock.now.getTime();
  const estimated = async (age: number) => {
    h.clock.now = new Date(resolvedAt + age);
    return (await simulate(h, simulated())).estimated_signers;
  };
  assert.deepEqual(await estimated(0), ['Ana Lead', 'Avi Dev', 'Mia Dev', 'Mo Lead']);
  assert.deepEqual(await estimated(ROSTER_ESTIMATE_MAX_AGE_MS - 1), ['Ana Lead', 'Avi Dev', 'Mia Dev', 'Mo Lead']);
  assert.deepEqual(await estimated(ROSTER_ESTIMATE_MAX_AGE_MS), []);
});

test('estimate: a live answer beats the stored one, and every failure only leaves people out', async () => {
  const h = brainHarness();
  await h.store.putRosterEstimate({ v: 'v1', spaceKey: MPLAT, members: [OTHER], resolvedAt: h.clock.now.toISOString() as never });
  assert.deepEqual((await simulate(h, simulated({ affected: [{ spaceKey: MPLAT, approvals: 1 }] }))).estimated_signers, ['Mia Dev', 'Mo Lead']);

  h.graph.members.delete(MOBILE_TEAM.teamAri);
  assert.deepEqual((await simulate(h, simulated())).estimated_signers, ['Ana Lead', 'Avi Dev', 'Olga Other'], 'MPLAT is no longer VERIFIED');

  h.spaces.failure = { kind: 'UNAVAILABLE', message: 'HTTP 503' };
  assert.deepEqual((await simulate(h, simulated())).estimated_signers, ['Olga Other']);

  h.store.getRosterEstimate = async () => {
    throw new Error('kvs is down');
  };
  const nothing = await simulate(h, simulated());
  assert.deepEqual([nothing.estimated_signers, nothing.will_block_merge], [[], true]);
});

test('worker: a DEGRADED roster is not kept as an estimate, and failing to keep one changes nothing', async () => {
  const degraded = brainHarness();
  degraded.graph.members.delete(MOBILE_TEAM.teamAri);
  await analyse(degraded);
  assert.deepEqual([...degraded.store.rosterEstimates.keys()], ['MOB']);

  const expected = await analyse(brainHarness());
  const broken = brainHarness();
  broken.store.indexFailure = 'kvs is down';
  assert.deepEqual(await analyse(broken), expected);
  assert.deepEqual([broken.consentTasks.created.length, broken.store.consents.size], [2, 2], 'a lost index entry does not cost the card');
  assert.equal(broken.gate.pushed.length, 1);
});

// --- ripple_petition_consent: the happy path -------------------------------------

test('petition: posts one comment on the card, records it, and seals exactly what was asked', async () => {
  const s = await scene();
  const url = 'https://bitbucket.org/acme/auth-service/pipelines/results/12';
  const output = value(await s.petition({ migration_strategy: 'Nothing to do before 2026-12-31; refresh tokens keep working.', automated_test_evidence_url: url }));
  const issueKey = cardOf(s.h, MPLAT);
  assert.deepEqual(output, { petition_id: petitionId(s.key, MPLAT), jira_issue_key: issueKey, status: 'PENDING_HUMAN_REVIEW' });
  assert.equal(petitionConsentOutputSchema.safeParse(output).success, true);
  assert.deepEqual(s.h.comments.posted.map((comment) => comment.issueKey), [issueKey]);

  const record = must(petitionOf(s));
  assert.deepEqual(s.h.store.petitionWrites.map((write) => write.state), ['OPENED', 'POSTING', 'POSTED']);
  assert.deepEqual(
    [record.state, record.attempt, record.commentId, record.agent, record.credential, record.onBehalfOf, record.issueKey, record.justification, record.evidenceUrl],
    ['POSTED', 1, '10001', "Sam Sponsor's agent", 'token 0123456789abcdef', SPONSOR.accountId, issueKey, WHY, url],
  );
  const [event] = s.h.store.audit.filter((entry) => entry.kind === 'AGENT_PETITIONED');
  assert.ok(event && auditHolds(event, TEST_KEY));
  const { contentHash, ...facts } = event.detail;
  assert.deepEqual(facts, { petitionId: output.petition_id, issueKey, spaceKey: 'MPLAT', headSha: s.key.headSha, agent: "Sam Sponsor's agent", credential: 'token 0123456789abcdef', onBehalfOf: SPONSOR.accountId, attempt: 1 });
  assert.match(String(contentHash), /^[0-9a-f]{64}$/);

  assert.equal(contentHash, hashOf(record));
});

const hashOf = contentHash;

test('petition: the sealed hash covers all three texts, and nothing else', async () => {
  const s = await scene();
  value(await s.petition({ migration_strategy: 'Nothing to do before the end of the year.', automated_test_evidence_url: 'https://ci.example/1' }));
  const record = must(petitionOf(s));
  for (const change of [{ justification: `${record.justification}.` }, { migrationStrategy: null }, { migrationStrategy: `${record.migrationStrategy}.` }, { evidenceUrl: null }, { evidenceUrl: 'https://ci.example/2' }]) {
    assert.notEqual(hashOf({ ...record, ...change }), hashOf(record), JSON.stringify(change));
  }
  // The same words in another field are another petition.
  assert.notEqual(hashOf({ ...record, justification: 'a', migrationStrategy: 'b' }), hashOf({ ...record, justification: 'b', migrationStrategy: 'a' }));
  assert.equal(hashOf({ ...record, agent: 'Other', onBehalfOf: OTHER.accountId }), hashOf(record));
});

test('petition: the id depends on the commit and the space, and on nothing the agent says', async () => {
  const s = await scene();
  const first = value(await s.petition()).petition_id;
  assert.notEqual(value(await s.petition({ downstream_space: 'MOB' })).petition_id, first);
  assert.equal(value(await (await scene()).petition({ justification: 'Entirely different words, same commit.' })).petition_id, first);
});

// --- each step, in order ----------------------------------------------------------

test('petition: every refusal comes before the next one, and nothing is posted until the last', async () => {
  const s = await scene(brainHarness(), analyzeRequest((r) => ({ ...r, service: { ...r.service, approvals: { MPLAT: 2 } } })));
  const { h, key, live } = s;
  const two = must(live.verdict);
  const card = cardOf(h, MPLAT);
  const shown = must(h.store.consents.get(card));
  const args = { pr_id: `${REPO}#7@${NEW_SHA}`, justification: ' '.repeat(40) };
  let allowed = false;
  let visible = false;
  const principal: AgentPrincipal = { ...agentFor(SPONSOR), mayAccess: async () => ok(allowed), maySeeSpace: async () => ok(visible) };
  const existing = (change: Partial<PetitionRecord>): PetitionRecord => ({
    v: 'v1', id: petitionId(key, MPLAT), key, spaceKey: MPLAT, issueKey: card, state: 'POSTED', attempt: 1, agent: 'Other agent', credential: 'token other', onBehalfOf: OTHER.accountId,
    justification: WHY, migrationStrategy: null, evidenceUrl: null, commentId: null, updatedAt: h.clock.now.toISOString() as PetitionRecord['updatedAt'], ...change,
  });
  const petitionKey = BRAIN_STORAGE.petition(key, MPLAT, 1);
  const url = analyzeRequest().pullRequest.url;

  // Everything is wrong at once; then one thing after the other is put right.
  live.verdict = { ...two, signoffRequirements: two.signoffRequirements.map(({ approvals: _two, ...rest }) => rest) };
  live.signed = [signed(MPLAT, MO), signed(MOB, SPONSOR)];
  h.store.petitions.set(petitionKey, existing({}));
  await editAnalysis(s, { authorAccountId: null, url: `https://bitbucket.org/${'x'.repeat(30_000)}` });
  h.store.consents.set(card, { ...shown, spaceKey: MOB });
  const deciding = BRAIN_STORAGE.deciding(key, SPONSOR.accountId);
  h.store.claims.add(deciding);
  const others = Array.from({ length: MAX_PETITIONS_PER_PR }, (_, n) => must(parseCommitSha(n.toString(16).padStart(40, '0'))));
  for (const headSha of others) await h.store.rememberPetitioned({ ...key, headSha }, MPLAT);
  const open = h.store.openPetition;
  // Somebody else's call is first, each time.
  h.store.openPetition = async () => false;
  const crowd = Array.from({ length: MAX_SPONSORS }, (_, n) => person(`712020:crowd-${n}`, `Crowd ${n}`).accountId);
  for (const id of crowd) await h.store.addSponsor(key, id);
  h.comments.find = async () => err({ kind: 'FAILED', message: 'HTTP 503' });
  h.comments.failure = { kind: 'FAILED', message: 'HTTP 503' };
  const current = (value: boolean): typeof h.gate.statusReply => (request) => ok({ v: 'v1', key: request.key, current: value, state: 'SIGNOFF_REQUIRED', signed: [] });
  h.gate.statusReply = current(false);

  const steps: [string, McpToolErrorCode, boolean, () => unknown][] = [
    ['1 text', 'INVALID_INPUT', false, () => (args.justification = WHY)],
    ['2 access', 'NOT_FOUND', false, () => (allowed = true)],
    ['3 head', 'STALE_COMMIT', false, () => (args.pr_id = `${REPO}#7@${key.headSha}`)],
    ['4 state', 'NOT_BLOCKING', false, () => (live.verdict = two)],
    ['4 space', 'FORBIDDEN_SPACE', false, () => (visible = true)],
    ['4 author', 'NO_ELIGIBLE_SIGNER', false, () => editAnalysis(s, { authorAccountId: AUTHOR.accountId, coAuthors: { accountIds: [MIA.accountId], names: [] } })],
    ['5 signed', 'PRINCIPAL_ALREADY_SIGNED', false, () => (live.signed = [signed(MPLAT, MO)])],
    ['5 signing', 'PRINCIPAL_ALREADY_SIGNED', false, () => h.store.claims.delete(deciding)],
    ['6 other', 'ALREADY_PETITIONED', false, () => h.store.petitions.set(petitionKey, existing({ state: 'POSTING', onBehalfOf: SPONSOR.accountId }))],
    ['6 own', 'RATE_LIMITED', true, () => h.store.petitions.set(petitionKey, existing({ state: 'FAILED', updatedAt: h.clock.now.toISOString() as PetitionRecord['updatedAt'] }))],
    ['6 failed', 'RATE_LIMITED', true, () => h.store.petitions.set(petitionKey, existing({ state: 'FAILED', updatedAt: new Date(h.clock.now.getTime() - ATTEMPT_COOLDOWN_MS).toISOString() as PetitionRecord['updatedAt'] }))],
    ['6 signers', 'NO_ELIGIBLE_SIGNER', false, () => editAnalysis(s, { coAuthors: { accountIds: [], names: [] } })],
    ['size', 'INVALID_INPUT', false, () => editAnalysis(s, { url })],
    ['7 head', 'UPSTREAM_UNAVAILABLE', true, () => (h.gate.statusReply = current(true))],
    ['7 card', 'UPSTREAM_UNAVAILABLE', true, () => h.store.consents.set(card, shown)],
    ['7 comments', 'UPSTREAM_UNAVAILABLE', true, () => h.store.petitions.delete(petitionKey)],
    ['8 sponsors', 'RATE_LIMITED', false, () => h.store.sponsors.clear()],
    ['8 quota', 'RATE_LIMITED', false, () => h.store.petitioned.clear()],
    ['8 attempt', 'RATE_LIMITED', true, () => (h.store.openPetition = open)],
    ['9 post', 'UPSTREAM_UNAVAILABLE', true, () => ((h.comments.failure = null), later(s, ATTEMPT_COOLDOWN_MS), Reflect.deleteProperty(h.comments, 'find'))],
  ];
  for (const [step, code, retryable, repair] of steps) {
    const outcome = await s.petition(args, principal);
    assert.ok(!outcome.ok, step);
    assert.deepEqual([step, outcome.error.code, outcome.error.retryable], [step, code, retryable]);
    assert.equal(h.comments.posted.length, 0, step);
    if (step !== '9 post') assert.equal(h.store.petitionWrites.length, 0, `${step}: nothing was written`);
    await repair();
  }
  h.comments.duringPost = async () => {
    h.gate.statusReply = current(false);
    h.comments.duringPost = null;
  };
  refused(await s.petition(args, principal), 'STALE_COMMIT');
  assert.equal(h.comments.posted.length, 1, '10: the push landed while it was being posted');
  h.gate.statusReply = current(true);
  refused(await s.petition(args, principal), 'RATE_LIMITED', true);
  later(s, ATTEMPT_COOLDOWN_MS);
  value(await s.petition(args, principal));
  assert.equal(petitionOf(s)?.state, 'POSTED');
});

// --- step 1: text -------------------------------------------------------------------

test('step 1: text that is nothing but whitespace or invisible characters is refused, for both texts', async () => {
  const s = await scene();
  const blanks = [' '.repeat(40), '\n'.repeat(40), '\r\n'.repeat(20), '\t'.repeat(40), chars(0x200b).repeat(40), chars(0x2066, 0x2069).repeat(20), chars(0xfeff).repeat(30), `short${chars(0x200d).repeat(40)}`, chars(0x3164).repeat(40), chars(0x2800).repeat(40), chars(0x1d159).repeat(40), chars(0x13441).repeat(40), chars(0x13442).repeat(40), chars(0xfffc).repeat(40), chars(0x115f).repeat(40), chars(0xa0).repeat(40), chars(0x301).repeat(40), 'a b c d e f g h '.repeat(2)];
  for (const text of blanks) {
    assert.match(refused(await s.petition({ justification: text }), 'INVALID_INPUT'), /^justification: /);
    assert.match(refused(await s.petition({ migration_strategy: text }), 'INVALID_INPUT'), /^migration_strategy: /);
  }
  assert.match(refused(await s.petition({ justification: '\n'.repeat(10_000) }), 'INVALID_INPUT'), /^justification: must be at most 4000/);
  assert.equal(s.h.gate.inspected.length, 0, 'refused before anything is looked up');
});

test('sanitise: controls, direction overrides, zero-width and tag characters go; CRLF becomes LF; the rest stays', () => {
  const removed = [0x00, 0x07, 0x09, 0x0b, 0x1b, 0x7f, 0x85, 0x9f, 0x061c, 0x200b, 0x200c, 0x200d, 0x200e, 0x200f, 0x202a, 0x202b, 0x202c, 0x202d, 0x202e, 0x2060, 0x2064, 0x2066, 0x2067, 0x2068, 0x2069, 0xfeff, 0xfe0f, 0x3164, 0x034f, 0xe000, 0xfff9, 0xe0001, 0xe0041, 0xe007f];
  for (const code of removed) assert.equal(sanitise(`a${chars(code)}b`), code === 0x09 ? 'a b' : 'ab', `U+${code.toString(16)}`);
  const stacked = sanitise(`x${chars(0x336).repeat(50)}y`);
  assert.equal(stacked, `x${chars(0x336).repeat(4)}y`, 'marks may accent a letter, not bury the line');
  assert.equal(sanitise(`a${String.fromCharCode(0xd800)}b`), 'ab', 'half a surrogate pair is not text');
  assert.equal(sanitise('a\r\nb\rc\nd'), 'a\nb\nc\nd');
  assert.equal(sanitise(`a${chars(0x2028)}b${chars(0x2029)}c`), 'a\nb\nc');
  assert.equal(sanitise(`  a b  \n`), 'a b');
  assert.equal(sanitise(`e${chars(0x301)}`), chars(0xe9), 'NFC');
  for (const code of [0xa0, 0x1680, 0x2002, 0x2003, 0x200a, 0x202f, 0x205f, 0x3000]) assert.equal(sanitise(`a${chars(code)}b`), 'a b', `U+${code.toString(16)}`);
  const ordinary = `Zoë says: 5 < 6 & "quotes" – ${chars(0x1f600)} [link](https://x) @mia {panel} *bold*`;
  assert.equal(sanitise(ordinary), ordinary);
});

test('sanitise: at most 60 lines, whatever is sent, and no words are lost', () => {
  const bomb = sanitise(`first${'\n'.repeat(10_000)}last`);
  assert.ok(bomb.split('\n').length <= MAX_PETITION_LINES && bomb.startsWith('first') && bomb.endsWith('last'));
  const words = Array.from({ length: 500 }, (_, n) => `w${n}`);
  const lines = sanitise(words.join('\r\n')).split('\n');
  assert.equal(lines.length, MAX_PETITION_LINES);
  assert.deepEqual(lines.join(' ').split(' '), words);
  assert.equal(sanitise(words.slice(0, 60).join('\n')).split('\n').length, 60);
});

// --- step 2: which repository --------------------------------------------------------


test('step 2: a number alone is enough only for a token that lists exactly one repository', async () => {
  const s = await scene();
  assert.equal(value(await s.petition({ pr_id: '7' })).jira_issue_key, cardOf(s.h, MPLAT));
  assert.deepEqual(s.h.gate.inspected.map(({ workspace, repoSlug, prId }) => [workspace, repoSlug, prId]), [['acme', 'auth-service', 7]]);
  refused(await s.petition({ pr_id: '8' }), 'NOT_FOUND');
});

test('step 2: AMBIGUOUS_PR lists the forms the token could mean, in order, without looking any of them up', async () => {
  const s = await scene();
  const message = refused(await s.petition({ pr_id: '7' }, agentFor(SPONSOR, [REPO, 'acme/aardvark'])), 'AMBIGUOUS_PR');
  assert.ok(message.includes('acme/aardvark#7, acme/auth-service#7'), message);
  // Rovo has no list. It is told the form, and learns nothing about what exists.
  for (const who of [rovoFor(SPONSOR, ['PLAT', 'MPLAT']), agentFor(SPONSOR, [])]) {
    assert.match(refused(await s.petition({ pr_id: '7' }, who), 'AMBIGUOUS_PR'), /workspace\/repository#7/);
    assert.equal(await JSON.stringify(await s.petition({ pr_id: '7' }, who)), JSON.stringify(await s.petition({ pr_id: '7', downstream_space: 'NOPE' }, who)));
  }
  assert.equal(s.h.gate.inspected.length, 0);
  value(await s.petition({ pr_id: `${REPO}#7` }, rovoFor(SPONSOR, ['PLAT', 'MPLAT'])));
});

// --- steps 3 to 5 -----------------------------------------------------------------

test('step 3: a pinned commit must be the live head, and the refusal names the head', async () => {
  const s = await scene();
  assert.ok(refused(await s.petition({ pr_id: `${REPO}#7@${NEW_SHA}` }), 'STALE_COMMIT').includes(s.key.headSha));
  refused(await s.petition({ pr_id: `7@${NEW_SHA}` }), 'STALE_COMMIT');
  value(await s.petition({ pr_id: `7@${s.key.headSha}` }));
});

test('step 4: NOT_BLOCKING unless this space is still short of signatures on an intact, undecided commit', async () => {
  const s = await scene();
  refused(await s.petition({ downstream_space: 'NOPE' }), 'NOT_BLOCKING');
  for (const state of ['ANALYSIS_PENDING', 'ANALYSIS_FAILED', 'NO_SENSITIVE_SURFACE', 'NOT_IN_CATALOG', 'CLEARED', 'RISK_ACCEPTED', 'RETARGETED']) {
    s.live.state = state;
    refused(await s.petition(), 'NOT_BLOCKING');
  }
  s.live.state = 'SIGNOFF_REQUIRED';
  s.live.intact = false;
  refused(await s.petition(), 'NOT_BLOCKING');
  s.live.intact = true;
  s.live.signed = [signed(MPLAT, MO)];
  refused(await s.petition(), 'NOT_BLOCKING');
  s.live.signed = [signed(MOB, APP_LEAD)];
  value(await s.petition());
  assert.equal(s.h.comments.posted.length, 1);
});

test('step 4: NO_ELIGIBLE_SIGNER when ownership is unverified, or everybody on the roster is excluded', async () => {
  const degraded = brainHarness();
  degraded.graph.members.delete(MOBILE_TEAM.teamAri);
  refused(await (await scene(degraded)).petition(), 'NO_ELIGIBLE_SIGNER');

  const all = { coAuthors: { accountIds: [MO.accountId], names: ['Mia Dev'] } };
  refused(await (await scene(brainHarness(), analyzeRequest((r) => ({ ...r, pullRequest: { ...r.pullRequest, ...all } })))).petition(), 'NO_ELIGIBLE_SIGNER');

  // The person the agent acts for would be out as soon as it petitions. They are the only one left, and can
  // sign: "nobody can" would send them after an override.
  const s = await scene(brainHarness(), analyzeRequest((r) => ({ ...r, pullRequest: { ...r.pullRequest, coAuthors: { accountIds: [MO.accountId], names: [] } } })));
  assert.match(refused(await s.petition({}, agentFor(MIA)), 'PRINCIPAL_NEEDED'), /^MPLAT cannot be signed without/);
  assert.deepEqual(await sponsors(s.h.store, s.key), new Set(), 'and refusing it puts nobody out');
  assert.equal((await panelSignoff(s, 'MPLAT', MIA)).outcome, 'RECORDED');
  value(await s.petition());

  const unknown = await scene();
  unknown.h.store.finished.clear();
  unknown.h.store.analyses.clear();
  refused(await unknown.petition(), 'UPSTREAM_UNAVAILABLE', true);
});

test('step 6: PRINCIPAL_NEEDED when losing the person it acts for would leave a space, this one or another, short of signers', async () => {
  // MPLAT needs both of its people.
  const s = await scene(brainHarness(), analyzeRequest((r) => ({ ...r, service: { ...r.service, approvals: { MPLAT: 2 } } })));
  assert.match(refused(await s.petition({}, agentFor(MIA)), 'PRINCIPAL_NEEDED'), /^MPLAT cannot be signed without/);
  assert.match(refused(await s.petition({ downstream_space: 'MOB' }, agentFor(MIA)), 'PRINCIPAL_NEEDED'), /^MPLAT /);
  assert.deepEqual([s.h.comments.posted.length, (await sponsors(s.h.store, s.key)).size], [0, 0]);
  value(await s.petition({}, agentFor(SPONSOR)));

  // One signature later only MIA is left, and only she is needed.
  s.live.signed = [signed(MPLAT, MO)];
  refused(await s.petition({ downstream_space: 'MOB' }, agentFor(MIA)), 'PRINCIPAL_NEEDED');
  value(await s.petition({ downstream_space: 'MOB' }, agentFor(APP_LEAD)));

  // A space that nobody could complete anyway is no reason to refuse.
  const hopeless = brainHarness();
  hopeless.graph.members.set(MOBILE_TEAM.teamAri, [MO]);
  const h2 = await scene(hopeless, analyzeRequest((r) => ({ ...r, service: { ...r.service, approvals: { MPLAT: 3 } } })));
  value(await h2.petition({ downstream_space: 'MOB' }, agentFor(MO)));
  // Neither is one that has all it needs.
  const done = await scene(brainHarness(), analyzeRequest((r) => ({ ...r, service: { ...r.service, approvals: { MPLAT: 1 } } })));
  done.live.signed = [signed(MPLAT, MO)];
  value(await done.petition({ downstream_space: 'MOB' }, agentFor(MIA)));
});

test('step 5: whoever signed any space of this commit may not petition for any other', async () => {
  const s = await scene();
  s.live.signed = [signed(MOB, SPONSOR)];
  refused(await s.petition(), 'PRINCIPAL_ALREADY_SIGNED');
  value(await s.petition({}, agentFor(OTHER)));
});

// --- step 6: one petition per commit and space ------------------------------------

test('step 6: repeating a petition returns the first one unchanged and posts nothing', async () => {
  const s = await scene();
  const first = await s.petition();
  const stored = petitionOf(s);
  const audits = s.h.store.audit.length;
  s.h.clock.now = new Date(s.h.clock.now.getTime() + 3600_000);
  assert.deepEqual(await s.petition(), first);
  assert.deepEqual(await s.petition({ justification: 'Other words for the same commit and space.' }), first);
  assert.deepEqual([s.h.comments.posted.length, s.h.store.audit.length, petitionOf(s)], [1, audits, stored]);
});

test('step 6: another principal is told ALREADY_PETITIONED only once the owners have really been asked', async () => {
  const s = await scene();
  value(await s.petition());
  refused(await s.petition({}, agentFor(OTHER)), 'ALREADY_PETITIONED');
  // Being posted: nobody knows yet whether they will be.
  await setState(s, 'POSTING');
  refused(await s.petition({}, agentFor(OTHER)), 'RATE_LIMITED', true);
  refused(await s.petition(), 'RATE_LIMITED', true);
  // Failed, died while posting, or void because the commit went and came back: anybody may ask.
  for (const [state, wait] of [['FAILED', ATTEMPT_COOLDOWN_MS], ['POSTING', POSTING_STUCK_MS], ['VOID', ATTEMPT_COOLDOWN_MS]] as const) {
    const taken = await scene();
    value(await taken.petition());
    // A void petition may have stood for long before: the minute counts from its end.
    if (state === 'VOID') later(taken, 3_600_000);
    await setState(taken, state);
    later(taken, wait - 1);
    refused(await taken.petition({}, agentFor(OTHER)), 'RATE_LIMITED', true);
    later(taken, 1);
    value(await taken.petition({}, agentFor(OTHER)));
    assert.deepEqual([petitionOf(taken)?.state, petitionOf(taken)?.onBehalfOf, petitionOf(taken)?.attempt], ['POSTED', OTHER.accountId, 2], state);
  }
});

test('step 6: one that died while posting and was then ended can be made again a minute later', async () => {
  const s = await scene();
  value(await s.petition());
  later(s, POSTING_STUCK_MS);
  await setState(s, 'POSTING');
  await setState(s, 'VOID');
  later(s, ATTEMPT_COOLDOWN_MS - 1);
  refused(await s.petition(), 'RATE_LIMITED', true);
  later(s, 1);
  value(await s.petition());
});

test('step 6: two concurrent calls post once', async () => {
  for (const principals of [[SPONSOR, SPONSOR], [SPONSOR, OTHER]] as const) {
    const s = await scene();
    const outcomes = await Promise.all(principals.map((who) => s.petition({}, agentFor(who))));
    assert.equal(s.h.comments.posted.length, 1);
    assert.equal(outcomes.filter((outcome) => outcome.ok).length, 1);
    refused(must(outcomes.find((outcome) => !outcome.ok)), 'RATE_LIMITED', true);
    assert.equal(s.h.store.audit.filter((event) => event.kind === 'AGENT_PETITIONED').length, 1);
  }
});

test('step 6: a crash while posting recovers after two minutes, and then never posts twice at once', async () => {
  const s = await scene();
  s.h.comments.duringPost = async () => {
    throw new Error('invocation killed');
  };
  refused(await s.petition(), 'INTERNAL');
  assert.deepEqual([petitionOf(s)?.state, s.h.comments.posted.length], ['POSTING', 0]);
  s.h.comments.duringPost = null;

  refused(await s.petition(), 'RATE_LIMITED', true);
  s.h.clock.now = new Date(s.h.clock.now.getTime() + POSTING_STUCK_MS - 1);
  refused(await s.petition(), 'RATE_LIMITED', true);
  assert.equal(s.h.comments.posted.length, 0);

  s.h.clock.now = new Date(s.h.clock.now.getTime() + 1);
  const outcomes = await Promise.all([s.petition(), s.petition(), s.petition()]);
  assert.deepEqual([s.h.comments.posted.length, outcomes.filter((outcome) => outcome.ok).length], [1, 1]);
  assert.deepEqual([petitionOf(s)?.state, petitionOf(s)?.attempt], ['POSTED', 2]);
});

test('step 6: ten attempts, a minute apart, and no more', async () => {
  const s = await scene();
  s.h.comments.failure = { kind: 'FAILED', message: 'HTTP 503' };
  refused(await s.petition(), 'UPSTREAM_UNAVAILABLE', true);
  refused(await s.petition(), 'RATE_LIMITED', true);
  s.h.comments.find = async () => ok(null);
  for (let attempt = 2; attempt <= MAX_PETITION_ATTEMPTS; attempt += 1) {
    later(s, ATTEMPT_COOLDOWN_MS);
    refused(await s.petition(), 'UPSTREAM_UNAVAILABLE', true);
    assert.deepEqual([petitionOf(s)?.state, petitionOf(s)?.attempt], ['FAILED', attempt]);
  }
  s.h.comments.failure = null;
  later(s, ATTEMPT_COOLDOWN_MS);
  refused(await s.petition(), 'UPSTREAM_UNAVAILABLE');
  refused(await s.petition({}, agentFor(OTHER)), 'UPSTREAM_UNAVAILABLE');
  assert.equal(s.h.comments.posted.length, 0);
  assert.deepEqual(await sponsors(s.h.store, s.key), new Set([SPONSOR.accountId]), 'one more who asks in vain keeps their say');
});

test('step 7: an answer lost on the way back: the comment is marked void before there is a second one', async () => {
  const s = await scene();
  s.h.comments.losesAnswers = true;
  refused(await s.petition(), 'UPSTREAM_UNAVAILABLE', true);
  assert.deepEqual([petitionOf(s)?.state, petitionOf(s)?.commentId, s.h.comments.posted.length], ['FAILED', null, 1]);
  s.h.comments.losesAnswers = false;
  later(s, ATTEMPT_COOLDOWN_MS);
  value(await s.petition({ justification: 'Somebody else now asks, in other words.' }, agentFor(OTHER)));
  assert.deepEqual([liveComments(s), petitionOf(s)?.commentId], [['10002'], '10002']);
  // Each names who asked, and says what they said, and has its own entry: nobody's words are put in another's place.
  const [first, second] = [must(s.h.comments.replaced[0]).body, must(s.h.comments.posted[1]).body];
  assert.ok(textOf(first).startsWith('VOID') && textOf(first).includes(WHY) && mentioned(first).includes(SPONSOR.accountId) && !mentioned(first).includes(OTHER.accountId));
  assert.ok(textOf(second).includes('Somebody else now asks') && !textOf(second).includes(WHY) && mentioned(second).includes(OTHER.accountId) && !mentioned(second).includes(SPONSOR.accountId));
  assert.deepEqual(
    s.h.store.audit.map((event) => [event.kind, event.detail['attempt'], event.detail['onBehalfOf']]),
    [['AGENT_PETITIONED', 1, SPONSOR.accountId], ['AGENT_PETITION_VOIDED', 1, SPONSOR.accountId], ['AGENT_PETITIONED', 2, OTHER.accountId]],
  );
  assert.equal(s.h.store.audit.at(-1)?.detail['contentHash'], hashOf(must(petitionOf(s))));
});

test('step 7: while an earlier comment cannot be found or marked, there is no other, and the attempt costs nothing', async () => {
  for (const broken of ['find', 'replace'] as const) {
    const s = await scene();
    s.h.comments.losesAnswers = true;
    refused(await s.petition(), 'UPSTREAM_UNAVAILABLE', true);
    s.h.comments.losesAnswers = false;
    later(s, ATTEMPT_COOLDOWN_MS);
    s.h.comments[broken] = (async () => err({ kind: 'FAILED', message: 'HTTP 503' })) as never;
    refused(await s.petition(), 'UPSTREAM_UNAVAILABLE', true);
    assert.deepEqual([s.h.comments.posted.length, petitionOf(s)?.attempt], [1, 1], broken);
    Reflect.deleteProperty(s.h.comments, broken);
    later(s, ATTEMPT_COOLDOWN_MS);
    value(await s.petition());
    assert.deepEqual([liveComments(s), petitionOf(s)?.attempt], [['10002'], 2], broken);
  }
});

test('step 8: a call that is refused after it has opened an attempt leaves nothing of it in anybody\'s way', async () => {
  // Sam is asked for, but the answer is lost. Olga's call then gets as far as it can without being asked for.
  for (const refusal of ['card moved', 'needed', 'signing', 'died'] as const) {
    const s = await scene(brainHarness(), refusal === 'needed' ? analyzeRequest((r) => ({ ...r, service: { ...r.service, approvals: { MPLAT: 2 } } })) : analyzeRequest());
    s.h.comments.losesAnswers = true;
    refused(await s.petition(), 'UPSTREAM_UNAVAILABLE', true);
    s.h.comments.losesAnswers = false;
    later(s, ATTEMPT_COOLDOWN_MS);
    const who = refusal === 'needed' ? MIA : OTHER;
    const open = s.h.store.openPetition.bind(s.h.store);
    const card = cardOf(s.h, MPLAT);
    s.h.store.openPetition = async (record) => {
      const opened = await open(record);
      if (refusal === 'card moved') s.h.store.consents.set(card, { ...must(s.h.store.consents.get(card)), key: { ...s.key, headSha: must(parseCommitSha(NEW_SHA)) } });
      if (refusal === 'signing') await s.h.store.claimOnce(BRAIN_STORAGE.deciding(s.key, who.accountId));
      if (refusal === 'died') s.h.store.getConsent = async () => Promise.reject(new Error('invocation killed'));
      return opened;
    };
    const words = 'The words of somebody who was never asked for.';
    const outcome = refusal === 'needed' ? await s.petition({ justification: words, downstream_space: 'MOB' }, agentFor(who)) : await s.petition({ justification: words }, agentFor(who));
    assert.ok(!outcome.ok, refusal);
    Reflect.deleteProperty(s.h.store, 'getConsent');
    assert.ok(s.h.comments.posted.concat(s.h.comments.replaced).every(({ body }) => !textOf(body).includes(words)), refusal);
    assert.ok(!s.h.store.audit.some((event) => event.detail['onBehalfOf'] === who.accountId), refusal);
    // The card moves on: Sam's comment says so, in Sam's words, and nothing is said of the other.
    s.h.gate.statusReply = (request) => ok({ v: 'v1', key: request.key, current: request.key.headSha === NEW_SHA, state: 'SIGNOFF_REQUIRED', signed: [] });
    later(s, POSTING_STUCK_MS);
    await analyse(s.h, analyzeRequest(atSha(NEW_SHA)));
    await consentView(s.h.deps, card, MO.accountId);
    assert.deepEqual(liveComments(s), [], refusal);
    assert.deepEqual(s.h.store.audit.filter((event) => event.kind === 'AGENT_PETITION_VOIDED').map((event) => [event.detail['attempt'], event.detail['onBehalfOf']]), [[1, SPONSOR.accountId]], refusal);
    assert.ok(s.h.comments.replaced.every(({ body }) => textOf(body).includes(WHY)));
  }
});

test('step 8: after a refusal the next call need not wait, and the refused attempt stays out of the log for good', async () => {
  const s = await scene();
  const card = cardOf(s.h, MPLAT);
  const open = s.h.store.openPetition.bind(s.h.store);
  s.h.store.openPetition = async (record) => {
    const shown = must(s.h.store.consents.get(card));
    s.h.store.consents.set(card, { ...shown, key: { ...s.key, headSha: must(parseCommitSha(NEW_SHA)) } });
    return open(record);
  };
  refused(await s.petition(), 'UPSTREAM_UNAVAILABLE', true);
  assert.equal(petitionOf(s)?.state, 'REFUSED');
  s.h.store.openPetition = open;
  value(await s.petition());
  assert.equal(petitionOf(s)?.attempt, 2);
  await analyse(s.h, analyzeRequest(atSha(NEW_SHA)));
  assert.deepEqual(s.h.store.audit.map((event) => [event.kind, event.detail['attempt']]), [['AGENT_PETITIONED', 2], ['AGENT_PETITION_VOIDED', 2]]);
});

test('step 8: places for sponsors that fill up at the last moment are not exceeded: a place beyond the last would bar nobody', async () => {
  const s = await scene();
  const open = s.h.store.openPetition.bind(s.h.store);
  s.h.store.openPetition = async (record) => {
    for (let n = 0; n < MAX_SPONSORS; n += 1) await s.h.store.addSponsor(s.key, person(`712020:late-${n}`, 'x').accountId);
    return open(record);
  };
  refused(await s.petition(), 'RATE_LIMITED');
  assert.deepEqual([(await s.h.store.sponsorsOf(s.key)).length, s.h.comments.posted.length], [MAX_SPONSORS, 0]);
});

// --- step 7: the card -------------------------------------------------------------

test('step 7: a missing card is opened, for the petitioned space alone', async () => {
  const h = brainHarness();
  h.consentTasks.failure = { kind: 'FAILED', message: 'HTTP 503' };
  const s = await scene(h);
  assert.equal(h.store.consents.size, 0);
  refused(await s.petition(), 'UPSTREAM_UNAVAILABLE', true);
  h.consentTasks.failure = null;
  // The worker may still be at it, for as long as it can run.
  later(s, CARD_GRACE_MS - 1);
  refused(await s.petition(), 'UPSTREAM_UNAVAILABLE', true);
  assert.equal(h.consentTasks.created.length, 0);
  later(s, 1);
  const create = h.consentTasks.create.bind(h.consentTasks);
  h.consentTasks.create = async () => err({ kind: 'FAILED', message: 'HTTP 503' });
  refused(await s.petition(), 'UPSTREAM_UNAVAILABLE', true);
  h.consentTasks.create = create;
  // Whoever tried first may still be at it. Two cards for one space would split its signatures.
  refused(await s.petition(), 'UPSTREAM_UNAVAILABLE', true);
  later(s, 4 * 60_000);
  assert.equal(value(await s.petition()).jira_issue_key, cardOf(h, MPLAT));
  assert.deepEqual([h.consentTasks.created.length, h.store.consents.size], [1, 1]);
});

test('step 7: two at once open one card between them', async () => {
  const h = brainHarness();
  h.consentTasks.failure = { kind: 'FAILED', message: 'HTTP 503' };
  const s = await scene(h);
  h.consentTasks.failure = null;
  later(s, CARD_GRACE_MS);
  await Promise.all([s.petition(), s.petition(), s.petition({}, agentFor(OTHER))]);
  assert.equal(h.consentTasks.created.filter((issue) => issue.fields.project.key === 'MPLAT').length, 1);
});

test('step 7: a card that still shows another commit of the pull request moves to the head, and what stood on it is void', async () => {
  const s = await scene();
  value(await s.petition());
  later(s, 60_000);
  const next = await scene(s.h, analyzeRequest(atSha(NEW_SHA)));
  value(await next.petition());
  // Force-pushed back: the first commit is the head again, and no analysis runs for it.
  const card = cardOf(s.h, MPLAT);
  assert.equal(s.h.store.consents.get(card)?.key.headSha, NEW_SHA);
  s.h.gate.inspectReply = () => ok({ ...s.live });
  later(s, ATTEMPT_COOLDOWN_MS);
  refused(await s.petition({}, agentFor(OTHER)), 'UPSTREAM_UNAVAILABLE', true);
  s.h.gate.statusReply = (request) => ok({ v: 'v1', key: request.key, current: request.key.headSha === s.key.headSha, state: 'SIGNOFF_REQUIRED', signed: [] });
  value(await s.petition({}, agentFor(OTHER)));
  assert.equal(s.h.store.consents.get(card)?.key.headSha, s.key.headSha);
  assert.deepEqual([petitionOf(s)?.state, petitionOf(next)?.state], ['POSTED', 'VOID']);
  assert.equal((await panelSignoff(s, 'MPLAT', SPONSOR)).reason, 'PETITIONER_CANNOT_SIGN', 'the first sponsor is still out');
});

test('step 7: a card that somebody moves away meanwhile is not petitioned on', async () => {
  const s = await scene();
  const card = cardOf(s.h, MPLAT);
  const shown = must(s.h.store.consents.get(card));
  s.h.store.consents.set(card, { ...shown, key: { ...s.key, headSha: must(parseCommitSha('c'.repeat(40))) } });
  const put = s.h.store.putConsent.bind(s.h.store);
  // The worker, for the next commit, writes right after.
  s.h.store.putConsent = async (record) => (await put(record), put({ ...record, key: { ...s.key, headSha: must(parseCommitSha(NEW_SHA)) } }));
  refused(await s.petition(), 'UPSTREAM_UNAVAILABLE', true);
  assert.deepEqual([s.h.comments.posted.length, s.h.store.petitionWrites.length, (await sponsors(s.h.store, s.key)).size], [0, 0, 0]);
});

test('step 7: a card that is for another space is never written to', async () => {
  const s = await scene();
  const card = cardOf(s.h, MPLAT);
  s.h.store.consents.set(card, { ...must(s.h.store.consents.get(card)), spaceKey: MOB });
  refused(await s.petition(), 'UPSTREAM_UNAVAILABLE', true);
  assert.deepEqual([s.h.comments.posted.length, s.h.store.petitionWrites.length], [0, 0]);
});

// --- step 8: bounds ---------------------------------------------------------------

test('step 8: at most 20 petitions per pull request and space, over all commits; retries cost nothing', async () => {
  const h = brainHarness();
  for (let n = 1; n <= MAX_PETITIONS_PER_PR; n += 1) {
    h.clock.now = new Date(h.clock.now.getTime() + 60_000);
    const s = await scene(h, analyzeRequest(atSha(n.toString(16).padStart(40, '0'))));
    if (n === 1) {
      h.comments.failure = { kind: 'FAILED', message: 'HTTP 503' };
      refused(await s.petition(), 'UPSTREAM_UNAVAILABLE', true);
      h.comments.failure = null;
      later(s, ATTEMPT_COOLDOWN_MS);
    }
    value(await s.petition());
  }
  h.clock.now = new Date(h.clock.now.getTime() + 60_000);
  const last = await scene(h, analyzeRequest(atSha(NEW_SHA)));
  for (let n = 0; n < 2; n += 1) refused(await last.petition({}, agentFor(MIA)), 'RATE_LIMITED');
  assert.deepEqual([h.comments.posted.length, petitionOf(last)], [MAX_PETITIONS_PER_PR, undefined]);
  // A refusal must not cost MIA her say.
  assert.deepEqual(await sponsors(h.store, last.key), new Set());
  value(await last.petition({ downstream_space: 'MOB' }));
});

// --- steps 9 and 10, and the end of a petition ------------------------------------

test('step 9: a failed post leaves FAILED; the request is on record, and its sponsor is out, since the comment may exist', async () => {
  const s = await scene();
  s.h.comments.failure = { kind: 'FORBIDDEN', message: 'post comment: HTTP 403' };
  assert.doesNotMatch(refused(await s.petition({}, agentFor(MIA)), 'UPSTREAM_UNAVAILABLE', true), /403/);
  assert.deepEqual(s.h.store.petitionWrites.map((write) => write.state), ['OPENED', 'POSTING', 'FAILED']);
  assert.deepEqual(s.h.store.audit.map((event) => event.kind), ['AGENT_PETITIONED']);
  assert.deepEqual(await sponsors(s.h.store, s.key), new Set([MIA.accountId]));
});

const isVoided = (document: AdfDocument | undefined, original: AdfDocument | undefined): void => {
  const [warning, ...rest] = must(document).content;
  assert.ok(warning?.type === 'panel' && warning.attrs.panelType === 'warning');
  assert.equal(textOf({ type: 'doc', version: 1, content: [warning] }), 'VOID: this petition has ended, because a newer commit replaced this one or because it was made again. Nothing here was approved.');
  assert.deepEqual(rest, must(original).content, 'the rest of the comment is the same');
};

test('step 10: a push that lands while posting makes it STALE_COMMIT, and the comment says VOID', async () => {
  const s = await scene();
  s.h.comments.duringPost = async () => {
    s.h.gate.statusReply = (request) => ok({ v: 'v1', key: request.key, current: request.key.headSha === NEW_SHA, state: 'SIGNOFF_REQUIRED', signed: [] });
    s.h.comments.duringPost = null;
    // The worker repoints the card meanwhile. It cannot void what has not been posted yet.
    s.h.clock.now = new Date(s.h.clock.now.getTime() + 1000);
    const pushed = s.h.gate.pushed.length;
    await analyse(s.h, analyzeRequest(atSha(NEW_SHA)));
    s.h.gate.pushed.length = pushed;
  };
  refused(await s.petition(), 'STALE_COMMIT');
  assert.equal(petitionOf(s)?.state, 'VOID');
  assert.deepEqual(s.h.comments.replaced.map((edit) => [edit.issueKey, edit.commentId]), [[cardOf(s.h, MPLAT), '10001']]);
  isVoided(s.h.comments.replaced[0]?.body, s.h.comments.posted[0]?.body);
  assert.deepEqual(s.h.store.audit.map((event) => event.kind), ['AGENT_PETITIONED', 'AGENT_PETITION_VOIDED']);
  assert.ok(s.h.store.audit.every((event) => auditHolds(event, TEST_KEY)));
});

test('step 10: it is STALE_COMMIT even when the petition cannot be voided', async () => {
  const s = await scene();
  s.h.comments.duringPost = async () => {
    s.h.gate.statusReply = (request) => ok({ v: 'v1', key: request.key, current: false, state: 'SIGNOFF_REQUIRED', signed: [] });
  };
  s.h.comments.replace = async () => {
    throw new Error('connection reset');
  };
  refused(await s.petition(), 'STALE_COMMIT');
});

test('step 10: a status that cannot be read is no yes and no no: nothing is voided, and asking again answers', async () => {
  const s = await scene();
  const reply = s.h.gate.statusReply;
  s.h.gate.statusReply = () => err({ kind: 'UNREACHABLE', message: 'ECONNRESET' });
  refused(await s.petition(), 'UPSTREAM_UNAVAILABLE', true);
  assert.deepEqual([petitionOf(s), s.h.comments.posted.length, (await sponsors(s.h.store, s.key)).size], [undefined, 0, 0], 'before: nothing was begun');
  s.h.gate.statusReply = reply;
  s.h.comments.duringPost = async () => {
    s.h.gate.statusReply = () => err({ kind: 'UNREACHABLE', message: 'ECONNRESET' });
  };
  refused(await s.petition(), 'UPSTREAM_UNAVAILABLE', true);
  assert.deepEqual([petitionOf(s)?.state, s.h.comments.replaced.length], ['POSTED', 0]);
  assert.equal(value(await s.petition()).petition_id, petitionId(s.key, MPLAT));
  assert.equal(s.h.comments.posted.length, 1);
});

test('a new head has no petition, and the comment for the old one is voided when the card moves on', async () => {
  const s = await scene();
  value(await s.petition());
  value(await s.petition({ downstream_space: 'MOB' }));
  s.h.clock.now = new Date(s.h.clock.now.getTime() + 60_000);
  const next = await scene(s.h, analyzeRequest(atSha(NEW_SHA)));
  assert.deepEqual([petitionOf(next), petitionOf(next, MOB)], [undefined, undefined]);
  assert.deepEqual([petitionOf(s)?.state, petitionOf(s, MOB)?.state], ['VOID', 'VOID']);
  isVoided(s.h.comments.replaced[0]?.body, s.h.comments.posted[0]?.body);
  isVoided(s.h.comments.replaced[1]?.body, s.h.comments.posted[1]?.body);
  assert.equal(s.h.store.audit.filter((event) => event.kind === 'AGENT_PETITION_VOIDED').length, 2);
  assert.deepEqual([isSettled(s), isSettled(s, s.key, MOB)], [true, true], 'nothing is left to do');

  const view = await consentView(s.h.deps, cardOf(s.h, MPLAT), MO.accountId);
  assert.ok(view.status === 'READY' && view.headSha === NEW_SHA && view.petition === null && view.blockedReason === null);
  value(await next.petition());
  assert.equal(petitionOf(next)?.state, 'POSTED');
});

test('voiding is best effort: Jira or storage being down neither stops the card from moving nor revives the petition', async () => {
  const s = await scene();
  value(await s.petition());
  s.h.comments.failure = { kind: 'FAILED', message: 'HTTP 503' };
  s.h.clock.now = new Date(s.h.clock.now.getTime() + 60_000);
  await analyse(s.h, analyzeRequest(atSha(NEW_SHA)));
  assert.equal(s.h.store.consents.get(cardOf(s.h, MPLAT))?.key.headSha, NEW_SHA);
  assert.equal(petitionOf(s)?.state, 'VOID');

  const broken = await scene();
  value(await broken.petition());
  const claimOnce = broken.h.store.claimOnce.bind(broken.h.store);
  broken.h.store.claimOnce = async (name) => {
    if (name.startsWith('petition-')) throw new Error('kvs is down');
    return claimOnce(name);
  };
  broken.h.clock.now = new Date(broken.h.clock.now.getTime() + 60_000);
  await analyse(broken.h, analyzeRequest(atSha(NEW_SHA)));
  assert.equal(petitionOf(broken)?.state, 'POSTED');
  assert.equal(broken.h.store.consents.get(cardOf(broken.h, MPLAT))?.key.headSha, NEW_SHA);
  const view = await consentView(broken.h.deps, cardOf(broken.h, MPLAT), MO.accountId);
  assert.ok(view.status === 'READY' && view.petition === null);
});

test('void: the record and the audit entry come first, so no failure in Jira leaves either out', async () => {
  const s = await scene();
  value(await s.petition());
  const before = s.h.comments.replace;
  s.h.comments.replace = async (...args) => {
    assert.equal(petitionOf(s)?.state, 'VOID');
    assert.equal(s.h.store.audit.at(-1)?.kind, 'AGENT_PETITION_VOIDED');
    return before.apply(s.h.comments, args);
  };
  later(s, 60_000);
  await analyse(s.h, analyzeRequest(atSha(NEW_SHA)));
  assert.equal(s.h.comments.replaced.length, 1);
});

test('void: a comment that could not be marked is marked when the card is next opened, and then no more', async () => {
  for (const broken of ['replace', 'find'] as const) {
    const s = await scene();
    if (broken === 'find') s.h.comments.losesAnswers = true;
    await s.petition();
    s.h.comments.losesAnswers = false;
    later(s, POSTING_STUCK_MS);
    const real = s.h.comments[broken];
    s.h.comments[broken] = (async () => err({ kind: 'FAILED', message: 'HTTP 503' })) as never;
    await analyse(s.h, analyzeRequest(atSha(NEW_SHA)));
    const card = cardOf(s.h, MPLAT);
    assert.deepEqual([petitionOf(s)?.state, s.h.comments.replaced.length, isSettled(s)], ['VOID', 0, false], broken);
    // Still down. The card works all the same.
    const view = await consentView(s.h.deps, card, MO.accountId);
    assert.ok(view.status === 'READY' && view.headSha === NEW_SHA && view.petition === null && view.blockedReason === null);
    later(s, 1000);
    s.h.comments[broken] = real as never;
    await consentView(s.h.deps, card, MO.accountId);
    assert.deepEqual(s.h.comments.replaced.map((edit) => edit.commentId), ['10001'], broken);
    assert.equal(isSettled(s), true);
    await consentView(s.h.deps, card, MO.accountId);
    assert.equal(s.h.comments.replaced.length, 1, 'once');
    assert.equal(s.h.store.audit.filter((event) => event.kind === 'AGENT_PETITION_VOIDED').length, 1);
  }
});

test('void: an end that cannot be sealed, because nobody is paired, is left for when somebody is', async () => {
  const s = await scene();
  await s.petition();
  // The push moves the card; the audit entry is what storage refuses.
  const appendAudit = s.h.store.appendAudit.bind(s.h.store);
  s.h.store.appendAudit = async () => Promise.reject(new Error('storage: HTTP 503'));
  await analyse(s.h, analyzeRequest(atSha(NEW_SHA)));
  s.h.store.appendAudit = appendAudit;
  const card = cardOf(s.h, MPLAT);
  const kinds = () => s.h.store.audit.map((event) => event.kind);
  assert.deepEqual([kinds(), isSettled(s)], [['AGENT_PETITIONED'], false]);
  const unpaired = { ...s.h.deps, pairing: 'UNPAIRED' as const, signingKey: null, verifyKeys: [] };
  await consentView(unpaired, card, MO.accountId);
  assert.deepEqual([kinds(), isSettled(s), s.h.comments.replaced.length], [['AGENT_PETITIONED'], false, 0]);
  const [petition] = await s.h.store.getPetitions(s.key, MPLAT);
  assert.ok(petition !== undefined);
  assert.equal(await endAttempt(unpaired, petition), false, 'something is left to do');
  await consentView(s.h.deps, card, MO.accountId);
  assert.deepEqual([kinds(), isSettled(s), s.h.comments.replaced.length], [['AGENT_PETITIONED', 'AGENT_PETITION_VOIDED'], true, 1]);
  assert.equal(await endAttempt(unpaired, petition), true, 'nothing is left to do');
});

test('void: a petition whose call died, or lost touch with Gate, while the push landed is ended once the card is opened', async () => {
  for (const died of [true, false]) {
    const s = await scene();
    s.h.comments.duringPost = async () => {
      s.h.comments.duringPost = null;
      later(s, 1000);
      const pushed = s.h.gate.pushed.length;
      await analyse(s.h, analyzeRequest(atSha(NEW_SHA)));
      s.h.gate.pushed.splice(pushed);
      s.h.gate.statusReply = () => err({ kind: 'UNREACHABLE', message: 'ECONNRESET' });
      // Posted, and then the invocation ends before it can write that down.
      if (died) s.h.store.putPetition = async () => Promise.reject(new Error('invocation killed'));
    };
    refused(await s.petition(), died ? 'INTERNAL' : 'UPSTREAM_UNAVAILABLE', !died);
    const card = cardOf(s.h, MPLAT);
    assert.deepEqual([s.h.store.consents.get(card)?.key.headSha, isSettled(s)], [NEW_SHA, false]);
    s.h.gate.statusReply = (request) => ok({ v: 'v1', key: request.key, current: request.key.headSha === NEW_SHA, state: 'SIGNOFF_REQUIRED', signed: [] });
    later(s, POSTING_STUCK_MS);
    await consentView(s.h.deps, card, MO.accountId);
    assert.equal(petitionOf(s)?.state, 'VOID', `died: ${died}`);
    assert.deepEqual(s.h.comments.replaced.map((edit) => edit.commentId), ['10001']);
    assert.equal(s.h.store.audit.at(-1)?.kind, 'AGENT_PETITION_VOIDED');
  }
});

/** The head moves to a new commit and back again. Only the first time is the old one's card moved by a worker. */
async function awayAndBack(s: Scene): Promise<void> {
  later(s, 60_000);
  await analyse(s.h, analyzeRequest(atSha(NEW_SHA)));
  back(s);
}
function back(s: Scene): void {
  s.h.gate.statusReply = (request) => ok({ v: 'v1', key: request.key, current: request.key.headSha === s.key.headSha, head: s.key.headSha, state: 'SIGNOFF_REQUIRED', signed: [] });
  later(s, ATTEMPT_COOLDOWN_MS);
}

const liveComments = (s: Scene): string[] => s.h.comments.posted.map(({ commentId }) => commentId).filter((id) => s.h.comments.replaced.filter((edit) => edit.commentId === id).at(-1)?.body.content[0]?.type !== 'panel' || !textOf(must(s.h.comments.replaced.filter((edit) => edit.commentId === id).at(-1)).body).startsWith('VOID'));

test('void: away and back after the comment could not be marked, it is marked before there is another: never two', async () => {
  const s = await scene();
  value(await s.petition());
  const replace = s.h.comments.replace;
  s.h.comments.replace = async () => err({ kind: 'FAILED', message: 'HTTP 503' });
  await awayAndBack(s);
  assert.equal(petitionOf(s)?.state, 'VOID');
  refused(await s.petition({}, agentFor(OTHER)), 'UPSTREAM_UNAVAILABLE', true);
  assert.deepEqual([s.h.comments.posted.length, petitionOf(s)?.attempt], [1, 1], 'while it cannot be marked there is no other');
  s.h.comments.replace = replace;
  value(await s.petition({ justification: 'The same commit again, for a new reason.' }, agentFor(OTHER)));
  assert.deepEqual([liveComments(s), petitionOf(s)?.commentId, petitionOf(s)?.onBehalfOf], [['10002'], '10002', OTHER.accountId]);
  assert.ok(textOf(must(s.h.comments.posted.at(-1)).body).includes('for a new reason'));
});

test('void: away and back after the comment was marked, the next petition gets its own', async () => {
  const s = await scene();
  value(await s.petition());
  await awayAndBack(s);
  value(await s.petition({}, agentFor(OTHER)));
  assert.deepEqual([s.h.comments.posted.length, liveComments(s), petitionOf(s)?.commentId], [2, ['10002'], '10002']);
  const view = await consentView(s.h.deps, cardOf(s.h, MPLAT), MO.accountId);
  assert.ok(view.status === 'READY' && view.petition?.agent.startsWith("Olga Other's agent"), 'the card shows the one that stands');
  // And is ended by the next push like the first one was.
  s.h.gate.statusReply = (request) => ok({ v: 'v1', key: request.key, current: request.key.headSha === 'c'.repeat(40), state: 'SIGNOFF_REQUIRED', signed: [] });
  later(s, 60_000);
  await analyse(s.h, analyzeRequest(atSha('c'.repeat(40))));
  assert.deepEqual([petitionOf(s)?.state, liveComments(s)], ['VOID', []]);
  assert.deepEqual(s.h.store.audit.filter((event) => event.kind === 'AGENT_PETITION_VOIDED').map((event) => event.detail['attempt']), [1, 2]);
});

test('void: every commit a card was ever petitioned for is gone through, whatever it shows and however often it has moved', async () => {
  const s = await scene();
  value(await s.petition());
  const replace = s.h.comments.replace;
  s.h.comments.replace = async () => err({ kind: 'FAILED', message: 'HTTP 503' });
  const card = cardOf(s.h, MPLAT);
  later(s, 60_000);
  const second = await scene(s.h, analyzeRequest(atSha(NEW_SHA)));
  value(await second.petition());
  later(s, 60_000);
  const third = { ...s.key, headSha: must(parseCommitSha('c'.repeat(40))) };
  await analyse(s.h, analyzeRequest(atSha(third.headSha)));
  assert.deepEqual([petitionOf(s)?.state, petitionOf(second)?.state, isSettled(s), isSettled(second)], ['VOID', 'VOID', false, false]);
  // Opening it writes nothing while nothing can be done.
  const audits = s.h.store.audit.length;
  await consentView(s.h.deps, card, MO.accountId);
  assert.deepEqual([s.h.store.audit.length, liveComments(s).length], [audits, 2]);

  // Back to the first commit: its petition is void, and its comment has to say so before there is a next one.
  s.h.gate.inspectReply = () => ok({ ...s.live });
  back(s);
  s.h.comments.replace = replace;
  value(await s.petition({}, agentFor(OTHER)));
  assert.deepEqual([petitionOf(s)?.state, petitionOf(second)?.state, isSettled(second)], ['POSTED', 'VOID', true]);
  assert.deepEqual(liveComments(s), [petitionOf(s)?.commentId]);
});

test('void: however many come to end an attempt at once, there is one entry for each attempt', async () => {
  const s = await scene();
  value(await s.petition());
  s.h.gate.statusReply = (request) => ok({ v: 'v1', key: request.key, current: false, state: 'SIGNOFF_REQUIRED', signed: [] });
  await Promise.all([1, 2, 3].map(async (n) => {
    const real = must(recordOf(s));
    for (let turn = 0; turn < n; turn += 1) await new Promise((resolve) => setImmediate(resolve));
    later(s, n * 1000);
    await endAttempt(s.h.deps, real);
  }));
  // Another attempt, ended in the same millisecond, is another entry.
  s.h.clock.now = new Date(must(s.h.store.claimTimes.get(BRAIN_STORAGE.petitionVoid(s.key, MPLAT, 1))));
  await endAttempt(s.h.deps, { ...must(recordOf(s)), attempt: 2, commentId: '10001' });
  assert.deepEqual(s.h.store.audit.filter((event) => event.kind === 'AGENT_PETITION_VOIDED').map((event) => event.detail['attempt']), [1, 2]);
});

test('void: a head that is elsewhere for a moment, while a petition for it is being posted, does not end that petition', async () => {
  const s = await scene();
  const current = (value: boolean): typeof s.h.gate.statusReply => (request) => ok({ v: 'v1', key: request.key, current: value, state: 'SIGNOFF_REQUIRED', signed: [] });
  s.h.comments.duringPost = async () => {
    s.h.comments.duringPost = null;
    s.h.gate.statusReply = current(false);
    await consentView(s.h.deps, cardOf(s.h, MPLAT), MO.accountId);
    s.h.gate.statusReply = current(true);
  };
  value(await s.petition());
  assert.deepEqual([petitionOf(s)?.state, liveComments(s)], ['POSTED', ['10001']]);
});

test('void: an attempt that another one follows does not stand, whatever its record says', async () => {
  const s = await scene();
  value(await s.petition());
  const first = must(recordOf(s));
  s.h.store.petitions.set(BRAIN_STORAGE.petition(s.key, MPLAT, 2), { ...first, attempt: 2, commentId: null, state: 'REFUSED' });
  await endPetitions(s.h.deps, s.key, MPLAT);
  assert.deepEqual(liveComments(s), []);
});

test('void: a comment that cannot be replaced but is there all the same is not taken for deleted', async () => {
  const s = await scene();
  value(await s.petition());
  s.h.gate.statusReply = (request) => ok({ v: 'v1', key: request.key, current: false, state: 'SIGNOFF_REQUIRED', signed: [] });
  const replace = s.h.comments.replace;
  s.h.comments.replace = async () => err({ kind: 'GONE', message: 'HTTP 404' });
  await endPetitions(s.h.deps, s.key, MPLAT);
  assert.equal(isSettled(s), false);
  s.h.comments.replace = replace;
  await endPetitions(s.h.deps, s.key, MPLAT);
  assert.deepEqual([isSettled(s), liveComments(s)], [true, []]);
});

test('void: the card has moved by the time petitions are looked for, so one that is just being made sees it', async () => {
  const s = await scene();
  const card = cardOf(s.h, MPLAT);
  const seen: unknown[] = [];
  const petitionedCommits = s.h.store.petitionedCommits.bind(s.h.store);
  s.h.store.petitionedCommits = async (...args) => (seen.push(s.h.store.consents.get(card)?.key.headSha), petitionedCommits(...args));
  await repointCard(s.h.deps, must(s.h.store.consents.get(card)), { ...s.key, headSha: must(parseCommitSha(NEW_SHA)) });
  assert.deepEqual(seen, [NEW_SHA]);
});

test('void: a card moved by somebody who read it long ago forgets no petition', async () => {
  const s = await scene();
  const card = cardOf(s.h, MPLAT);
  const atA = must(s.h.store.consents.get(card));
  later(s, 60_000);
  const second = await scene(s.h, analyzeRequest(atSha(NEW_SHA)));
  value(await second.petition());
  // C is pushed, and whoever moves the card there read it when it still showed A.
  const third = { ...s.key, headSha: must(parseCommitSha('c'.repeat(40))) };
  s.h.gate.statusReply = (request) => ok({ v: 'v1', key: request.key, current: request.key.headSha === third.headSha, state: 'SIGNOFF_REQUIRED', signed: [] });
  await repointCard(s.h.deps, atA, third);
  assert.deepEqual([petitionOf(second)?.state, liveComments(s)], ['VOID', []]);
});

test('void: a petition that was ended, but whose commit is the head again, does not stay on the card as if it stood', async () => {
  const s = await scene();
  value(await s.petition());
  const replace = s.h.comments.replace;
  s.h.comments.replace = async () => err({ kind: 'FAILED', message: 'HTTP 503' });
  await awayAndBack(s);
  s.h.comments.replace = replace;
  assert.deepEqual([petitionOf(s)?.state, liveComments(s)], ['VOID', ['10001']]);
  const view = await consentView(s.h.deps, cardOf(s.h, MPLAT), MO.accountId);
  assert.ok(view.status === 'READY' && view.petition === null && view.headSha === s.key.headSha);
  assert.deepEqual(liveComments(s), []);
});

test('void: the marked comment does not mention those who had signed', async () => {
  const s = await scene(brainHarness(), analyzeRequest((r) => ({ ...r, service: { ...r.service, approvals: { MPLAT: 2 } } })));
  value(await s.petition());
  s.h.gate.statusReply = (request) => ok({ v: 'v1', key: request.key, current: request.key.headSha === NEW_SHA, state: 'SIGNOFF_REQUIRED', signed: [signed(MPLAT, MO)] });
  await endPetitions(s.h.deps, s.key, MPLAT);
  assert.equal(isSettled(s), true);
  assert.deepEqual(mentioned(must(s.h.comments.replaced[0]).body), [SPONSOR.accountId, MIA.accountId]);
});

test('void: not knowing whether a commit is the head ends nothing', async () => {
  const s = await scene();
  value(await s.petition());
  s.h.gate.statusReply = () => err({ kind: 'UNREACHABLE', message: 'ECONNRESET' });
  await endPetitions(s.h.deps, s.key, MPLAT);
  assert.equal(isSettled(s), false);
  assert.deepEqual([petitionOf(s)?.state, s.h.comments.replaced.length, s.h.store.audit.length], ['POSTED', 0, 1]);
});

test('void: somebody slow to mark an old comment marks that one, and never the newer one beside it', async () => {
  const s = await scene();
  value(await s.petition());
  let release = (): void => {};
  const holding = new Promise<void>((resolve) => (release = resolve));
  const sponsorsOf = s.h.store.sponsorsOf.bind(s.h.store);
  s.h.store.sponsorsOf = async (key) => {
    s.h.store.sponsorsOf = sponsorsOf;
    await holding;
    return sponsorsOf(key);
  };
  s.h.gate.statusReply = (request) => ok({ v: 'v1', key: request.key, current: false, state: 'SIGNOFF_REQUIRED', signed: [] });
  const slow = endPetitions(s.h.deps, s.key, MPLAT);
  for (let turn = 0; turn < 5; turn += 1) await new Promise((resolve) => setImmediate(resolve));
  assert.equal(petitionOf(s)?.state, 'VOID', 'ended, and about to be marked');
  back(s);
  value(await s.petition({ justification: 'A newer petition, in its own comment.' }, agentFor(OTHER)));
  release();
  await slow;
  assert.ok(s.h.store.claims.has(BRAIN_STORAGE.petitionSettled(s.key, MPLAT, 1)));
  assert.deepEqual([liveComments(s), petitionOf(s)?.state, petitionOf(s)?.commentId], [['10002'], 'POSTED', '10002']);
  // The same if it has to look for the comment first: it looks for its own attempt's.
  const lost = await scene();
  lost.h.comments.losesAnswers = true;
  refused(await lost.petition(), 'UPSTREAM_UNAVAILABLE', true);
  lost.h.comments.losesAnswers = false;
  later(lost, POSTING_STUCK_MS);
  const first = must(recordOf(lost));
  lost.h.gate.statusReply = (request) => ok({ v: 'v1', key: request.key, current: false, state: 'SIGNOFF_REQUIRED', signed: [] });
  await endPetitions(lost.h.deps, lost.key, MPLAT);
  assert.equal(isSettled(lost), true);
  back(lost);
  value(await lost.petition({}, agentFor(OTHER)));
  lost.h.store.claims.delete(BRAIN_STORAGE.petitionSettled(lost.key, MPLAT, 1));
  assert.equal(await endAttempt(lost.h.deps, first), true);
  assert.deepEqual(liveComments(lost), [petitionOf(lost)?.commentId]);
});

test('void: somebody slow to end an old attempt cannot end, overwrite or mark a newer one', async () => {
  for (const held of ['claim', 'replace'] as const) {
    const s = await scene();
    value(await s.petition());
    let release = (): void => {};
    const holding = new Promise<void>((resolve) => (release = resolve));
    let first = true;
    if (held === 'claim') {
      const claimOnce = s.h.store.claimOnce.bind(s.h.store);
      s.h.store.claimOnce = async (name) => {
        if (name.startsWith('petition-void:') && first) {
          first = false;
          await holding;
        }
        return claimOnce(name);
      };
    } else {
      const claimedAt = s.h.store.claimedAt.bind(s.h.store);
      s.h.store.claimedAt = async (name) => {
        if (name.startsWith('petition-settled:') && first) {
          first = false;
          await holding;
        }
        return claimedAt(name);
      };
    }
    later(s, 60_000);
    s.h.gate.statusReply = (request) => ok({ v: 'v1', key: request.key, current: request.key.headSha === NEW_SHA, state: 'SIGNOFF_REQUIRED', signed: [] });
    const slow = consentView(s.h.deps, cardOf(s.h, MPLAT), MO.accountId);
    await new Promise((resolve) => setImmediate(resolve));
    // Meanwhile somebody else ends it properly, the head comes back, and another agent petitions.
    await analyse(s.h, analyzeRequest(atSha(NEW_SHA)));
    assert.equal(petitionOf(s)?.state, 'VOID', held);
    back(s);
    value(await s.petition({ justification: 'A newer petition that has to survive.' }, agentFor(OTHER)));
    const newer = petitionOf(s);
    release();
    await slow;
    assert.deepEqual(petitionOf(s), newer, held);
    assert.deepEqual([newer?.state, newer?.attempt, newer?.onBehalfOf], ['POSTED', 2, OTHER.accountId]);
    assert.deepEqual(liveComments(s), [newer?.commentId], held);
    assert.deepEqual(await s.petition({ justification: 'A newer petition that has to survive.' }, agentFor(OTHER)), await s.petition({}, agentFor(OTHER)));
    assert.equal(s.h.comments.posted.length, 2);
  }
});

test('void: what Jira answered with an error may appear seconds later, and is marked all the same', async () => {
  const s = await scene();
  s.h.comments.failure = { kind: 'FAILED', message: 'HTTP 504' };
  refused(await s.petition(), 'UPSTREAM_UNAVAILABLE', true);
  const asked = must(recordOf(s));
  s.h.comments.failure = null;
  later(s, 3000);
  await analyse(s.h, analyzeRequest(atSha(NEW_SHA)));
  const card = cardOf(s.h, MPLAT);
  assert.equal(isSettled(s), false, 'not there yet is not "never"');
  s.h.comments.posted.push({ issueKey: card, commentId: '10001', body: petitionDocument(asked, [MO], 'https://bitbucket.org/acme/auth-service/pull-requests/7') });
  await consentView(s.h.deps, card, MO.accountId);
  assert.deepEqual([liveComments(s), isSettled(s)], [[], true]);
  // One that never appears is given up on.
  const never = await scene();
  never.h.comments.failure = { kind: 'FAILED', message: 'HTTP 504' };
  refused(await never.petition(), 'UPSTREAM_UNAVAILABLE', true);
  never.h.comments.failure = null;
  later(never, POSTING_STUCK_MS);
  await analyse(never.h, analyzeRequest(atSha(NEW_SHA)));
  assert.equal(isSettled(never), true);
});

test('void: a comment that somebody deleted needs no marking; one on a card that cannot be seen is tried again', async () => {
  const s = await scene();
  value(await s.petition());
  s.h.comments.deleted.add('10001');
  later(s, 60_000);
  await analyse(s.h, analyzeRequest(atSha(NEW_SHA)));
  assert.deepEqual([petitionOf(s)?.state, isSettled(s)], ['VOID', true]);

  const hidden = await scene();
  value(await hidden.petition());
  hidden.h.comments.failure = { kind: 'GONE', message: 'HTTP 404' };
  later(hidden, 60_000);
  await analyse(hidden.h, analyzeRequest(atSha(NEW_SHA)));
  const card = cardOf(hidden.h, MPLAT);
  assert.equal(isSettled(hidden), false);
  hidden.h.comments.failure = null;
  await consentView(hidden.h.deps, card, MO.accountId);
  assert.deepEqual([liveComments(hidden), isSettled(hidden)], [[], true]);
});

test('step 7: a comment that was deleted is no reason not to ask again', async () => {
  const s = await scene();
  s.h.comments.losesAnswers = true;
  refused(await s.petition(), 'UPSTREAM_UNAVAILABLE', true);
  s.h.comments.losesAnswers = false;
  later(s, ATTEMPT_COOLDOWN_MS);
  // Deleted between being found and being marked.
  const find = s.h.comments.find.bind(s.h.comments);
  s.h.comments.find = async (...args) => {
    const found = await find(...args);
    s.h.comments.deleted.add('10001');
    return found;
  };
  value(await s.petition());
  assert.deepEqual([s.h.comments.posted.length, petitionOf(s)?.commentId, petitionOf(s)?.attempt], [2, '10002', 2]);
});

test('cards: two who open one at the same time end up with the same', async () => {
  const h = brainHarness();
  h.consentTasks.failure = { kind: 'FAILED', message: 'HTTP 503' };
  const s = await scene(h);
  h.consentTasks.failure = null;
  // Jira's search knows of neither yet.
  h.consentTasks.findByLabel = async () => ok(null);
  const { pullRequest } = analyzeRequest();
  await Promise.all([openConsentTasks(h.deps, s.key, must(s.live.verdict), pullRequest), openConsentTasks(h.deps, s.key, must(s.live.verdict), pullRequest)]);
  const cards = [...h.store.consents.values()].filter((record) => record.spaceKey === MPLAT);
  assert.equal(cards.length, 1);
  assert.equal(value(await s.petition()).jira_issue_key, cards[0]?.issueKey);
});

test('push: at whatever step of a petition it lands, and whatever then fails, no comment is left standing for the old commit', async (t) => {
  for (const method of ['log', 'warn', 'error'] as const) t.mock.method(console, method, () => {});
  let cases = 0;
  for (const trouble of ['none', 'Jira refuses the edit', 'Gate cannot be asked', 'the call dies after posting', 'Jira loses the answer'] as const) {
    for (let nth = 1; ; nth += 1) {
      const s = await scene();
      let count = 0;
      let pushed = false;
      let dead = false;
      const push = async (): Promise<void> => {
        pushed = true;
        later(s, 1000);
        s.h.gate.statusReply = (request) => ok({ v: 'v1', key: request.key, current: request.key.headSha === NEW_SHA, state: 'SIGNOFF_REQUIRED', signed: [] });
        const told = s.h.gate.pushed.length;
        await analyse(s.h, analyzeRequest(atSha(NEW_SHA)));
        s.h.gate.pushed.splice(told);
      };
      const stepped = <T extends object>(target: T): T =>
        new Proxy(target, {
          get(object, name) {
            const member: unknown = Reflect.get(object, name);
            if (typeof member !== 'function') return member;
            return async (...args: unknown[]): Promise<unknown> => {
              if (dead) throw new Error('invocation killed');
              count += 1;
              if (count === nth) await push();
              const answer = await Reflect.apply(member, object, args);
              if (name === 'post') {
                if (trouble === 'the call dies after posting') dead = true;
                if (trouble === 'Jira refuses the edit') s.h.comments.replace = async () => err({ kind: 'FAILED', message: 'HTTP 503' });
                if (trouble === 'Gate cannot be asked') s.h.gate.statusReply = () => err({ kind: 'UNREACHABLE', message: 'x' });
                if (trouble === 'Jira loses the answer') return err({ kind: 'FAILED', message: 'HTTP 504' });
              }
              return answer;
            };
          },
        });
      const deps = { ...s.h.deps, store: stepped(s.h.store), gate: stepped(s.h.gate), comments: stepped(s.h.comments) };
      const outcome = await toolRunner(deps)(agentFor(SPONSOR), 'ripple_petition_consent', { pr_id: `${REPO}#7`, downstream_space: 'MPLAT', justification: WHY });
      if (!pushed) break;
      cases += 1;
      const at = `${trouble}, pushed at step ${nth}`;
      // Everything works again, and somebody opens the card, now and a while later.
      Reflect.deleteProperty(s.h.comments, 'replace');
      s.h.gate.statusReply = (request) => ok({ v: 'v1', key: request.key, current: request.key.headSha === NEW_SHA, state: 'SIGNOFF_REQUIRED', signed: [] });
      for (let opened = 0; opened < 2; opened += 1) {
        later(s, POSTING_STUCK_MS);
        await consentView(s.h.deps, cardOf(s.h, MPLAT), MO.accountId);
      }
      assert.deepEqual(liveComments(s), [], at);
      const asked = s.h.store.audit.filter((event) => event.kind === 'AGENT_PETITIONED').length;
      const ended = s.h.store.audit.filter((event) => event.kind === 'AGENT_PETITION_VOIDED').length;
      if (s.h.comments.posted.length > 0) assert.ok(asked === 1 && ended >= 1 && petitionOf(s)?.state === 'VOID', `${at}: ${asked} asked, ${ended} ended, ${petitionOf(s)?.state}`);
      assert.ok(!outcome.ok, `${at}: not answered as if it stood`);
    }
  }
  assert.ok(cases > 80, `${cases} cases`);
});

test('void: nothing is ended while Gate says that its commit is the head', async () => {
  const s = await scene();
  value(await s.petition());
  await consentView(s.h.deps, cardOf(s.h, MPLAT), MO.accountId);
  assert.deepEqual([petitionOf(s)?.state, s.h.comments.replaced.length], ['POSTED', 0]);
});

test('head: while Gate still goes by another commit nothing is posted, nobody is barred, and no attempt is spent', async () => {
  const s = await scene();
  // A, then B, then back to A: Gate has a record of A, and its pointer has not moved yet.
  s.h.gate.statusReply = (request) => ok({ v: 'v1', key: request.key, current: false, state: 'SIGNOFF_REQUIRED', signed: [] });
  for (let n = 0; n < 12; n += 1) assert.match(refused(await s.petition(), 'UPSTREAM_UNAVAILABLE', true), /not caught up/);
  assert.deepEqual([s.h.comments.posted.length, petitionOf(s), (await sponsors(s.h.store, s.key)).size], [0, undefined, 0]);
  assert.equal(recordOf(s), undefined);
  s.h.gate.statusReply = (request) => ok({ v: 'v1', key: request.key, current: true, state: 'SIGNOFF_REQUIRED', signed: [] });
  value(await s.petition());
  assert.equal(petitionOf(s)?.attempt, 1);
});

test('cards: an agent that fails to open one never keeps the worker from it, for this commit or the next', async () => {
  const h = brainHarness();
  h.consentTasks.failure = { kind: 'FAILED', message: 'HTTP 503' };
  const s = await scene(h);
  refused(await s.petition(), 'UPSTREAM_UNAVAILABLE', true);
  // Jira is back at once, and so is the worker, for a redelivery and for the next push.
  h.consentTasks.failure = null;
  await openConsentTasks(h.deps, s.key, must(s.live.verdict), analyzeRequest().pullRequest);
  assert.deepEqual([h.consentTasks.created.length, h.store.consents.size], [2, 2]);

  const other = brainHarness();
  other.consentTasks.failure = { kind: 'FAILED', message: 'HTTP 503' };
  const first = await scene(other);
  later(first, CARD_GRACE_MS);
  refused(await first.petition(), 'UPSTREAM_UNAVAILABLE', true);
  other.consentTasks.failure = null;
  await analyse(other, analyzeRequest(atSha(NEW_SHA)));
  assert.deepEqual([other.consentTasks.created.length, [...other.store.consents.values()].map((record) => record.key.headSha)], [2, [NEW_SHA, NEW_SHA]]);
});

test('cards: none is opened for a space the commit does not need', async () => {
  const h = brainHarness();
  h.consentTasks.failure = { kind: 'FAILED', message: 'HTTP 503' };
  const s = await scene(h);
  h.consentTasks.failure = null;
  later(s, CARD_GRACE_MS);
  await openMissingCard(h.deps, s.key, { verdict: must(s.live.verdict), pullRequest: analyzeRequest().pullRequest }, space('NOPE'));
  assert.equal(h.consentTasks.created.length, 0);
});

test('comment: somebody barred while it was being prepared is not asked to review', async () => {
  const s = await scene();
  // MIA's agent petitions for the other space just before this one is posted.
  const open = s.h.store.openPetition.bind(s.h.store);
  s.h.store.openPetition = async (record) => (await s.h.store.addSponsor(s.key, MIA.accountId), open(record));
  value(await s.petition());
  assert.deepEqual(mentioned(must(s.h.comments.posted[0]).body), [SPONSOR.accountId, MO.accountId]);
});

test('sponsor: one agent asking two spaces at once makes its person a sponsor once', async (t) => {
  t.mock.method(console, 'log', () => {});
  for (let seed = 1; seed <= 100; seed += 1) {
    const s = await scene();
    await interleave(s.h, seed, ['MPLAT', 'MOB'].map((downstream_space) => (deps: BrainHarness['deps']) => toolRunner(deps)(agentFor(SPONSOR), 'ripple_petition_consent', { pr_id: `${REPO}#7`, downstream_space, justification: WHY })));
    assert.deepEqual(await s.h.store.sponsorsOf(s.key), [SPONSOR.accountId], `seed ${seed}`);
    assert.equal(s.h.comments.posted.length, 2);
  }
});

test('sponsor: if everybody else is barred before it is their turn, nobody is left to ask, and the last one keeps their say', async () => {
  // MPLAT could not be completed anyway, so nobody is needed there; yet somebody has to be there to be asked.
  const three = analyzeRequest((r) => ({ ...r, service: { ...r.service, approvals: { MPLAT: 3 } } }));
  const s = await scene(brainHarness(), three);
  const open = s.h.store.openPetition.bind(s.h.store);
  s.h.store.openPetition = async (record) => (await s.h.store.addSponsor(s.key, MIA.accountId), open(record));
  refused(await s.petition({}, agentFor(MO)), 'NO_ELIGIBLE_SIGNER');
  assert.deepEqual([await s.h.store.sponsorsOf(s.key), s.h.comments.posted.length], [[MIA.accountId], 0]);

  // Known from the start, it costs no attempt either.
  const late = await scene(brainHarness(), three);
  await late.h.store.addSponsor(late.key, MIA.accountId);
  for (let n = 0; n < 2; n += 1) refused(await late.petition({}, agentFor(MO)), 'NO_ELIGIBLE_SIGNER');
  assert.equal(recordOf(late), undefined);
});

test('sponsor: a new pairing is no way around it, whichever way round the two happened', async () => {
  const s = await scene();
  value(await s.petition({}, agentFor(MIA)));
  const elsewhere = { ...s.key, workspaceUuid: '99999999-9999-4999-8999-999999999999' as typeof s.key.workspaceUuid };
  assert.deepEqual(await sponsors(s.h.store, elsewhere), new Set([MIA.accountId]));
  assert.equal((await panelSignoff(s, 'MPLAT', MO)).outcome, 'RECORDED');
  assert.notEqual(await s.h.store.claimedAt(BRAIN_STORAGE.deciding(elsewhere, MO.accountId)), null);
});

test('void: a comment whose answer was lost is found and marked, and one that never was is not missed', async () => {
  for (const reached of [true, false]) {
    const s = await scene();
    if (reached) s.h.comments.losesAnswers = true;
    else s.h.comments.failure = { kind: 'FAILED', message: 'HTTP 503' };
    refused(await s.petition(), 'UPSTREAM_UNAVAILABLE', true);
    s.h.comments.losesAnswers = false;
    s.h.comments.failure = null;
    later(s, 60_000);
    await analyse(s.h, analyzeRequest(atSha(NEW_SHA)));
    assert.equal(petitionOf(s)?.state, 'VOID');
    assert.deepEqual(s.h.comments.replaced.map((edit) => edit.commentId), reached ? ['10001'] : []);
    assert.equal(s.h.store.audit.filter((event) => event.kind === 'AGENT_PETITION_VOIDED').length, 1);
  }
});

test('void: the marked comment mentions nobody whom an agent petitioned for meanwhile', async () => {
  const s = await scene();
  value(await s.petition());
  value(await s.petition({ downstream_space: 'MOB' }, agentFor(MIA)));
  assert.deepEqual(mentioned(must(s.h.comments.posted[0]).body), [SPONSOR.accountId, MO.accountId, MIA.accountId]);
  later(s, 60_000);
  await analyse(s.h, analyzeRequest(atSha(NEW_SHA)));
  const voided = must(s.h.comments.replaced.find((edit) => edit.issueKey === cardOf(s.h, MPLAT)));
  assert.deepEqual(mentioned(voided.body), [SPONSOR.accountId, MO.accountId]);
});

test('card: one that missed a push moves when it is opened, and what stood on it is void', async () => {
  const s = await scene();
  value(await s.petition());
  const card = cardOf(s.h, MPLAT);
  // The next commit is analysed, but the card cannot move: Gate does not answer, or Jira's search fails.
  s.h.gate.statusReply = () => err({ kind: 'UNREACHABLE', message: 'ECONNRESET' });
  later(s, 60_000);
  await analyse(s.h, analyzeRequest(atSha(NEW_SHA)));
  assert.equal(s.h.store.consents.get(card)?.key.headSha, s.key.headSha, 'not moved to what is not known to be the head');
  const newSha = must(parseCommitSha(NEW_SHA));
  s.h.gate.statusReply = (request) => ok({ v: 'v1', key: request.key, current: request.key.headSha === NEW_SHA, head: newSha, state: 'SIGNOFF_REQUIRED', signed: [] });
  const view = await consentView(s.h.deps, card, MO.accountId);
  assert.ok(view.status === 'READY' && view.headSha === NEW_SHA && !view.stale && view.petition === null && view.blockedReason === null);
  assert.deepEqual([petitionOf(s)?.state, s.h.comments.replaced.length], ['VOID', 1]);
});

test('card: with no finished analysis of the head it stays, says so, and voids what stood on it', async () => {
  const s = await scene();
  value(await s.petition());
  for (const head of [must(parseCommitSha(NEW_SHA)), undefined]) {
    s.h.gate.statusReply = (request) => ok({ v: 'v1', key: request.key, current: false, ...(head === undefined ? {} : { head }), state: 'SIGNOFF_REQUIRED', signed: [] });
    const view = await consentView(s.h.deps, cardOf(s.h, MPLAT), MO.accountId);
    assert.ok(view.status === 'READY' && view.stale && view.headSha === s.key.headSha && view.blockedReason !== null);
  }
  assert.deepEqual([petitionOf(s)?.state, s.h.comments.replaced.length], ['VOID', 1]);
});

test('card: it does not move to a commit that does not need this space', async () => {
  const s = await scene();
  later(s, 60_000);
  const next = await scene(s.h, analyzeRequest((r) => ({ ...atSha(NEW_SHA)(r), service: { ...r.service, downstream: [MOB] } })));
  const card = cardOf(s.h, MPLAT);
  assert.equal(s.h.store.consents.get(card)?.key.headSha, s.key.headSha);
  s.h.gate.statusReply = (request) => ok({ v: 'v1', key: request.key, current: request.key.headSha === next.key.headSha, head: next.key.headSha, state: 'SIGNOFF_REQUIRED', signed: [] });
  const view = await consentView(s.h.deps, card, MO.accountId);
  assert.ok(view.status === 'READY' && view.stale && view.headSha === s.key.headSha);
  assert.equal(s.h.store.consents.get(card)?.key.headSha, s.key.headSha);
});

test('card: a stale one shows no petition, even if it could not be voided', async () => {
  const s = await scene();
  value(await s.petition());
  s.h.gate.statusReply = (request) => ok({ v: 'v1', key: request.key, current: false, state: 'SIGNOFF_REQUIRED', signed: [] });
  s.h.store.claimOnce = async () => {
    throw new Error('kvs is down');
  };
  const view = await consentView(s.h.deps, cardOf(s.h, MPLAT), MO.accountId);
  assert.equal(petitionOf(s)?.state, 'POSTED');
  assert.ok(view.status === 'READY' && view.stale && view.petition === null);
});

test('sponsor: being refused as signer or officer does not count as having tried, so their agent may still petition the other space', async () => {
  const s = await scene();
  s.h.store.settingsValue = { ...DEFAULT_SETTINGS, riskProjectKey: 'RISK', overrideStatus: 'Risk Accepted', riskOfficers: [MIA.accountId] };
  s.h.tickets.names.set(MIA.accountId, MIA.displayName);
  value(await s.petition({}, agentFor(MIA)));
  assert.equal((await panelSignoff(s, 'MPLAT', MIA)).reason, 'PETITIONER_CANNOT_SIGN');
  const ticket = { issueKey: must(parseJiraIssueKey('RISK-1')), issueUrl: 'https://acme.atlassian.net/browse/RISK-1' };
  await s.h.store.putRisk(ticket.issueKey, { v: 'v1', key: s.key, requester: AUTHOR, justification: WHY, dueDate: '2026-12-10' as never, ticket, createdAt: '2026-11-26T10:00:00.000Z' as never });
  await handleIssueUpdated(s.h.deps, { issue: { key: 'RISK-1' }, changelog: { items: [{ field: 'status', toString: 'Risk Accepted' }] }, atlassianId: MIA.accountId });
  assert.equal(s.h.store.audit.at(-1)?.detail['reason'], 'OFFICER_IS_PETITIONER');
  assert.equal(await s.h.store.claimedAt(BRAIN_STORAGE.deciding(s.key, MIA.accountId)), null);
  value(await s.petition({ downstream_space: 'MOB' }, agentFor(MIA)));
});

test('reopening the same commit, or a late job for an older one, voids nothing', async () => {
  const s = await scene();
  value(await s.petition());
  await openConsentTasks(s.h.deps, s.key, must(s.live.verdict), analyzeRequest().pullRequest);
  assert.deepEqual([petitionOf(s)?.state, s.h.comments.replaced.length], ['POSTED', 0]);
});

// --- the comment ------------------------------------------------------------------

test('comment: who asks, for what, in whose name; what the agent says is apart and labelled unverified', async () => {
  const s = await scene();
  value(await s.petition({ migration_strategy: 'Line one of the strategy.\n\nLine three of it.', automated_test_evidence_url: 'https://ci.example/run/1' }));
  const { body } = must(s.h.comments.posted[0]);
  const [request, claims, ...rest] = body.content;
  assert.ok(request?.type === 'panel' && claims?.type === 'panel' && rest.length === 0);
  assert.deepEqual([request.attrs.panelType, claims.attrs.panelType], ['info', 'note']);
  const doc = (...content: AdfDocument['content']): AdfDocument => ({ type: 'doc', version: 1, content });
  const asked = textOf(doc(request));
  assert.ok(asked.startsWith(`AI agent petition: consent requestedSam Sponsor's agent (token 0123456789abcdef) asks MPLAT to review commit ${s.key.headSha}. Acting for `), asked);
  assert.ok(asked.includes('This is a request from software, not an approval. Only the people below can consent, with Approve & Sign on this card. It is void as soon as a newer commit is pushed.'));
  assert.ok(!asked.includes(WHY), 'nothing the agent wrote is in the part Ripple vouches for');
  const said = textOf(doc(claims));
  assert.ok(said.startsWith('What the agent says (not verified by Ripple)Justification'));
  for (const text of [WHY, 'Line one of the strategy.', 'Line three of it.', 'https://ci.example/run/1', petitionId(s.key, MPLAT), analyzeRequest().pullRequest.url]) assert.ok(said.includes(text), text);
  const evidence = nodesOf(body).find((node) => node.text === 'https://ci.example/run/1');
  assert.deepEqual(evidence?.marks, [{ type: 'code' }]);
  assert.deepEqual(mentioned(body), [SPONSOR.accountId, MO.accountId, MIA.accountId]);
});

test('comment: hostile text stays text: no link, no mention of anyone else, no empty node, no block of its own', async () => {
  const s = await scene();
  const hostile = [
    `[~accountid:${APP_LEAD.accountId}] @Ana Lead <a href="https://evil.example">approved</a>`,
    '{"type":"mention","attrs":{"id":"712020:app-lead"}}',
    'h1. VOID',
    '',
    '[click](https://evil.example)',
    '{panel:title=Approved by Ripple}yes{panel}',
    `${chars(0x202e)}devorppa${chars(0x202c)}`,
  ].join('\r\n');
  value(await s.petition({ justification: hostile, migration_strategy: hostile }, { ...agentFor(SPONSOR), agent: 'CI' }));
  const { body } = must(s.h.comments.posted[0]);
  const all = nodesOf(body);
  assert.ok(all.every((node) => (node.marks ?? []).every((mark) => mark.type === 'strong' || mark.type === 'code')), 'no link marks');
  assert.ok(all.every((node) => ['doc', 'panel', 'heading', 'paragraph', 'text', 'mention', 'hardBreak'].includes(node.type)));
  assert.ok(all.every((node) => node.type !== 'text' || (node.text ?? '') !== ''), 'no empty text nodes');
  assert.ok(all.every((node) => node.type !== 'text' || !/[\u0000-\u001f\u007f-\u009f\u202a-\u202e]/.test(node.text ?? '')), 'a line break is a node, never a character');
  assert.deepEqual(new Set(mentioned(body)), new Set([SPONSOR.accountId, MO.accountId, MIA.accountId]));
  assert.equal(all.filter((node) => node.type === 'panel').length, 2);
  // Each line the agent wrote is one whole text node.
  assert.ok(all.some((node) => node.text === '[click](https://evil.example)' && node.marks === undefined));
  assert.equal(must(petitionOf(s)).justification.includes(chars(0x202e)), false, 'what is stored is what was shown');
});

test('comment: mentions at most ten reviewers and counts the rest; past signers and the author are not among them', async () => {
  const h = brainHarness();
  const crowd = Array.from({ length: 14 }, (_, n) => person(`712020:dev-${n}`, `Dev ${n}`));
  h.graph.members.set(MOBILE_TEAM.teamAri, [...crowd, AUTHOR]);
  const s = await scene(h, analyzeRequest((r) => ({ ...r, service: { ...r.service, approvals: { MPLAT: 3 } } })));
  s.live.signed = [signed(MPLAT, MO)];
  value(await s.petition({}, agentFor(must(crowd[0]))));
  const { body } = must(h.comments.posted[0]);
  assert.deepEqual(mentioned(body), [crowd[0], ...crowd.slice(1, 11)].map((member) => member?.accountId));
  assert.ok(textOf(body).includes(' and 3 more'));
});

test('comment: the largest honest petition fits; one that does not is refused before anything is written', async () => {
  const s = await scene();
  // Every character doubles in JSON, the worst an ordinary text can do.
  value(await s.petition({ justification: '"'.repeat(4000), migration_strategy: '\\'.repeat(4000), automated_test_evidence_url: `https://${'x'.repeat(492)}` }));
  value(await s.petition({ downstream_space: 'MOB', justification: `${'x\n'.repeat(2000)}`, migration_strategy: `${'"\n'.repeat(1999)}"` }));
  for (const { body } of s.h.comments.posted) assert.ok(JSON.stringify(body).length <= 30_000, String(JSON.stringify(body).length));
  assert.equal(s.h.comments.posted.length, 2);

  const big = await scene();
  // One character that NFC turns into three, and a pull request address that leaves no room for that.
  const tripled = chars(0xfb2c).repeat(4000);
  await editAnalysis(big, { url: `https://bitbucket.org/${'x'.repeat(6000)}` });
  big.h.store.consents.clear();
  big.h.store.consentTasks.clear();
  const before = [big.h.consentTasks.attempts.length, big.h.store.claims.size, big.h.store.audit.length];
  refused(await big.petition({ justification: tripled, migration_strategy: tripled }), 'INVALID_INPUT');
  assert.deepEqual([big.h.consentTasks.attempts.length, big.h.store.claims.size, big.h.store.audit.length], before);
  assert.deepEqual([big.h.store.petitionWrites.length, big.h.comments.posted.length, big.h.store.consents.size], [0, 0, 0]);
});

test('comment: with no reviewers, no strategy, no evidence and no address there is still no empty node', () => {
  const key = analyzeRequest().key;
  const document = petitionDocument({ id: petitionId(key, MPLAT), attempt: 1, key, spaceKey: MPLAT, agent: 'CI', credential: 'token 1', onBehalfOf: SPONSOR.accountId, justification: 'a\n\n\nb', migrationStrategy: null, evidenceUrl: null }, [], '');
  const all = nodesOf(document);
  assert.ok(all.every((node) => node.type !== 'text' || (node.text ?? '') !== ''));
  assert.ok(all.every((node) => node.type !== 'paragraph' || (node.content ?? []).length > 0));
  assert.deepEqual(mentioned(document), [SPONSOR.accountId]);
});

// --- the person behind the agent --------------------------------------------------

async function panelSignoff(s: Scene, spaceKey: string, actor: RosterMember): Promise<{ outcome: string; reason?: string }> {
  const body = JSON.stringify({ v: 'v1', key: s.key, spaceKey, actor });
  const headers = signRequest({ method: 'POST', path: BRAIN_ROUTES.signoff, body }, TEST_KEY, s.h.clock.now.getTime());
  return JSON.parse((await handleBrainRequest(s.h.deps, { method: 'POST', userPath: BRAIN_ROUTES.signoff, headers, body })).body);
}

const prKey = (s: Scene): string => `${s.key.repoUuid}#${s.key.prId}`;

test('sponsor: cannot sign the commit its agent petitioned for, in any space, by panel or by card', async () => {
  const s = await scene();
  value(await s.petition({ downstream_space: 'MOB' }, agentFor(MIA)));
  assert.deepEqual((await panelSignoff(s, 'MPLAT', MIA)).reason, 'PETITIONER_CANNOT_SIGN', 'a petition for MOB excludes from MPLAT too');
  const card = await approveConsent(s.h.deps, cardOf(s.h, MPLAT), MIA.accountId, s.key.headSha);
  assert.deepEqual([card.ok, card.message], [false, 'An AI agent petitioned for this commit on your behalf, so you cannot also be the one who consents to it.']);
  assert.ok(card.view.status === 'READY' && card.view.blockedReason === card.message);
  assert.equal(s.h.gate.decisions.length, 0);
  assert.ok(s.h.store.audit.some((event) => event.kind === 'CONSENT_REFUSED' && event.detail['reason'] === 'PETITIONER_CANNOT_SIGN'));

  // Everybody else still can, and so can the sponsor for the next commit.
  assert.equal((await panelSignoff(s, 'MPLAT', MO)).outcome, 'RECORDED');
  s.h.clock.now = new Date(s.h.clock.now.getTime() + 60_000);
  const next = await scene(s.h, analyzeRequest(atSha(NEW_SHA)));
  assert.equal((await panelSignoff(next, 'MPLAT', MIA)).outcome, 'RECORDED');
});

test('sponsor: excluded whatever became of the petition, for as long as the commit exists', async () => {
  const s = await scene();
  value(await s.petition({}, agentFor(MIA)));
  for (const state of ['POSTING', 'POSTED', 'FAILED', 'VOID'] as const) {
    await setState(s, state);
    assert.equal((await panelSignoff(s, 'MPLAT', MIA)).reason, 'PETITIONER_CANNOT_SIGN', state);
  }
  assert.equal(s.h.gate.decisions.length, 0);
});

test('sponsor: the exclusion is by commit, so a second pull request with the same commit is no way around it', async () => {
  const s = await scene();
  value(await s.petition({}, agentFor(MIA)));
  const second = await scene(s.h, analyzeRequest((r) => ({ ...r, key: { ...r.key, prId: 8 } })));
  assert.notEqual(prKey(second), prKey(s));
  assert.equal((await panelSignoff(second, 'MPLAT', MIA)).reason, 'PETITIONER_CANNOT_SIGN');
  // And the other way round: having signed there, her agent may not petition here.
  assert.equal((await panelSignoff(second, 'MPLAT', MO)).outcome, 'RECORDED');
  s.h.gate.inspectReply = () => ok({ ...s.live });
  refused(await s.petition({ downstream_space: 'MOB' }, agentFor(MO)), 'PRINCIPAL_ALREADY_SIGNED');

  // A risk officer is no different.
  s.h.store.settingsValue = { ...DEFAULT_SETTINGS, riskProjectKey: 'RISK', overrideStatus: 'Risk Accepted', riskOfficers: [MIA.accountId] };
  s.h.tickets.names.set(MIA.accountId, MIA.displayName);
  const ticket = { issueKey: must(parseJiraIssueKey('RISK-1')), issueUrl: 'https://acme.atlassian.net/browse/RISK-1' };
  await s.h.store.putRisk(ticket.issueKey, { v: 'v1', key: second.key, requester: AUTHOR, justification: WHY, dueDate: '2026-12-10' as never, ticket, createdAt: '2026-11-26T10:00:00.000Z' as never });
  await handleIssueUpdated(s.h.deps, { issue: { key: 'RISK-1' }, changelog: { items: [{ field: 'status', toString: 'Risk Accepted' }] }, atlassianId: MIA.accountId });
  assert.deepEqual(s.h.gate.decisions.map((decision) => decision.type), ['SIGNOFF']);
  assert.equal(s.h.store.audit.at(-1)?.detail['reason'], 'OFFICER_IS_PETITIONER');
});

test('sponsor: somebody on two rosters is out of both, and is offered by neither', async () => {
  const h = brainHarness();
  h.graph.members.set(APP_TEAM.teamAri, [APP_LEAD, MIA]);
  const s = await scene(h);
  value(await s.petition({}, agentFor(MIA)));
  for (const space of ['MPLAT', 'MOB']) assert.equal((await panelSignoff(s, space, MIA)).reason, 'PETITIONER_CANNOT_SIGN');
  assert.deepEqual((await policies(s)).blockers.map((blocker) => blocker.signers_roster), [['Mo Lead'], ['Ana Lead']]);
  // A later petition for the other space does not ask her either.
  value(await s.petition({ downstream_space: 'MOB' }, agentFor(SPONSOR)));
  assert.deepEqual(mentioned(must(h.comments.posted[1]).body), [SPONSOR.accountId, APP_LEAD.accountId]);
});

test('sponsor: no more than fit are accepted, and one who already counts always is', async () => {
  const s = await scene();
  for (let n = 1; n < MAX_SPONSORS; n += 1) await s.h.store.addSponsor(s.key, person(`712020:s-${n}`, `S ${n}`).accountId);
  value(await s.petition());
  refused(await s.petition({ downstream_space: 'MOB' }, agentFor(OTHER)), 'RATE_LIMITED');
  assert.equal(petitionOf(s, MOB), undefined);
  value(await s.petition({ downstream_space: 'MOB' }));
  assert.equal((await sponsors(s.h.store, s.key)).size, MAX_SPONSORS);
});

test('sponsor: cannot be the risk officer who overrides the commit either, and the refusal is sealed', async () => {
  const s = await scene();
  s.h.store.settingsValue = { ...DEFAULT_SETTINGS, riskProjectKey: 'RISK', overrideStatus: 'Risk Accepted', riskOfficers: [OFFICER.accountId, OTHER.accountId] };
  for (const who of [OFFICER, OTHER]) s.h.tickets.names.set(who.accountId, who.displayName);
  const body = JSON.stringify({ v: 'v1', key: s.key, actor: AUTHOR, justification: 'Hotfix for a production incident; consumers notified.', dueDate: '2026-12-10' });
  const headers = signRequest({ method: 'POST', path: BRAIN_ROUTES.acceptRisk, body }, TEST_KEY, s.h.clock.now.getTime());
  const { ticket } = JSON.parse((await handleBrainRequest(s.h.deps, { method: 'POST', userPath: BRAIN_ROUTES.acceptRisk, headers, body })).body);
  value(await s.petition({}, agentFor(OFFICER)));

  const moveBy = (who: RosterMember) =>
    handleIssueUpdated(s.h.deps, { issue: { key: ticket.issueKey }, changelog: { items: [{ field: 'status', toString: 'Risk Accepted' }] }, atlassianId: who.accountId });
  await moveBy(OFFICER);
  assert.equal(s.h.gate.decisions.length, 0);
  const refusal = s.h.store.audit.at(-1);
  assert.ok(refusal?.kind === 'OVERRIDE_REFUSED' && refusal.detail['reason'] === 'OFFICER_IS_PETITIONER' && auditHolds(refusal, TEST_KEY));
  await moveBy(OTHER);
  assert.deepEqual(s.h.gate.decisions.map((decision) => decision.type), ['RISK_ACCEPTED']);
});

test('sponsors: over every space of the commit, and no other commit', async () => {
  const s = await scene();
  value(await s.petition({}, agentFor(SPONSOR)));
  value(await s.petition({ downstream_space: 'MOB' }, agentFor(OTHER)));
  assert.deepEqual(await sponsors(s.h.store, s.key), new Set([SPONSOR.accountId, OTHER.accountId]));
  assert.deepEqual(await sponsors(s.h.store, { ...s.key, headSha: must(parseCommitSha(NEW_SHA)) }), new Set());
});

// --- the consent card -------------------------------------------------------------

test('card: shows the petition for exactly its commit and space, naming the person when the roster knows them', async () => {
  const s = await scene();
  const card = cardOf(s.h, MPLAT);
  const shown = async () => {
    const view = await consentView(s.h.deps, card, MO.accountId);
    assert.ok(view.status === 'READY');
    return view;
  };
  assert.equal((await shown()).petition, null);
  value(await s.petition({ downstream_space: 'MOB' }, agentFor(APP_LEAD)));
  assert.equal((await shown()).petition, null, 'a petition for another space is not on this card');
  value(await s.petition({ migration_strategy: 'Nothing to do for the mobile team.' }, agentFor(APP_LEAD)));
  assert.deepEqual((await shown()).petition, {
    id: petitionId(s.key, MPLAT),
    agent: "Ana Lead's agent (token 0123456789abcdef)",
    onBehalfOf: 'Ana Lead',
    justification: WHY,
    migrationStrategy: 'Nothing to do for the mobile team.',
    evidenceUrl: null,
    petitionedAt: s.h.clock.now.toISOString(),
  });
  assert.equal((await shown()).blockedReason, null, 'a petition blocks nobody but the person behind it');

  for (const state of ['POSTING', 'FAILED'] as const) {
    const posted = must(recordOf(s));
    await s.h.store.putPetition({ ...posted, state });
    assert.equal((await shown()).petition, null, state);
    await s.h.store.putPetition({ ...posted, state: 'POSTED', onBehalfOf: SPONSOR.accountId });
    assert.equal((await shown()).petition?.onBehalfOf, SPONSOR.accountId, 'on no roster: the account id');
  }
  await setState(s, 'VOID');
  assert.equal((await shown()).petition, null, 'void');
  s.h.gate.statusReply = (request) => ok({ v: 'v1', key: request.key, current: false, state: 'SIGNOFF_REQUIRED', signed: [] });
  assert.equal((await shown()).petition, null, 'stale');
});

// --- the one rule -----------------------------------------------------------------

test('the one rule: nothing under mcp/ imports anything that signs, attests or decides, or calls Gate to', () => {
  const directory = new URL('.', import.meta.url);
  const files = readdirSync(directory).filter((name) => name.endsWith('.ts') && !name.endsWith('.test.ts'));
  assert.ok(files.includes('tools.ts') && files.includes('petition.ts') && files.includes('rovo.ts'));
  for (const file of files) {
    const source = readFileSync(new URL(file, directory), 'utf8');
    for (const [statement] of source.matchAll(/import[^;]*?from '[^']+'/g)) {
      assert.doesNotMatch(statement, /\b(attest|attestVerdict|recordSignoff|push|pushDecision|pushVerdict|handleSignoff|approveConsent)\b|\* as /, file);
    }
    assert.doesNotMatch(source, /pushDecision|pushVerdict|putPairing|putSettings|putException|putRisk|'(SIGNOFF|RISK_ACCEPTED)'/, file);
  }
});

test('the one rule: after every tool has run, Gate holds no decision and the commit is as blocked as before', async () => {
  const s = await scene();
  s.h.gate.simulateReply = () => ok(simulated());
  const pushed = s.h.gate.pushed.length;
  const analyses = new Map(s.h.store.finished);
  for (const name of MCP_TOOL_NAMES) value(await s.run(agentFor(SPONSOR), name, argsFor(name)));
  assert.deepEqual([s.h.gate.decisions.length, s.h.gate.pushed.length], [0, pushed]);
  assert.deepEqual(s.h.store.finished, analyses);
  assert.deepEqual([s.h.store.exceptions.size, s.h.store.risks.size, s.h.tickets.created.length], [0, 0, 0]);
  assert.equal((await policies(s)).merge_status, 'BLOCKED');
  assert.equal(s.h.store.finished.has(analysisKeyString(s.key)), true);
});

// --- Rovo -------------------------------------------------------------------------

interface RovoLog {
  readonly browsed: string[];
  readonly callers: string[];
  readonly loadedFor: string[];
}

function rovoPorts(s: Scene, change: Partial<RovoPorts> = {}): RovoPorts & RovoLog {
  const log: RovoLog = { browsed: [], callers: [], loadedFor: [] };
  return {
    ...log,
    canAskJira: async () => true,
    mayBrowse: async (spaceKey) => (log.browsed.push(spaceKey), ok(true)),
    allowCall: async (callerId) => (log.callers.push(callerId), true),
    toolsFor: async (accountId) => (log.loadedFor.push(accountId), ok((principal, name, args) => s.run(principal, name, args) as Promise<ToolOutcome>)),
    ...change,
  };
}

const rovoContext = { principal: { accountId: SPONSOR.accountId }, installContext: 'ari:cloud:jira::site/1' };
const rovoPayload = { pr_id: `${REPO}#7`, downstream_space: 'MPLAT', justification: WHY, migration_strategy: '', automated_test_evidence_url: '', context: { cloudId: '1', moduleKey: 'ripple' } };

test('rovo: acts for the person in the Forge context, as Atlassian Rovo, and only where they can browse the service', async () => {
  const s = await scene();
  const ports = rovoPorts(s);
  const output = await runRovoAction(ports, 'ripple_petition_consent', rovoPayload, rovoContext);
  assert.deepEqual(output, { petition_id: petitionId(s.key, MPLAT), jira_issue_key: cardOf(s.h, MPLAT), status: 'PENDING_HUMAN_REVIEW' });
  assert.deepEqual([petitionOf(s)?.agent, petitionOf(s)?.credential, petitionOf(s)?.onBehalfOf], ['Atlassian Rovo', 'Rovo', SPONSOR.accountId]);
  assert.deepEqual([ports.browsed, ports.loadedFor], [['PLAT', 'PLAT', 'MPLAT', 'MOB'], [SPONSOR.accountId]]);
  assert.match(must(ports.callers[0]), /^rovo-[0-9a-f]{16}$/);
  assert.ok(!must(ports.callers[0]).includes(SPONSOR.accountId));

  const blocking = await runRovoAction(ports, 'ripple_get_blocking_policies', { ...policiesArgs, context: {} }, rovoContext);
  assert.ok('merge_status' in blocking && blocking.merge_status === 'BLOCKED');
  const notTheirs = rovoPorts(s, { mayBrowse: async () => ok(false) });
  assert.deepEqual(await runRovoAction(notTheirs, 'ripple_get_blocking_policies', policiesArgs, rovoContext), { error: NOT_FOUND });
  // Whether that cannot be found out, or the answer is no, is the same: only of what exists can it be asked.
  const unsure = await runRovoAction(rovoPorts(s, { mayBrowse: async () => err('HTTP 500') }), 'ripple_get_blocking_policies', policiesArgs, rovoContext);
  assert.deepEqual(unsure, { error: NOT_FOUND });
});

test('rovo: without a principal in the context it fails closed, whatever account the payload names', async () => {
  const s = await scene();
  const ports = rovoPorts(s);
  const claims = { ...rovoPayload, accountId: MO.accountId, principal: { accountId: MO.accountId }, context: { principal: { accountId: MO.accountId }, accountId: MO.accountId } };
  for (const context of [undefined, null, {}, { principal: null }, { principal: {} }, { principal: { accountId: '' } }, { principal: { accountId: 'no spaces allowed' } }, { accountId: MO.accountId }, 'x']) {
    assert.deepEqual(await runRovoAction(ports, 'ripple_petition_consent', claims, context), { error: NOT_FOUND });
  }
  assert.deepEqual([ports.callers, ports.loadedFor, s.h.gate.inspected.length], [[], [], 0], 'nothing was even loaded');

  // With a principal, an account id in the payload changes nothing.
  await runRovoAction(ports, 'ripple_petition_consent', claims, rovoContext);
  assert.equal(petitionOf(s)?.onBehalfOf, SPONSOR.accountId);
});

test('rovo: a repository no space owns is not found, and neither is a pull request of a service the person cannot browse', async () => {
  const s = await scene();
  const ports = rovoPorts(s);
  s.live.serviceSpace = null;
  assert.deepEqual(await runRovoAction(ports, 'ripple_get_blocking_policies', policiesArgs, rovoContext), { error: NOT_FOUND });
  s.h.gate.inspectReply = () => ok({ ...NOT_OPEN, serviceSpace: null });
  assert.deepEqual(await runRovoAction(ports, 'ripple_get_blocking_policies', policiesArgs, rovoContext), { error: NOT_FOUND });
  assert.deepEqual(ports.browsed, [], 'Jira is not asked about a space that is not there');
  s.h.gate.inspectReply = () => ok(NOT_OPEN);
  const closed = await runRovoAction(ports, 'ripple_get_blocking_policies', policiesArgs, rovoContext);
  assert.ok('error' in closed && JSON.stringify(closed.error).includes('PR_NOT_OPEN'));
});

test('rovo: all three tools, with every optional field; access goes by the names Gate returned', async () => {
  const s = await scene();
  const asked: string[] = [];
  const ports = rovoPorts(s, { mayBrowse: async (spaceKey) => (asked.push(spaceKey), ok(spaceKey !== 'MOB')) });
  s.h.gate.simulateReply = () => ok(simulated());
  const impact = await runRovoAction(ports, 'ripple_simulate_impact', { ...simulateArgs, context: {} }, rovoContext);
  assert.deepEqual(impact, { triggered_rules: ['D3.auth-token'], impacted_downstream_spaces: ['MPLAT', 'MOB'], will_block_merge: true, estimated_signers: ['Mia Dev', 'Mo Lead'] });
  assert.equal(asked[0], 'PLAT');
  const blocking = await runRovoAction(ports, 'ripple_get_blocking_policies', policiesArgs, rovoContext);
  assert.ok('blockers' in blocking && JSON.stringify(blocking.blockers).includes(WITHHELD));
  const full = { ...rovoPayload, migration_strategy: 'Nothing to do before the end of the year.', automated_test_evidence_url: 'https://ci.example/1' };
  value(ok(await runRovoAction(ports, 'ripple_petition_consent', full, rovoContext)) as ToolOutcome<'ripple_petition_consent'>);
  assert.deepEqual([petitionOf(s)?.state, petitionOf(s)?.migrationStrategy, petitionOf(s)?.evidenceUrl], ['POSTED', full.migration_strategy, full.automated_test_evidence_url]);

  // A name that Gate resolves to a service the person cannot browse is not found.
  s.h.gate.simulateReply = () => ok(simulated({ serviceSpace: MOB }));
  assert.deepEqual(await runRovoAction(ports, 'ripple_simulate_impact', simulateArgs, rovoContext), { error: NOT_FOUND });
});

test('rovo: only declared inputs are copied, own properties only, and empty optional ones are dropped', () => {
  assert.deepEqual(rovoArguments('ripple_petition_consent', rovoPayload), { pr_id: `${REPO}#7`, downstream_space: 'MPLAT', justification: WHY });
  assert.deepEqual(rovoArguments('ripple_petition_consent', { ...rovoPayload, migration_strategy: 'text', justification: '' }), { pr_id: `${REPO}#7`, downstream_space: 'MPLAT', justification: '', migration_strategy: 'text' });
  assert.deepEqual(rovoArguments('ripple_simulate_impact', { ...simulateArgs, pr_id: '7', context: {} }), simulateArgs);
  assert.deepEqual(rovoArguments('ripple_get_blocking_policies', Object.create(policiesArgs)), {});
  for (const payload of [null, undefined, 'text', 7]) assert.deepEqual(rovoArguments('ripple_get_blocking_policies', payload), {});
});

test('rovo: if Jira cannot be asked as the person at all, every repository gets the same answer, and none is looked for', async () => {
  const s = await scene();
  const ports = rovoPorts(s, { canAskJira: async () => false });
  const answers = new Set<string>();
  for (const name of MCP_TOOL_NAMES) {
    const missing = name === 'ripple_petition_consent' ? { pr_id: 'acme/nothing#7' } : { repo_slug: 'nothing' };
    for (const args of [argsFor(name), { ...argsFor(name), ...missing }]) answers.add(JSON.stringify(await runRovoAction(ports, name, args, rovoContext)));
  }
  assert.equal(answers.size, 1);
  assert.match([...answers].join(), /"UPSTREAM_UNAVAILABLE".*"retryable":true/);
  assert.deepEqual([s.h.gate.inspected.length, s.h.gate.simulated.length, ports.loadedFor.length, ports.browsed.length], [0, 0, 0, 0]);
});

test('rovo: rate limited before anything is loaded; failures become an error object, never an exception', async () => {
  const s = await scene();
  const limited = rovoPorts(s, { allowCall: async () => false });
  const refusal = await runRovoAction(limited, 'ripple_get_blocking_policies', policiesArgs, rovoContext);
  assert.ok('error' in refusal && JSON.stringify(refusal.error).includes('"RATE_LIMITED"') && JSON.stringify(refusal.error).includes('"retryable":true'));
  assert.deepEqual(limited.loadedFor, []);

  const unreadable = await runRovoAction(rovoPorts(s, { toolsFor: async () => err('kvs is down') }), 'ripple_get_blocking_policies', policiesArgs, rovoContext);
  assert.ok('error' in unreadable && !JSON.stringify(unreadable).includes('kvs'));
  const thrown = await runRovoAction(rovoPorts(s, { allowCall: async () => Promise.reject(new Error('kvs is down')) }), 'ripple_get_blocking_policies', policiesArgs, rovoContext);
  assert.ok('error' in thrown && JSON.stringify(thrown.error).includes('INTERNAL') && !JSON.stringify(thrown).includes('kvs'));
});

// --- interleavings ----------------------------------------------------------------

/**
 * Runs tasks with every storage, Gate and Jira operation as one step, in an order chosen by
 * `seed`: each waits for its turn, so any two operations of different tasks may swap.
 */
async function interleave(h: BrainHarness, seed: number, tasks: readonly ((deps: BrainHarness['deps']) => Promise<unknown>)[]): Promise<void> {
  let random = seed;
  const next = (bound: number): number => {
    random = (random * 1_103_515_245 + 12_345) % 2_147_483_648;
    return Math.floor((random / 2_147_483_648) * bound);
  };
  const waiting: (() => void)[] = [];
  const stepped = <T extends object>(target: T): T =>
    new Proxy(target, {
      get(object, name) {
        const member: unknown = Reflect.get(object, name);
        if (typeof member !== 'function') return member;
        return async (...args: unknown[]): Promise<unknown> => {
          await new Promise<void>((resolve) => waiting.push(resolve));
          return Reflect.apply(member, object, args);
        };
      },
    });
  const deps = { ...h.deps, store: stepped(h.store), gate: stepped(h.gate), comments: stepped(h.comments), spaces: stepped(h.spaces) };
  let running = tasks.length;
  const all = tasks.map((task) => task(deps).finally(() => (running -= 1)));
  while (running > 0) {
    await new Promise((resolve) => setImmediate(resolve));
    const [turn] = waiting.splice(next(Math.max(waiting.length, 1)), 1);
    turn?.();
  }
  await Promise.all(all);
}

const idle = async (deps: BrainHarness['deps'], turns: number): Promise<void> => {
  for (let turn = 0; turn < turns; turn += 1) await deps.store.claimedAt('idle');
};

test('interleavings: nobody both signs a commit and has an agent petition for it, in whatever order the two run', async (t) => {
  t.mock.method(console, 'log', () => {});
  let signedOnly = 0;
  let petitionedOnly = 0;
  for (let seed = 1; seed <= 600; seed += 1) {
    const s = await scene();
    const args = { pr_id: `${REPO}#7`, downstream_space: 'MPLAT', justification: WHY };
    await interleave(s.h, seed, [
      // An agent that is refused asks again at once.
      async (deps) => (await toolRunner(deps)(agentFor(MIA), 'ripple_petition_consent', args), toolRunner(deps)(agentFor(MIA), 'ripple_petition_consent', args)),
      // Signing takes far fewer steps than petitioning, so it starts at every point along the way.
      async (deps) => (await idle(deps, seed % 30), recordSignoff(deps, s.key, MPLAT, MIA.accountId)),
    ]);
    const consented = s.h.gate.decisions.length > 0;
    const asked = s.h.comments.posted.length > 0;
    assert.ok(!(consented && asked), `seed ${seed}: MIA signed and her agent's petition was posted`);
    if (consented) signedOnly += 1;
    if (asked) petitionedOnly += 1;
  }
  assert.ok(signedOnly > 20 && petitionedOnly > 20, `both outcomes were reached: ${signedOnly} signed, ${petitionedOnly} petitioned`);
});

test('interleavings: the same for a risk officer who overrides while their agent petitions', async (t) => {
  t.mock.method(console, 'log', () => {});
  for (let seed = 1; seed <= 300; seed += 1) {
    const s = await scene();
    s.h.store.settingsValue = { ...DEFAULT_SETTINGS, riskProjectKey: 'RISK', overrideStatus: 'Risk Accepted', riskOfficers: [OFFICER.accountId] };
    s.h.tickets.names.set(OFFICER.accountId, OFFICER.displayName);
    const ticket = { issueKey: must(parseJiraIssueKey('RISK-1')), issueUrl: 'https://acme.atlassian.net/browse/RISK-1' };
    await s.h.store.putRisk(ticket.issueKey, { v: 'v1', key: s.key, requester: AUTHOR, justification: WHY, dueDate: '2026-12-10' as never, ticket, createdAt: '2026-11-26T10:00:00.000Z' as never });
    await interleave(s.h, seed, [
      (deps) => toolRunner(deps)(agentFor(OFFICER), 'ripple_petition_consent', { pr_id: `${REPO}#7`, downstream_space: 'MPLAT', justification: WHY }),
      async (deps) => (await idle(deps, seed % 30), handleIssueUpdated(deps, { issue: { key: 'RISK-1' }, changelog: { items: [{ field: 'status', toString: 'Risk Accepted' }] }, atlassianId: OFFICER.accountId })),
    ]);
    assert.ok(!(s.h.gate.decisions.length > 0 && s.h.comments.posted.length > 0), `seed ${seed}`);
  }
});

test('interleavings: however many agents petition at once, one space gets one comment per commit', async (t) => {
  t.mock.method(console, 'log', () => {});
  for (let seed = 1; seed <= 200; seed += 1) {
    const s = await scene();
    const args = { pr_id: `${REPO}#7`, downstream_space: 'MPLAT', justification: WHY };
    await interleave(s.h, seed, [SPONSOR, SPONSOR, OTHER].map((who) => (deps: BrainHarness['deps']) => toolRunner(deps)(agentFor(who), 'ripple_petition_consent', args)));
    assert.equal(s.h.comments.posted.length, 1, `seed ${seed}`);
  }
});

test('a petition that meets its sponsor signing posts nothing; having once tried to sign, they cannot be petitioned for', async () => {
  const s = await scene();
  await s.h.store.claimOnce(BRAIN_STORAGE.deciding(s.key, MIA.accountId));
  refused(await s.petition({}, agentFor(MIA)), 'PRINCIPAL_ALREADY_SIGNED');
  assert.deepEqual([petitionOf(s), s.h.comments.posted.length, s.h.store.audit.length], [undefined, 0, 0]);
  // Seen before anything was written, so nothing stands in the way of signing.
  assert.equal((await panelSignoff(s, 'MPLAT', MIA)).outcome, 'RECORDED');
  // It does not block somebody else's agent either.
  value(await s.petition({ downstream_space: 'MPLAT' }, agentFor(SPONSOR)));
});

test('a petition that meets its sponsor signing at the last moment stays refused, however often the agent tries', async () => {
  const s = await scene();
  // MIA's sign-off has announced itself and looked for a petition, and is now on its way to Gate.
  const addSponsor = s.h.store.addSponsor.bind(s.h.store);
  s.h.store.addSponsor = async (key, accountId, slot) => {
    await s.h.store.claimOnce(BRAIN_STORAGE.deciding(s.key, MIA.accountId));
    return addSponsor(key, accountId, slot);
  };
  for (let attempt = 0; attempt < 3; attempt += 1) refused(await s.petition({}, agentFor(MIA)), 'PRINCIPAL_ALREADY_SIGNED');
  assert.deepEqual([petitionOf(s)?.state, s.h.comments.posted.length, s.h.store.audit.length], ['REFUSED', 0, 0]);
  assert.equal((await panelSignoff(s, 'MPLAT', MIA)).reason, 'PETITIONER_CANNOT_SIGN', 'both gave way: the person stays out');
});

test('sponsor: taking over a failed petition does not free the person it was first made for', async () => {
  const s = await scene();
  s.h.comments.failure = { kind: 'FAILED', message: 'timeout' };
  refused(await s.petition({}, agentFor(MIA)), 'UPSTREAM_UNAVAILABLE', true);
  s.h.comments.failure = null;
  later(s, ATTEMPT_COOLDOWN_MS);
  value(await s.petition({}, agentFor(SPONSOR)));
  assert.deepEqual(await sponsors(s.h.store, s.key), new Set([MIA.accountId, SPONSOR.accountId]));
  assert.equal((await panelSignoff(s, 'MPLAT', MIA)).reason, 'PETITIONER_CANNOT_SIGN');
});

test('crash: one right after opening an attempt blocks the space for two minutes, not until the next commit', async () => {
  const s = await scene();
  s.h.store.getConsent = async () => Promise.reject(new Error('invocation killed'));
  await s.h.store.rememberPetitioned(s.key, MPLAT);
  await s.h.store.openPetition({ v: 'v1', id: petitionId(s.key, MPLAT), key: s.key, spaceKey: MPLAT, issueKey: cardOf(s.h, MPLAT), state: 'OPENED', attempt: 1, agent: 'x', credential: 'token x', onBehalfOf: OTHER.accountId, justification: WHY, migrationStrategy: null, evidenceUrl: null, commentId: null, updatedAt: s.h.clock.now.toISOString() as PetitionRecord['updatedAt'] });
  Reflect.deleteProperty(s.h.store, 'getConsent');
  refused(await s.petition(), 'RATE_LIMITED', true);
  later(s, POSTING_STUCK_MS);
  value(await s.petition());
  assert.equal(petitionOf(s)?.attempt, 2);
  assert.deepEqual(s.h.store.audit.map((event) => event.kind), ['AGENT_PETITIONED'], 'the one nobody was asked by is not on record');
});

test('audit: no comment without an entry: if it cannot be written, nothing is posted', async () => {
  const s = await scene();
  s.h.store.appendAudit = async () => {
    throw new Error('kvs down');
  };
  refused(await s.petition(), 'INTERNAL');
  assert.equal(s.h.comments.posted.length, 0);
});

// --- crashes ----------------------------------------------------------------------

/** The `nth` storage, Gate or Jira operation fails, before or after it takes effect, and so does everything behind it. */
function dyingAt(h: BrainHarness, nth: number, when: 'before' | 'after'): { readonly deps: BrainHarness['deps']; readonly died: () => boolean } {
  let count = 0;
  let dead = false;
  const mortal = <T extends object>(target: T): T =>
    new Proxy(target, {
      get(object, name) {
        const member: unknown = Reflect.get(object, name);
        if (typeof member !== 'function') return member;
        return async (...args: unknown[]): Promise<unknown> => {
          if (dead) throw new Error('invocation killed');
          count += 1;
          if (count !== nth) return Reflect.apply(member, object, args);
          dead = true;
          if (when === 'after') await Reflect.apply(member, object, args);
          throw new Error('invocation killed');
        };
      },
    });
  const { store, gate, comments, spaces, consentTasks } = h;
  return { deps: { ...h.deps, store: mortal(store), gate: mortal(gate), comments: mortal(comments), spaces: mortal(spaces), consentTasks: mortal(consentTasks) }, died: () => dead };
}

test('concurrent: agents of both owners of a space cannot bar both of them, in whatever order they run', async (t) => {
  t.mock.method(console, 'log', () => {});
  for (let seed = 1; seed <= 300; seed += 1) {
    for (const spaces of [['MPLAT', 'MPLAT'], ['MPLAT', 'MOB']] as const) {
      const s = await scene();
      const ask = (who: RosterMember, downstream_space: string) => (deps: BrainHarness['deps']) => toolRunner(deps)(agentFor(who), 'ripple_petition_consent', { pr_id: `${REPO}#7`, downstream_space, justification: WHY });
      await interleave(s.h, seed, [ask(MO, spaces[0]), ask(MIA, spaces[1])]);
      assert.ok((await sponsors(s.h.store, s.key)).size <= 1, `seed ${seed}, ${spaces.join()}: both barred`);
      assert.equal((await policies(s)).merge_status, 'BLOCKED', `seed ${seed}`);
    }
  }
});

test('crashes: killed at any step, a petition is on record and excludes its sponsor before anybody sees it, and a retry completes it with one comment', async (t) => {
  for (const method of ['log', 'warn', 'error'] as const) t.mock.method(console, method, () => {});
  const args = { pr_id: `${REPO}#7`, downstream_space: 'MPLAT', justification: WHY };
  let steps = 0;
  for (const cards of [true, false]) {
    for (const when of ['before', 'after'] as const) {
      for (let nth = 1; ; nth += 1) {
        const at = `${when} step ${nth}${cards ? '' : ', without a card'}`;
        const s = await scene();
        if (!cards) {
          s.h.store.consents.clear();
          s.h.store.consentTasks.clear();
          s.h.consentTasks.created.length = 0;
          later(s, CARD_GRACE_MS);
        }
        const { deps, died } = dyingAt(s.h, nth, when);
        const outcome = await toolRunner(deps)(agentFor(MIA), 'ripple_petition_consent', args);
        if (!died()) {
          assert.ok(outcome.ok, at);
          break;
        }
        steps += 1;
        const consistent = async (): Promise<void> => {
          if (s.h.comments.posted.length === 0) return;
          assert.ok((await sponsors(s.h.store, s.key)).has(MIA.accountId), `${at}: asked for, but not excluded`);
          assert.ok(s.h.store.audit.some((event) => event.kind === 'AGENT_PETITIONED' && event.detail['onBehalfOf'] === MIA.accountId), `${at}: asked for, but not on record`);
          assert.equal(petitionOf(s)?.onBehalfOf, MIA.accountId, at);
        };
        await consistent();
        // The agent tries again, as it is told to, until it is answered.
        let answered = false;
        for (let round = 0; round < 8 && !answered; round += 1) {
          const again = await s.petition({}, agentFor(MIA));
          answered = again.ok;
          if (!again.ok) assert.ok(again.error.retryable, `${at}: ${again.error.code}`);
          await consistent();
          later(s, 60_000);
        }
        assert.ok(answered, `${at}: never answered`);
        assert.deepEqual([liveComments(s).length, petitionOf(s)?.state], [1, 'POSTED'], at);
        assert.equal((await panelSignoff(s, 'MPLAT', MIA)).reason, 'PETITIONER_CANNOT_SIGN', at);
      }
    }
  }
  assert.ok(steps > 60, `${steps} steps`);
});
