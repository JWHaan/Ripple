/**
 * Everything Brain's logic needs from the outside world. `forge/` supplies the real
 * implementations and `testing/` the fakes.
 */
import type {
  AccountId,
  AnalysisKey,
  CallError,
  Decision,
  DecisionPushResponse,
  InspectRequest,
  IsoTimestamp,
  InspectResponse,
  JiraIssueKey,
  OwnerRequest,
  OwnerResponse,
  SimulateRequest,
  SimulateResponse,
  PairProofRequest,
  PairProofResponse,
  RiskTicket,
  Result,
  RosterMember,
  SigningKey,
  SpaceKey,
  StatusRequest,
  StatusResponse,
  TeamAri,
  TeamRef,
  Verdict,
  VerdictPushResponse,
  WorkspaceUuid,
  CommitSha,
  PrRef,
} from '@ripple/contracts';
import type { AdminSettings } from './ui-contract.ts';
import type {
  AnalysisRecord,
  BrainAuditEvent,
  ConsentRecord,
  PetitionRecord,
  RosterEstimate,
  AgentTokenRecord,
  AdfDocument,
  ConsentTaskRecord,
  FinishedAnalysis,
  JiraCreateIssueRequest,
  PairingOffer,
  PairingPhase,
  PairingRecord,
  RiskExceptionRecord,
} from './types.ts';

export interface BrainStore {
  getAnalysis(key: AnalysisKey): Promise<AnalysisRecord | null>;
  putAnalysis(record: AnalysisRecord): Promise<void>;
  /**
   * Stores the analysis of a commit for good. Written once: from then on `getAnalysis` answers it,
   * whatever `putAnalysis` is given later. Returns the one that is stored, which may be another call's.
   */
  finishAnalysis(record: FinishedAnalysis): Promise<FinishedAnalysis>;
  /** One accepted-risk request per commit. */
  getException(key: AnalysisKey): Promise<RiskExceptionRecord | null>;
  putException(record: RiskExceptionRecord): Promise<void>;
  /** The same request, found from the Jira issue that carries it. */
  getRisk(issueKey: JiraIssueKey): Promise<RiskExceptionRecord | null>;
  putRisk(issueKey: JiraIssueKey, record: RiskExceptionRecord): Promise<void>;
  getConsentTask(prKey: string, spaceKey: SpaceKey): Promise<ConsentTaskRecord | null>;
  /** Written once, so a pull request has one card in a space. Returns the one that is stored. */
  claimConsentTask(record: ConsentTaskRecord): Promise<ConsentTaskRecord>;
  getConsent(issueKey: JiraIssueKey): Promise<ConsentRecord | null>;
  putConsent(record: ConsentRecord): Promise<void>;
  getSettings(): Promise<AdminSettings>;
  putSettings(settings: AdminSettings): Promise<void>;
  getPairing(): Promise<PairingRecord | null>;
  putPairing(record: PairingRecord): Promise<void>;
  deletePairing(): Promise<void>;
  getOffer(): Promise<PairingOffer | null>;
  putOffer(offer: PairingOffer): Promise<void>;
  deleteOffer(): Promise<void>;
  /** Writes a marker only if nothing is stored under `name`. `false` = it was already claimed. */
  claimOnce(name: string): Promise<boolean>;
  /** When `name` was claimed; null if it never was. Strongly consistent. */
  claimedAt(name: string): Promise<IsoTimestamp | null>;
  /** Written once per time and id; without an id, always. */
  appendAudit(event: BrainAuditEvent, id?: string): Promise<void>;
  /** Every attempt to petition this space for this commit, oldest first. */
  getPetitions(key: AnalysisKey, spaceKey: SpaceKey): Promise<readonly PetitionRecord[]>;
  /** Creates the record of an attempt. `false` = another call has created it. */
  openPetition(record: PetitionRecord): Promise<boolean>;
  /** For the call that opened the attempt, and no other. */
  putPetition(record: PetitionRecord): Promise<void>;
  /** Permanent and idempotent. `false` = the pull request has petitioned this space for as many commits as it may. */
  rememberPetitioned(key: AnalysisKey, spaceKey: SpaceKey): Promise<boolean>;
  /** The commits of this pull request that this space was petitioned for, oldest first. */
  petitionedCommits(pr: PrRef, spaceKey: SpaceKey): Promise<readonly CommitSha[]>;
  /** Everyone an agent has petitioned for on this commit, in any pull request. None of them may consent to it. */
  sponsorsOf(key: AnalysisKey): Promise<readonly AccountId[]>;
  /** Permanent, at exactly this place in the list, counted from 1. `false` = somebody else took it meanwhile. */
  addSponsor(key: AnalysisKey, accountId: AccountId, slot: number): Promise<boolean>;
  getRosterEstimate(spaceKey: SpaceKey): Promise<RosterEstimate | null>;
  putRosterEstimate(estimate: RosterEstimate): Promise<void>;
}

/** Agent credentials. Separate from BrainStore so the protocol layer can reach nothing else. */
export interface AgentTokenStore {
  getToken(id: string): Promise<AgentTokenRecord | null>;
  putToken(record: AgentTokenRecord): Promise<void>;
  /** Ids of every token ever issued and still listed, newest first. */
  listTokenIds(): Promise<readonly string[]>;
  putTokenIds(ids: readonly string[]): Promise<void>;
  /** Writes a marker only if nothing is stored under `name`; `false` = already claimed. May expire after a day. */
  claimOnce(name: string): Promise<boolean>;
}

