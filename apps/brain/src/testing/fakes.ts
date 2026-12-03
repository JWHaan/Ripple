/** In-memory implementations of Brain's ports, for unit and cross-app tests. */
import {
  analysisKeyString,
  err,
  isoNow,
  ok,
  parseAccountId,
  parseJiraIssueKey,
  parseSpaceKey,
  parseTeamAri,
  parseIsoTimestamp,
  parseWorkspaceUuid,
  sealOf,
  type AccountId,
  type CommitSha,
  type PrRef,
  type AnalysisKey,
  type CallError,
  type Decision,
  type DecisionPushResponse,
  type InspectRequest,
  type InspectResponse,
  type IsoTimestamp,
  type JiraIssueKey,
  type PairProofRequest,
  type PairProofResponse,
  type RiskTicket,
  type Result,
  type RosterMember,
  type SigningKey,
  type OwnerRequest,
  type OwnerResponse,
  type SimulateRequest,
  type SimulateResponse,
  type SpaceKey,
  type StatusRequest,
  type StatusResponse,
  type TeamAri,
  type TeamRef,
  type Verdict,
  type VerdictPushResponse,
  type WorkspaceUuid,
  prKeyString,
} from '@ripple/contracts';
import { phaseOf } from '../pairing.ts';
import { namesPetition } from '../mcp/petition.ts';
import type {
  BrainDeps,
  BrainStore,
  ConsentTasks,
  DirectoryError,
  GateClient,
  GraphError,
  IssueComments,
  IssueTracker,
  JiraSpace,
  JobQueue,
  NarrativeModel,
  NarrativeModelError,
  RiskTickets,
  SpaceDirectory,
  TeamGraph,
  TicketError,
} from '../ports.ts';
import {
  BRAIN_STORAGE,
  DEFAULT_SETTINGS,
  MAX_PETITIONS_PER_PR,
  type AdfDocument,
  type AnalysisRecord,
  type BrainAuditEvent,
  type ConsentRecord,
  type ConsentTaskRecord,
  type FinishedAnalysis,
  type JiraCreateIssueRequest,
  type PairingOffer,
  type PairingRecord,
  type PetitionRecord,
  type RiskExceptionRecord,
  type RosterEstimate,
} from '../types.ts';
import type { AdminSettings } from '../ui-contract.ts';

function must<T>(value: T | null): T {
  if (value === null) throw new Error('invalid test fixture value');
  return value;
}

export const space = (key: string): SpaceKey => must(parseSpaceKey(key));
export const team = (id: string, displayName = id): TeamRef => ({ teamAri: must(parseTeamAri(`ari:cloud:identity::team/${id}`)), displayName });
export const person = (id: string, displayName = id): RosterMember => ({ accountId: must(parseAccountId(id)), displayName });
export const TEST_KEY: SigningKey = { id: 'test', secret: 'k'.repeat(64) };
/** The workspace of the `analyze-request` fixture and of TEST_KEY's pairing. */
export const TEST_WS: WorkspaceUuid = must(parseWorkspaceUuid('11111111-1111-4111-8111-111111111111'));
export const TEST_GATE_URL = 'https://c0ffee00-0000-4000-8000-000000000001.webtrigger.atlassian.app/gate';
const PAIRED_AT = must(parseIsoTimestamp('2026-11-26T09:00:00.000Z'));

export class MemorySpaces implements SpaceDirectory {
  readonly spaces = new Map<SpaceKey, JiraSpace>();
  failure: DirectoryError | null = null;
  add(key: string, name: string, lead: RosterMember | null = null): this {
    this.spaces.set(space(key), { key: space(key), id: String(10000 + this.spaces.size), name, lead });
    return this;
  }
  async getSpace(key: SpaceKey): Promise<Result<JiraSpace | null, DirectoryError>> {
    return this.failure === null ? ok(this.spaces.get(key) ?? null) : err(this.failure);
  }
}

export class MemoryGraph implements TeamGraph {
  readonly spaceTeams = new Map<SpaceKey, TeamRef[]>();
  readonly userTeams = new Map<AccountId, TeamRef[]>();
  readonly members = new Map<TeamAri, RosterMember[]>();
  failure: GraphError | null = null;
  actor: AccountId | null;
  constructor(actor: AccountId | null = null) {
    this.actor = actor;
  }
  private check(actor: AccountId | null): GraphError | null {
    if (actor === null) return { kind: 'NO_ACTOR', message: 'no actor to impersonate' };
    return this.failure;
  }
  as(actor: AccountId | null): TeamGraph {
    return {
      teamsForSpace: async (target) => {
        const failure = this.check(actor);
        return failure === null ? ok(this.spaceTeams.get(target.key) ?? []) : err(failure);
      },
      teamsForUser: async (accountId) => {
        const failure = this.check(actor);
        return failure === null ? ok(this.userTeams.get(accountId) ?? []) : err(failure);
      },
      membersOf: async (teamAri) => {
        const failure = this.check(actor);
        return failure === null ? ok(this.members.get(teamAri) ?? []) : err(failure);
      },
    };
  }
  async teamsForSpace(target: JiraSpace): Promise<Result<readonly TeamRef[], GraphError>> {
    return this.as(this.actor).teamsForSpace(target);
  }
  async teamsForUser(accountId: AccountId): Promise<Result<readonly TeamRef[], GraphError>> {
    return this.as(this.actor).teamsForUser(accountId);
  }
  async membersOf(teamAri: TeamAri): Promise<Result<readonly RosterMember[], GraphError>> {
    return this.as(this.actor).membersOf(teamAri);
  }
}

export class MemoryBrainStore implements BrainStore {
  readonly finished = new Map<string, FinishedAnalysis>();
  readonly analyses = new Map<string, AnalysisRecord>();
  readonly exceptions = new Map<string, RiskExceptionRecord>();
  readonly risks = new Map<JiraIssueKey, RiskExceptionRecord>();
  readonly consentTasks = new Map<string, ConsentTaskRecord>();
  readonly consents = new Map<JiraIssueKey, ConsentRecord>();
  readonly secrets = new Map<string, unknown>();
  settingsValue: AdminSettings = DEFAULT_SETTINGS;
  pairingRecord: PairingRecord | null = null;
  offer: PairingOffer | null = null;
  readonly claims = new Set<string>();
  readonly claimTimes = new Map<string, IsoTimestamp>();
  /** Replaced by the harness, so claims carry the test's time. */
  clock: { readonly now: Date } = { now: new Date('2026-11-26T10:00:00.000Z') };
  readonly audit: BrainAuditEvent[] = [];
  readonly petitions = new Map<string, PetitionRecord>();
  readonly sponsors = new Map<string, AccountId[]>();
  readonly rosterEstimates = new Map<SpaceKey, RosterEstimate>();
  /** Every state a petition was ever written in, for tests that assert nothing was. */
  readonly petitionWrites: PetitionRecord[] = [];
  /** Non-null = writes of index entries and estimates throw, as Forge storage does when it is down. */
  indexFailure: string | null = null;