/** Comments on consent cards. Jira tells nobody for certain: a mention is a request to notify. */
export interface IssueComments {
  post(issueKey: JiraIssueKey, body: AdfDocument): Promise<Result<{ readonly commentId: string }, TicketError>>;
  /**
   * The comment of one attempt to petition whose outcome was lost, if Jira took it after all; null if
   * there is none. Only a comment by an app, whose own structure (not the agent's text) names the
   * attempt, and which is not marked void.
   */
  find(issueKey: JiraIssueKey, petitionId: string, attempt: number): Promise<Result<string | null, TicketError>>;
  /** Replaces a comment this app posted, without notifying anyone. */
  replace(issueKey: JiraIssueKey, commentId: string, body: AdfDocument): Promise<Result<void, TicketError>>;
}

export interface JobQueue {
  enqueue(key: AnalysisKey): Promise<Result<void, string>>;
}

// --- Jira: which spaces exist, and who leads them ---------------------------

export interface DirectoryError {
  readonly kind: 'FORBIDDEN' | 'UNAVAILABLE' | 'MALFORMED';
  readonly message: string;
}

export interface JiraSpace {
  readonly key: SpaceKey;
  /** Numeric Jira project id, needed to build the space ARI. */
  readonly id: string;
  readonly name: string;
  readonly lead: RosterMember | null;
}

export interface SpaceDirectory {
  /** `null` when the space does not exist or the app cannot see it. */
  getSpace(key: SpaceKey): Promise<Result<JiraSpace | null, DirectoryError>>;
}

// --- Teamwork Graph: who owns a space, and who is on a team ------------------

export interface GraphError {
  readonly kind:
    /** Teamwork Graph is user-only and the pull request has no known author to act as. */
    | 'NO_ACTOR'
    | 'NO_CLOUD_ID'
    | 'FAILED';
  readonly message: string;
}

/**
 * An empty list is never proof of absence: a scope the admin did not grant returns empty
 * results rather than an error. Callers must treat empty as "unknown" and fall back.
 */
export interface TeamGraph {
  teamsForSpace(space: JiraSpace): Promise<Result<readonly TeamRef[], GraphError>>;
  teamsForUser(accountId: AccountId): Promise<Result<readonly TeamRef[], GraphError>>;
  membersOf(teamAri: TeamAri): Promise<Result<readonly RosterMember[], GraphError>>;
}

// --- everything else --------------------------------------------------------

export type NarrativeModelError = 'LLM_ERROR' | 'LLM_TIMEOUT' | 'MODERATION_BLOCKED';

export interface NarrativeModel {
  /** Returns the model's raw text. It is untrusted until validated. */
  complete(system: string, user: string): Promise<Result<string, NarrativeModelError>>;
}

export interface TicketError {
  /** INVALID: Jira refused the fields (HTTP 400), so nothing was created. GONE: what was named is not there (404). */
  readonly kind: 'NOT_CONFIGURED' | 'FORBIDDEN' | 'INVALID' | 'GONE' | 'FAILED';
  readonly message: string;
}

/** Creates Jira issues and finds them again by their idempotency label. */
export interface IssueTracker {
  /** An existing issue carrying this label that Ripple itself created: anyone can add a label. */
  findByLabel(label: string): Promise<Result<RiskTicket | null, TicketError>>;
  create(issue: JiraCreateIssueRequest): Promise<Result<RiskTicket, TicketError>>;
}

/** Jira tracker for accepted-risk requests, with the project taken from the admin settings. */
export interface RiskTickets extends IssueTracker {
  /** Project and issue type the request goes to; an error when Brain is not configured for it. */
  /** Display name of `accountId` as Jira's history of this issue records them; null if absent. */
  actorName(issueKey: JiraIssueKey, accountId: AccountId): Promise<Result<string | null, TicketError>>;
  target(): Promise<Result<{ readonly projectKey: string; readonly issueType: string }, TicketError>>;
}

/** Consent tasks are one per (pull request, space), each in that space's own project. */
export type ConsentTasks = IssueTracker;

export interface GateClient {
  pushVerdict(verdict: Verdict): Promise<Result<VerdictPushResponse, CallError>>;
  pushDecision(decision: Decision): Promise<Result<DecisionPushResponse, CallError>>;
  status(request: StatusRequest): Promise<Result<StatusResponse, CallError>>;
  /** Pairing proof: Gate answers with a MAC over the nonce under the pairing key. */
  inspect(request: InspectRequest): Promise<Result<InspectResponse, CallError>>;
  owner(request: OwnerRequest): Promise<Result<OwnerResponse, CallError>>;
  simulate(request: SimulateRequest): Promise<Result<SimulateResponse, CallError>>;
  ping(request: PairProofRequest): Promise<Result<PairProofResponse, CallError>>;
  unpair(request: PairProofRequest): Promise<Result<PairProofResponse, CallError>>;
}

export interface BrainDeps {
  readonly store: BrainStore;
  readonly queue: JobQueue;
  readonly spaces: SpaceDirectory;
  readonly graph: TeamGraph;
  readonly graphAs: (actor: AccountId | null) => TeamGraph;
  readonly model: NarrativeModel;
  readonly gate: GateClient;
  readonly tickets: RiskTickets;
  readonly consentTasks: ConsentTasks;
  readonly comments: IssueComments;
  /** Where this installation is in pairing. Only ACTIVE serves the decision routes. */
  readonly pairing: PairingPhase;
  /** Accepted keys for inbound requests: empty unless paired (PENDING: only the pending key). */
  readonly verifyKeys: readonly SigningKey[];
  /** The key decisions and attestations are made under. Null until paired. */
  readonly signingKey: SigningKey | null;
  /** The paired Bitbucket workspace. Every key the request names must belong to it. */
  readonly workspaceUuid: WorkspaceUuid | null;
  readonly now: () => Date;
}