  async getAnalysis(key: AnalysisKey): Promise<AnalysisRecord | null> {
    return this.finished.get(analysisKeyString(key)) ?? this.analyses.get(analysisKeyString(key)) ?? null;
  }
  async finishAnalysis(record: FinishedAnalysis): Promise<FinishedAnalysis> {
    const key = analysisKeyString(record.key);
    this.finished.set(key, this.finished.get(key) ?? record);
    return this.finished.get(key) ?? record;
  }
  async putAnalysis(record: AnalysisRecord): Promise<void> {
    this.analyses.set(analysisKeyString(record.key), record);
  }
  async getException(key: AnalysisKey): Promise<RiskExceptionRecord | null> {
    return this.exceptions.get(analysisKeyString(key)) ?? null;
  }
  async putException(record: RiskExceptionRecord): Promise<void> {
    this.exceptions.set(analysisKeyString(record.key), record);
  }
  async getRisk(issueKey: JiraIssueKey): Promise<RiskExceptionRecord | null> {
    return this.risks.get(issueKey) ?? null;
  }
  async putRisk(issueKey: JiraIssueKey, record: RiskExceptionRecord): Promise<void> {
    this.risks.set(issueKey, record);
  }
  async getConsentTask(prKey: string, spaceKey: SpaceKey): Promise<ConsentTaskRecord | null> {
    return this.consentTasks.get(`${prKey}:${spaceKey}`) ?? null;
  }
  async claimConsentTask(record: ConsentTaskRecord): Promise<ConsentTaskRecord> {
    const key = `${record.prKey}:${record.spaceKey}`;
    this.consentTasks.set(key, this.consentTasks.get(key) ?? record);
    return this.consentTasks.get(key) ?? record;
  }
  async getConsent(issueKey: JiraIssueKey): Promise<ConsentRecord | null> {
    return this.consents.get(issueKey) ?? null;
  }
  async putConsent(record: ConsentRecord): Promise<void> {
    this.consents.set(record.issueKey, record);
  }
  async getSettings(): Promise<AdminSettings> {
    return this.settingsValue;
  }
  async putSettings(settings: AdminSettings): Promise<void> {
    this.settingsValue = settings;
  }
  async getPairing(): Promise<PairingRecord | null> {
    return this.pairingRecord;
  }
  async putPairing(record: PairingRecord): Promise<void> {
    this.pairingRecord = record;
  }
  async deletePairing(): Promise<void> {
    this.pairingRecord = null;
  }
  async getOffer(): Promise<PairingOffer | null> {
    return this.offer;
  }
  async putOffer(offer: PairingOffer): Promise<void> {
    this.offer = offer;
  }
  async deleteOffer(): Promise<void> {
    this.offer = null;
  }
  async claimOnce(name: string): Promise<boolean> {
    if (this.claims.has(name)) return false;
    this.claims.add(name);
    this.claimTimes.set(name, isoNow(this.clock.now));
    return true;
  }
  async claimedAt(name: string): Promise<IsoTimestamp | null> {
    return this.claims.has(name) ? (this.claimTimes.get(name) ?? isoNow(this.clock.now)) : null;
  }
  private readonly auditIds = new Set<string>();
  async appendAudit(event: BrainAuditEvent, id?: string): Promise<void> {
    if (id !== undefined && this.auditIds.has(`${event.at}:${id}`)) return;
    if (id !== undefined) this.auditIds.add(`${event.at}:${id}`);
    this.audit.push(event);
  }
  async getPetitions(key: AnalysisKey, spaceKey: SpaceKey): Promise<readonly PetitionRecord[]> {
    const attempts: PetitionRecord[] = [];
    for (;;) {
      const record = this.petitions.get(BRAIN_STORAGE.petition(key, spaceKey, attempts.length + 1));
      if (record === undefined) return attempts;
      attempts.push(record);
    }
  }
  async openPetition(record: PetitionRecord): Promise<boolean> {
    const name = BRAIN_STORAGE.petition(record.key, record.spaceKey, record.attempt);
    if (this.petitions.has(name)) return false;
    this.petitions.set(name, record);
    this.petitionWrites.push(record);
    return true;
  }
  async putPetition(record: PetitionRecord): Promise<void> {
    this.petitionWrites.push(record);
    this.petitions.set(BRAIN_STORAGE.petition(record.key, record.spaceKey, record.attempt), record);
  }
  /** Commits by pull request and space, in the order they were petitioned for. */
  readonly petitioned = new Map<string, CommitSha[]>();
  async rememberPetitioned(key: AnalysisKey, spaceKey: SpaceKey): Promise<boolean> {
    const known = this.petitioned.get(`${prKeyString(key)}:${spaceKey}`) ?? [];
    if (known.includes(key.headSha)) return true;
    if (known.length >= MAX_PETITIONS_PER_PR) return false;
    this.petitioned.set(`${prKeyString(key)}:${spaceKey}`, [...known, key.headSha]);
    return true;
  }
  async petitionedCommits(pr: PrRef, spaceKey: SpaceKey): Promise<readonly CommitSha[]> {
    return this.petitioned.get(`${prKeyString(pr)}:${spaceKey}`) ?? [];
  }
  async sponsorsOf({ headSha }: AnalysisKey): Promise<readonly AccountId[]> {
    return [...(this.sponsors.get(headSha) ?? [])];
  }
  /** Without a slot, for tests: the next one. */
  async addSponsor(key: AnalysisKey, accountId: AccountId, slot?: number): Promise<boolean> {
    const known = this.sponsors.get(key.headSha) ?? [];
    if (slot !== undefined && slot !== known.length + 1) return false;
    this.sponsors.set(key.headSha, [...known, accountId]);
    return true;
  }
  async getRosterEstimate(spaceKey: SpaceKey): Promise<RosterEstimate | null> {
    return this.rosterEstimates.get(spaceKey) ?? null;
  }
  async putRosterEstimate(estimate: RosterEstimate): Promise<void> {
    if (this.indexFailure !== null) throw new Error(this.indexFailure);
    this.rosterEstimates.set(estimate.spaceKey, estimate);
  }
}

export class MemoryQueue implements JobQueue {
  readonly jobs: AnalysisKey[] = [];
  failure: string | null = null;
  async enqueue(key: AnalysisKey): Promise<Result<void, string>> {
    if (this.failure !== null) return err(this.failure);
    this.jobs.push(key);
    return ok(undefined);
  }
}

export class FakeModel implements NarrativeModel {
  reply: Result<string, NarrativeModelError> = err('LLM_ERROR');
  prompts: { system: string; user: string }[] = [];
  async complete(system: string, user: string): Promise<Result<string, NarrativeModelError>> {
    this.prompts.push({ system, user });
    return this.reply;
  }
}

/** A Jira issue tracker with a scripted failure mode, shared by the risk and consent fakes. */
class FakeIssues implements IssueTracker {
  readonly created: JiraCreateIssueRequest[] = [];
  readonly attempts: JiraCreateIssueRequest[] = [];
  unassignable = false;
  failure: TicketError | null = null;
  protected ticket(project: string, n: number): RiskTicket {
    const issueKey = must(parseJiraIssueKey(`${project}-${n}`));
    return { issueKey, issueUrl: `https://acme.atlassian.net/browse/${issueKey}` };
  }
  async findByLabel(label: string): Promise<Result<RiskTicket | null, TicketError>> {
    if (this.failure !== null) return err(this.failure);
    const index = this.created.findIndex((issue) => issue.fields.labels.includes(label));
    const issue = this.created[index];
    return ok(index === -1 || issue === undefined ? null : this.ticket(issue.fields.project.key, index + 1));
  }
  async create(issue: JiraCreateIssueRequest): Promise<Result<RiskTicket, TicketError>> {
    if (this.failure !== null) return err(this.failure);
    this.attempts.push(issue);
    if (this.unassignable && issue.fields.assignee !== undefined) return err({ kind: 'INVALID', message: 'create issue: HTTP 400' });
    this.created.push(issue);
    return ok(this.ticket(issue.fields.project.key, this.created.length));
  }
}

export class FakeTickets extends FakeIssues implements RiskTickets {
  configured = true;
  readonly names = new Map<string, string>();
  async actorName(_issueKey: JiraIssueKey, accountId: AccountId): Promise<Result<string | null, TicketError>> {
    return this.failure === null ? ok(this.names.get(accountId) ?? null) : err(this.failure);
  }
  async target(): Promise<Result<{ projectKey: string; issueType: string }, TicketError>> {
    return this.configured ? ok({ projectKey: 'RISK', issueType: 'Task' }) : err({ kind: 'NOT_CONFIGURED', message: 'the risk project is not set' });
  }
  protected override ticket(_project: string, n: number): RiskTicket {
    return super.ticket('RISK', n);
  }
}

export class FakeConsentTasks extends FakeIssues implements ConsentTasks {}

/** Comments on consent cards. `posted` is every comment ever created; `replaced` every edit, in order. */
export class FakeComments implements IssueComments {
  readonly posted: { readonly issueKey: JiraIssueKey; readonly commentId: string; readonly body: AdfDocument }[] = [];
  readonly replaced: { readonly issueKey: JiraIssueKey; readonly commentId: string; readonly body: AdfDocument }[] = [];
  failure: TicketError | null = null;
  /** Runs while Jira is handling a post, for tests of what can happen meanwhile. */
  duringPost: (() => Promise<void>) | null = null;
  async post(issueKey: JiraIssueKey, body: AdfDocument): Promise<Result<{ readonly commentId: string }, TicketError>> {
    if (this.duringPost !== null) await this.duringPost();
    if (this.failure !== null) return err(this.failure);
    const commentId = String(10_001 + this.posted.length);
    this.posted.push({ issueKey, commentId, body });
    return this.losesAnswers ? err({ kind: 'FAILED', message: 'post comment: timeout' }) : ok({ commentId });
  }
  /** Posts that Jira takes but whose answer is lost on the way back. */
  losesAnswers = false;
  /** Comments somebody has deleted in Jira. */
  readonly deleted = new Set<string>();
  async find(issueKey: JiraIssueKey, petitionId: string, attempt: number): Promise<Result<string | null, TicketError>> {
    if (this.failure !== null) return err(this.failure);
    const current = (id: string, body: AdfDocument) => this.replaced.filter((edit) => edit.commentId === id).at(-1)?.body ?? body;
    const match = [...this.posted].reverse().find((comment) => comment.issueKey === issueKey && !this.deleted.has(comment.commentId) && namesPetition(current(comment.commentId, comment.body), petitionId, attempt));
    return ok(match?.commentId ?? null);
  }
  async replace(issueKey: JiraIssueKey, commentId: string, body: AdfDocument): Promise<Result<void, TicketError>> {
    if (this.failure !== null) return err(this.failure);
    if (this.deleted.has(commentId)) return err({ kind: 'GONE', message: 'replace comment: HTTP 404' });
    this.replaced.push({ issueKey, commentId, body });
    return ok(undefined);
  }
}

export class FakeGate implements GateClient {
  readonly decisions: Decision[] = [];
  decisionReply: (decision: Decision) => Result<DecisionPushResponse, CallError> = (decision) =>
    ok({ v: 'v1', key: decision.key, outcome: 'APPLIED', state: decision.type === 'RISK_ACCEPTED' ? 'RISK_ACCEPTED' : 'SIGNOFF_REQUIRED' });
  async pushDecision(decision: Decision): Promise<Result<DecisionPushResponse, CallError>> {
    this.decisions.push(decision);
    return this.decisionReply(decision);
  }
  readonly pushed: Verdict[] = [];
  failure: CallError | null = null;
  async pushVerdict(verdict: Verdict): Promise<Result<VerdictPushResponse, CallError>> {
    if (this.failure !== null) return err(this.failure);
    this.pushed.push(verdict);
    return ok({ v: 'v1', key: verdict.key, outcome: 'STORED' });
  }
  /** Gate's answers to Brain. By default Gate is honest and proves itself with the stored pairing key. */
  private readonly store: BrainStore;
  constructor(store: BrainStore) {
    this.store = store;
  }
  /** The commit each pull request was last analysed at: until a test says otherwise, its head. */
  private headOf({ key }: StatusRequest): CommitSha {
    const pushed = this.pushed.filter((verdict) => prKeyString(verdict.key) === prKeyString(key));
    return pushed.at(-1)?.key.headSha ?? key.headSha;
  }
  statusReply: (request: StatusRequest) => Result<StatusResponse, CallError> = (request) => {
    const head = this.headOf(request);
    return ok({ v: 'v1', key: request.key, current: head === request.key.headSha, head, state: 'SIGNOFF_REQUIRED', signed: [] });
  };
  async status(request: StatusRequest): Promise<Result<StatusResponse, CallError>> {
    return this.statusReply(request);
  }
  /** Until a test says otherwise there is no such pull request or repository. */
  inspectReply: (request: InspectRequest) => Result<InspectResponse, CallError> = () => ok({ v: 'v1', outcome: 'NOT_FOUND' });
  readonly inspected: InspectRequest[] = [];
  async inspect(request: InspectRequest): Promise<Result<InspectResponse, CallError>> {
    this.inspected.push(request);
    return this.inspectReply(request);
  }
  /** Until a test says otherwise, whatever can be inspected or simulated has an owner, and it is the same one. */
  ownerReply: (request: OwnerRequest) => Result<OwnerResponse, CallError> = ({ v, workspace, repoSlug }) => {
    const seen = this.inspectReply({ v, workspace, repoSlug, prId: 7 });
    const found = seen.ok && 'fullName' in seen.value ? seen : this.simulateReply({ v, workspace, repoSlug, diff: 'x' });
    if (!found.ok) return found;
    return 'fullName' in found.value ? ok({ v, outcome: 'FOUND', fullName: found.value.fullName, serviceSpace: found.value.serviceSpace }) : ok({ v, outcome: 'NOT_FOUND' });
  };
  readonly owners: OwnerRequest[] = [];
  async owner(request: OwnerRequest): Promise<Result<OwnerResponse, CallError>> {
    this.owners.push(request);
    return this.ownerReply(request);
  }
  simulateReply: (request: SimulateRequest) => Result<SimulateResponse, CallError> = () => ok({ v: 'v1', outcome: 'NOT_FOUND' });
  readonly simulated: SimulateRequest[] = [];
  async simulate(request: SimulateRequest): Promise<Result<SimulateResponse, CallError>> {
    this.simulated.push(request);
    return this.simulateReply(request);
  }
  pingReply: ((request: PairProofRequest) => Promise<Result<PairProofResponse, CallError>>) | null = null;
  unpairReply: ((request: PairProofRequest) => Promise<Result<PairProofResponse, CallError>>) | null = null;
  async ping(request: PairProofRequest): Promise<Result<PairProofResponse, CallError>> {
    return this.pingReply === null ? this.proof('ping', request) : this.pingReply(request);
  }
  async unpair(request: PairProofRequest): Promise<Result<PairProofResponse, CallError>> {
    return this.unpairReply === null ? this.proof('unpair', request) : this.unpairReply(request);
  }
  private async proof(step: 'ping' | 'unpair', request: PairProofRequest): Promise<Result<PairProofResponse, CallError>> {
    const record = await this.store.getPairing();
    if (record === null) return err({ kind: 'UNREACHABLE', message: 'Gate has no pairing' });
    return ok({ v: 'v1', proof: sealOf('pairing', { step, workspaceUuid: request.workspaceUuid, nonce: request.nonce }, record.key) });
  }
}

export const MOBILE_TEAM = team('mobile', 'Mobile');
export const MO = person('712020:mob-lead', 'Mo Lead');
export const MIA = person('712020:mob-dev', 'Mia Dev');
export const APP_LEAD = person('712020:app-lead', 'Ana Lead');
export const APP_TEAM = team('apps', 'Apps');
/** The author of the pull request in the `analyze-request` fixture. */
export const AUTHOR = person('712020:5fb4febc-facf-4d60-8076-a1c699000001', 'Ari Author');

/**
 * The demo site: auth-service lives in PLAT and is consumed by MPLAT and MOB.
 * MPLAT has a linked team; MOB has only a project lead, who belongs to a team.
 */
export function demoSite(): { spaces: MemorySpaces; graph: MemoryGraph } {
  const spaces = new MemorySpaces().add('PLAT', 'Platform Development').add('MPLAT', 'Mobile Platform', MO).add('MOB', 'Mobile Application', APP_LEAD);
  const graph = new MemoryGraph(AUTHOR.accountId);
  graph.spaceTeams.set(space('MPLAT'), [MOBILE_TEAM]);
  graph.members.set(MOBILE_TEAM.teamAri, [MO, MIA]);
  graph.userTeams.set(APP_LEAD.accountId, [APP_TEAM, team('other')]);
  graph.members.set(APP_TEAM.teamAri, [APP_LEAD, person('712020:app-dev', 'Avi Dev')]);
  return { spaces, graph };
}

export type PairingState = 'ACTIVE' | 'PENDING' | 'UNPAIRED';

export interface BrainHarness {
  deps: BrainDeps;
  readonly store: MemoryBrainStore;
  readonly queue: MemoryQueue;
  readonly spaces: MemorySpaces;
  readonly graph: MemoryGraph;
  readonly model: FakeModel;
  readonly gate: FakeGate;
  readonly tickets: FakeTickets;
  readonly consentTasks: FakeConsentTasks;
  readonly comments: FakeComments;
  readonly clock: { now: Date };
  /** Re-derives the pairing-dependent deps from the store, as a fresh invocation would. */
  reload(): Promise<void>;
}

type Parts = Pick<BrainDeps, 'queue' | 'spaces' | 'graph' | 'graphAs' | 'model' | 'gate' | 'tickets' | 'consentTasks' | 'comments'>;

function depsFor(store: MemoryBrainStore, parts: Parts, record: PairingRecord | null, clock: { now: Date }): BrainDeps {
  return {
    ...parts,
    now: () => clock.now,
    pairing: phaseOf(record),
    verifyKeys: record === null ? [] : [record.key],
    signingKey: record?.key ?? null,
    workspaceUuid: record?.workspaceUuid ?? null,
    store,
  };
}

export function brainHarness(options: { readonly pairing?: PairingState } = {}): BrainHarness {
  const store = new MemoryBrainStore();
  const queue = new MemoryQueue();
  const { spaces, graph } = demoSite();
  const model = new FakeModel();
  const tickets = new FakeTickets();
  const consentTasks = new FakeConsentTasks();
  const comments = new FakeComments();
  const gate = new FakeGate(store);
  const clock = { now: new Date('2026-11-26T10:00:00.000Z') };
  const state = options.pairing ?? 'ACTIVE';
  const record: PairingRecord | null =
    state === 'UNPAIRED' ? null : { status: state, key: TEST_KEY, workspaceUuid: TEST_WS, gateUrl: TEST_GATE_URL, pairedAt: state === 'ACTIVE' ? PAIRED_AT : null };
  store.pairingRecord = record;
  store.clock = clock;
  const parts: Parts = { queue, spaces, graph, graphAs: (actor) => graph.as(actor), model, gate, tickets, consentTasks, comments };
  const harness: BrainHarness = {
    deps: depsFor(store, parts, record, clock),
    store,
    queue,
    spaces,
    graph,
    model,
    gate,
    tickets,
    consentTasks,
    comments,
    clock,
    async reload() {
      harness.deps = depsFor(store, parts, await store.getPairing(), clock);
    },
  };
  return harness;
}
