/**
 * Ripple wire contract v1 — the only types allowed to cross the Gate <-> Brain trust boundary.
 *
 * Gate  = Bitbucket workspace app (workspace scopes only).
 * Brain = Atlassian site app (Jira / Compass / Teamwork Graph scopes only).
 *
 * Everything here is JSON-serialisable. Nothing here may reference a Forge SDK type.
 */

export const CONTRACT_VERSION = 'v1' as const;
export type ContractVersion = typeof CONTRACT_VERSION;

// ---------------------------------------------------------------------------
// Branded identifiers
// ---------------------------------------------------------------------------

declare const brand: unique symbol;
export type Brand<T, B extends string> = T & { readonly [brand]: B };

/** Bitbucket workspace UUID, lowercase, WITHOUT the surrounding `{}`. */
export type WorkspaceUuid = Brand<string, 'WorkspaceUuid'>;
/** Bitbucket repository UUID, lowercase, WITHOUT the surrounding `{}`. */
export type RepoUuid = Brand<string, 'RepoUuid'>;
/** Full 40-character lowercase hex git SHA. Never abbreviated, in memory or in storage keys. */
export type CommitSha = Brand<string, 'CommitSha'>;
/** Atlassian account id (the part after `ari:cloud:identity::user/`). */
export type AccountId = Brand<string, 'AccountId'>;
/** Jira space (project) key, e.g. `PLAT`. The unit of ownership and blast radius. */
export type SpaceKey = Brand<string, 'SpaceKey'>;
/** `ari:cloud:identity::team/{teamId}` */
export type TeamAri = Brand<string, 'TeamAri'>;
/** ISO-8601 UTC instant, e.g. `2026-11-26T10:43:00.000Z`. */
export type IsoTimestamp = Brand<string, 'IsoTimestamp'>;
/** Calendar date `YYYY-MM-DD` (Jira `duedate` format). */
export type IsoDate = Brand<string, 'IsoDate'>;
/** Jira issue key, e.g. `RISK-42`. */
export type JiraIssueKey = Brand<string, 'JiraIssueKey'>;

// ---------------------------------------------------------------------------
// Keys
// ---------------------------------------------------------------------------

/** Identifies a pull request. UUID-based because the merge-check payload carries no slugs. */
export interface PrRef {
  readonly workspaceUuid: WorkspaceUuid;
  readonly repoUuid: RepoUuid;
  readonly prId: number;
}

/** Identifies one analysis. Every stored gate fact is bound to exactly one of these. */
export interface AnalysisKey extends PrRef {
  readonly headSha: CommitSha;
}

// ---------------------------------------------------------------------------
// Stage 1 output — deterministic diff classification (produced by Gate)
// ---------------------------------------------------------------------------

export type SurfaceKind =
  | 'SCHEMA_MIGRATION'
  | 'API_CONTRACT'
  | 'AUTH_TOKEN'
  | 'CONFIG_CONTRACT'
  | 'SHARED_LIBRARY'
  /** A path ripple.yml itself names as affecting a downstream space. */
  | 'DECLARED_PATH';

export type DetectionMethod = 'PATH_PATTERN' | 'CONTENT_PATTERN' | 'SPEC_AWARE';

export type Severity = 'LOW' | 'MEDIUM' | 'HIGH' | 'CRITICAL';

/** Maximum characters of diff text allowed in a single finding's `excerpt`. */
export const MAX_EXCERPT_CHARS = 600;
/** Maximum findings sent to Brain per analysis; extras set `DiffSummary.truncated`. */
export const MAX_FINDINGS = 50;

export interface SurfaceFinding {
  /** Stable detector rule id, e.g. `openapi.operation-removed`. */
  readonly ruleId: string;
  readonly kind: SurfaceKind;
  readonly method: DetectionMethod;
  readonly severity: Severity;
  readonly filePath: string;
  /** Deterministic, human-readable statement of what changed. Never LLM-written. */
  readonly statement: string;
  /** Bounded diff excerpt (<= MAX_EXCERPT_CHARS). The raw diff never leaves Gate. */
  readonly excerpt: string;
  /** `true`/`false` only when a spec-aware rule proved it; `null` = undetermined. */
  readonly breaking: boolean | null;
}

export interface DiffSummary {
  readonly filesChanged: number;
  readonly linesAdded: number;
  readonly linesRemoved: number;
  readonly findings: readonly SurfaceFinding[];
  /** True when findings or excerpts were cut to respect the bounds above. */
  readonly truncated: boolean;
}

// ---------------------------------------------------------------------------
// Service declaration — ripple.yml at the repo root (read and validated by Gate)
// ---------------------------------------------------------------------------

export const RIPPLE_CONFIG_PATHS = ['ripple.yml', 'ripple.yaml'] as const;
export const MAX_DOWNSTREAM_SPACES = 25;

/**
 * service:
 *   id: auth-service
 *   jiraSpaceKey: PLAT
 * downstream:
 *   - MPLAT
 *   - { space: MOB, approvals: 2, paths: ['api/**'] }
 */
export const MAX_APPROVALS = 5;

export interface ServiceDeclaration {
  /** Human identifier of the service, from `service.id`. */
  readonly id: string;
  /** Jira space that owns the service, from `service.jiraSpaceKey`. */
  readonly spaceKey: SpaceKey;
  /** The downstream spaces THIS change affects; each must sign off. */
  readonly downstream: readonly SpaceKey[];
  /** How many different people must sign for a space. Absent = 1. */
  readonly approvals?: Readonly<Record<string, number>> | undefined;
  /** Files that made each space affected, for display. Bounded: may list fewer than all. */
  readonly touched?: Readonly<Record<string, readonly string[]>> | undefined;
  readonly configPath: string;
  /**
   * Which commit the declaration was read from. The destination branch is preferred so a
   * pull request cannot weaken its own gate; PR_HEAD is used only when the destination has none.
   */
  readonly configSource: 'DESTINATION_BRANCH' | 'PR_HEAD';
}

export interface RepoDescriptor {
  /** `{workspace-slug}/{repo-slug}` as returned by Bitbucket REST `full_name`. */
  readonly fullName: string;
  readonly url: string;
}

// ---------------------------------------------------------------------------
// Stage 2/3 output — the verdict (produced by Brain, cached by Gate)
// ---------------------------------------------------------------------------

export interface TeamRef {
  readonly teamAri: TeamAri;
  readonly displayName: string;
}

export interface RosterMember {
  readonly accountId: AccountId;
  readonly displayName: string;
}

export type RosterDegradedReason =
  /** Query succeeded but returned nothing — ambiguous with a missing graph scope. */
  | 'EMPTY_RESULT'
  /** Teamwork Graph call errored or could not be made. */
  | 'GRAPH_ERROR';

/**
 * Who may sign for a space. Resolved once, at analysis time, so Gate can authorise a
 * signoff click locally. DEGRADED means ownership could not be verified: nobody may sign,
 * and the merge stays blocked unless a risk officer overrides it.
 */
export type SignoffRoster =
  | { readonly status: 'VERIFIED'; readonly members: readonly [RosterMember, ...RosterMember[]] }
  | { readonly status: 'DEGRADED'; readonly reason: RosterDegradedReason };

/**
 * How ownership of a space was established, strongest first:
 *   SPACE_TEAM  teams linked to the space in the Teamwork Graph
 *   LEAD_TEAM   no linked team; the Jira project lead's team (inferred, weaker)
 *   LEAD_ONLY   no team could be resolved; the project lead alone
 *   UNRESOLVED  the space has no lead and no team
 */
export type OwnershipSource = 'SPACE_TEAM' | 'LEAD_TEAM' | 'LEAD_ONLY' | 'UNRESOLVED';

export interface SpaceOwnership {
  readonly source: OwnershipSource;
  readonly teams: readonly TeamRef[];
  readonly lead: RosterMember | null;
}

export interface ImpactedSpace {
  readonly spaceKey: SpaceKey;
  readonly name: string;
  readonly ownership: SpaceOwnership;
}

/** One per impacted downstream space. */
export interface SignoffRequirement {
  readonly spaceKey: SpaceKey;
  readonly spaceName: string;
  readonly ownership: SpaceOwnership;
  readonly roster: SignoffRoster;
  /** How many different people must sign. Absent = 1. */
  readonly approvals?: number | undefined;
}

export type Likelihood = 'LOW' | 'MEDIUM' | 'HIGH';

/**
 * LLM-written explanation, already validated entity-by-entity against retrieved facts.
 * Display-only: no gate decision may read this type.
 */
export type ImpactNarrative =
  | {
      readonly status: 'GROUNDED';
      readonly summary: string;
      readonly breakingLikelihood: Likelihood;
      readonly spaceImpacts: readonly { readonly spaceKey: SpaceKey; readonly explanation: string }[];
      /** Count of LLM claims discarded because they referenced unretrieved entities. */
      readonly droppedClaims: number;
    }
  | {
      readonly status: 'UNAVAILABLE';
      readonly reason: 'LLM_ERROR' | 'LLM_TIMEOUT' | 'VALIDATION_REJECTED' | 'MODERATION_BLOCKED';
    };

export type AnalysisErrorCode =
  | 'JIRA_UNAVAILABLE'
  | 'JIRA_FORBIDDEN'
  /** ripple.yml names a Jira space that does not exist (or the app cannot see). */
  | 'UNKNOWN_SPACE'
  | 'INTERNAL';

interface VerdictBase {
  readonly v: ContractVersion;
  readonly key: AnalysisKey;
  readonly analyzedAt: IsoTimestamp;
}

export interface CompleteVerdict extends VerdictBase {
  readonly status: 'COMPLETE';
  readonly service: ServiceDeclaration;
  readonly impacted: readonly ImpactedSpace[];
  /** Deterministically derived from `impacted`. Empty = advisory pass. */
  readonly signoffRequirements: readonly SignoffRequirement[];
  readonly narrative: ImpactNarrative;
  /** Set by Brain when it sends the verdict; Gate refuses a COMPLETE verdict without a valid one. */
  readonly attestation?: Attestation | undefined;
}

export interface FailedVerdict extends VerdictBase {
  readonly status: 'FAILED';
  readonly error: {
    readonly code: AnalysisErrorCode;
    readonly message: string;
    readonly retryable: boolean;
  };
}

export type Verdict = CompleteVerdict | FailedVerdict;

// ---------------------------------------------------------------------------
// Routes
// ---------------------------------------------------------------------------

/** All routes are POST so the signed canonical string never involves a query string. */
export const BRAIN_ROUTES = {
  analyze: '/v1/analyze',
  verdict: '/v1/verdict',
  signoff: '/v1/signoff',
  acceptRisk: '/v1/accept-risk',
  /** RIPPLE-V3/V8: is each counted signer still on their space's live roster? Asked at merge time. */
  rosterCheck: '/v1/roster-check',
  /** The only unsigned route: redeems a one-time pairing code. */
  pair: '/v1/pair',
  pairConfirm: '/v1/pair/confirm',
} as const;

export const GATE_ROUTES = {
  verdict: '/v1/verdict',
  decision: '/v1/decision',
  status: '/v1/status',
  ping: '/v1/ping',
  owner: '/v1/owner',
  inspect: '/v1/inspect',
  simulate: '/v1/simulate',
  unpair: '/v1/unpair',
} as const;

export type BrainRoute = (typeof BRAIN_ROUTES)[keyof typeof BRAIN_ROUTES];
export type GateRoute = (typeof GATE_ROUTES)[keyof typeof GATE_ROUTES];

// ---------------------------------------------------------------------------
// Gate -> Brain: POST /v1/analyze   (idempotent on `key`)
// ---------------------------------------------------------------------------

export interface CoAuthors {
  readonly accountIds: readonly AccountId[];
  /** Co-authored-by trailers and unlinked commit authors carry no account id, only a name. */
  readonly names: readonly string[];
}

export interface PullRequestDescriptor {
  readonly title: string;
  readonly url: string;
  readonly authorAccountId: AccountId | null;
  /** For display only. */
  readonly authorDisplayName?: string | undefined;
  /** Everyone else who wrote commits in the pull request. None of them may sign either. */
  readonly coAuthors?: CoAuthors | undefined;
  readonly sourceBranch: string;
  readonly destinationBranch: string;
}

export interface AnalyzeRequest {
  readonly v: ContractVersion;
  readonly key: AnalysisKey;
  readonly repo: RepoDescriptor;
  readonly pullRequest: PullRequestDescriptor;
  readonly diff: DiffSummary;
  /** The validated ripple.yml declaration for this repository. */
  readonly service: ServiceDeclaration;
}

export type AnalyzeResponse =
  | { readonly v: ContractVersion; readonly key: AnalysisKey; readonly state: 'ACCEPTED' }
  | { readonly v: ContractVersion; readonly key: AnalysisKey; readonly state: 'IN_PROGRESS' }
  | {
      readonly v: ContractVersion;
      readonly key: AnalysisKey;
      readonly state: 'COMPLETE';
      readonly verdict: Verdict;
    };

// ---------------------------------------------------------------------------
// Gate -> Brain: POST /v1/verdict   (pull fallback if a push was lost; Brain's own URL)
// ---------------------------------------------------------------------------

export interface VerdictQueryRequest {
  readonly v: ContractVersion;
  readonly key: AnalysisKey;
}

export type VerdictQueryResponse =
  | { readonly v: ContractVersion; readonly key: AnalysisKey; readonly state: 'UNKNOWN' }
  | { readonly v: ContractVersion; readonly key: AnalysisKey; readonly state: 'IN_PROGRESS' }
  | {
      readonly v: ContractVersion;
      readonly key: AnalysisKey;
      readonly state: 'COMPLETE';
      readonly verdict: Verdict;
    };

// ---------------------------------------------------------------------------
// Decisions — sign-off and accepted risk. Brain verifies, Gate applies.
// ---------------------------------------------------------------------------

export const MIN_JUSTIFICATION_CHARS = 20;
export const MAX_JUSTIFICATION_CHARS = 2000;

export interface RiskTicket {
  readonly issueKey: JiraIssueKey;
  readonly issueUrl: string;
}

export type SignoffAuthorization =
  /** The signer is on the VERIFIED roster Brain resolved for this space and commit. */
  'ROSTER_MEMBER';

export type DecisionRejection =
  /** Anti-rubber-stamping: the pull request author may never sign off on their own change. */
  | 'AUTHOR_CANNOT_SIGN'
  /** The author is not known, so author exclusion cannot be enforced. Fails closed. */
  | 'AUTHOR_UNKNOWN'
  | 'NOT_ON_ROSTER'
  /** On the roster when the commit was analysed, but no longer on the space's live roster at sign-off. */
  | 'SIGNER_REVOKED'
  /** An agent petitioned for this commit on this person's behalf; they cannot also be the consent. */
  | 'PETITIONER_CANNOT_SIGN'
  | 'SPACE_NOT_REQUIRED'
  /** Ownership of the space could not be verified, so nobody can sign for it. */
  | 'UNVERIFIABLE_DOWNSTREAM_OWNER'
  /** Only an author or the lead of the changed service's space may request an override. */
  | 'NOT_AUTHORIZED'
  | 'ANALYSIS_NOT_COMPLETE'
  | 'STALE_HEAD'
  | 'WRONG_STATE';

/** HMAC over the facts in attest.ts, under the pairing key `keyId`. */
export interface Attestation {
  readonly keyId: string;
  readonly mac: string;
}

/** A verified decision, pushed from Brain to Gate. */
export type Decision =
  | {
      readonly type: 'SIGNOFF';
      readonly key: AnalysisKey;
      readonly spaceKey: SpaceKey;
      readonly signer: RosterMember;
      readonly authorization: SignoffAuthorization;
      readonly decidedAt: IsoTimestamp;
      readonly attestation: Attestation;
    }
  | {
      readonly type: 'RISK_ACCEPTED';
      readonly key: AnalysisKey;
      readonly acceptedBy: RosterMember;
      readonly acceptedAs: 'RISK_OFFICER';
      readonly justification: string;
      readonly dueDate: IsoDate;
      readonly ticket: RiskTicket;
      readonly decidedAt: IsoTimestamp;
      readonly attestation: Attestation;
    };

// ---------------------------------------------------------------------------
// Gate -> Brain: POST /v1/roster-check   (RIPPLE-V3 / V8, read-only)
// ---------------------------------------------------------------------------

/** Most sign-offs one commit can carry: every downstream space at its highest approval count. */
export const MAX_ROSTER_CHECK_SIGNERS = MAX_DOWNSTREAM_SPACES * MAX_APPROVALS;
export const MIN_ROSTER_CHECK_NONCE_CHARS = 16;
export const MAX_ROSTER_CHECK_NONCE_CHARS = 64;

export interface RosterCheckSigner {
  readonly spaceKey: SpaceKey;
  readonly accountId: AccountId;
}

/**
 * MEMBER: on the space's live roster now. REVOKED: the live roster is verified and does not list
 * them. UNVERIFIABLE: the live roster could not be resolved to VERIFIED, so membership is unknown.
 */
export type LiveRosterStatus = 'MEMBER' | 'REVOKED' | 'UNVERIFIABLE';

export interface RosterCheckResult extends RosterCheckSigner {
  readonly status: LiveRosterStatus;
}

export interface RosterCheckRequest {
  readonly v: ContractVersion;
  readonly key: AnalysisKey;
  /** Fresh per merge check, and covered by the response's MAC, so no earlier answer can be replayed. */
  readonly nonce: string;
  readonly signers: readonly RosterCheckSigner[];
}

export interface RosterCheckResponse {
  readonly v: ContractVersion;
  readonly key: AnalysisKey;
  readonly nonce: string;
  readonly checkedAt: IsoTimestamp;
  readonly results: readonly RosterCheckResult[];
  /** HMAC over { type: 'ROSTER_CHECK', key, nonce, checkedAt, results } (attest.ts). */
  readonly attestation: Attestation;
}

/** Gate -> Brain: POST /v1/signoff */
export interface SignoffRequest {
  readonly v: ContractVersion;
  readonly key: AnalysisKey;
  readonly spaceKey: SpaceKey;
  /** The acting user, as established by Gate from the Forge invocation context. */
  readonly actor: RosterMember;
}

export type GateDecisionState = 'SIGNOFF_REQUIRED' | 'CLEARED' | 'RISK_ACCEPTED';

export type SignoffResponse =
  | { readonly v: ContractVersion; readonly key: AnalysisKey; readonly outcome: 'RECORDED'; readonly gateState: GateDecisionState }
  | { readonly v: ContractVersion; readonly key: AnalysisKey; readonly outcome: 'REJECTED'; readonly reason: DecisionRejection };

/** Gate -> Brain: POST /v1/accept-risk   (idempotent on `key`: one Jira ticket per commit) */
export interface AcceptRiskRequest {
  readonly v: ContractVersion;
  readonly key: AnalysisKey;
  readonly actor: RosterMember;
  readonly justification: string;
  readonly dueDate: IsoDate;
  /** Spaces still unsigned when the request was made. Absent from a Gate older than this field. */
  readonly outstandingSpaces?: readonly SpaceKey[] | undefined;
}

export type AcceptRiskResponse =
  | {
      readonly v: ContractVersion;
      readonly key: AnalysisKey;
      readonly outcome: 'RECORDED';
      readonly ticket: RiskTicket;
      /** false = an earlier request for this commit already created the ticket. */
      readonly created: boolean;
      /** Filing the request changes nothing at Gate: a risk officer still has to approve it. */
      readonly gateState: 'SIGNOFF_REQUIRED';
    }
  | { readonly v: ContractVersion; readonly key: AnalysisKey; readonly outcome: 'REJECTED'; readonly reason: DecisionRejection };

/** Brain -> Gate: POST /v1/decision   (idempotent) */
export interface DecisionPushRequest {
  readonly v: ContractVersion;
  readonly decision: Decision;
}

export type DecisionPushResponse =
  | { readonly v: ContractVersion; readonly key: AnalysisKey; readonly outcome: 'APPLIED'; readonly state: GateDecisionState }
  | { readonly v: ContractVersion; readonly key: AnalysisKey; readonly outcome: 'STALE_SHA' }
  | { readonly v: ContractVersion; readonly key: AnalysisKey; readonly outcome: 'WRONG_STATE' };

// ---------------------------------------------------------------------------
// Brain -> Gate: POST /v1/verdict   (upsert; idempotent on `verdict.key`)
// ---------------------------------------------------------------------------

export interface VerdictPushRequest {
  readonly v: ContractVersion;
  readonly verdict: Verdict;
}

export type VerdictPushResponse =
  | { readonly v: ContractVersion; readonly key: AnalysisKey; readonly outcome: 'STORED' }
  /** Head moved on since the analysis started; Gate kept nothing. Not an error. */
  | { readonly v: ContractVersion; readonly key: AnalysisKey; readonly outcome: 'STALE_SHA' };

// ---------------------------------------------------------------------------
// Pairing and status
// ---------------------------------------------------------------------------

/** Gate -> Brain: POST /v1/pair   (unsigned; authenticated by the one-time code) */
export interface PairRequest {
  readonly v: ContractVersion;
  readonly code: string;
  readonly workspaceUuid: WorkspaceUuid;
  readonly gateUrl: string;
}
export interface PairResponse {
  readonly v: ContractVersion;
  readonly keyId: string;
  readonly secret: string;
}

/** Gate -> Brain: POST /v1/pair/confirm. Also Brain -> Gate: /v1/ping and /v1/unpair. */
export interface PairProofRequest {
  readonly v: ContractVersion;
  readonly workspaceUuid: WorkspaceUuid;
  readonly nonce: string;
}
/** `proof` is a MAC over the request, so the responder shows it holds the same secret. */
export interface PairProofResponse {
  readonly v: ContractVersion;
  readonly proof: string;
}

/** Brain -> Gate: POST /v1/status */
export interface StatusRequest {
  readonly v: ContractVersion;
  readonly key: AnalysisKey;
}
export interface StatusResponse {
  readonly v: ContractVersion;
  readonly key: AnalysisKey;
  /** false = a newer commit has replaced this one. */
  readonly current: boolean;
  /** The head Gate knows. Lets a consent card that shows an old commit move on by itself. */
  readonly head?: CommitSha | undefined;
  readonly state: string;
  readonly signed: readonly { readonly spaceKey: SpaceKey; readonly signer: RosterMember }[];
}

// ---------------------------------------------------------------------------
// Agent tools: what Brain asks Gate on an agent's behalf. Both are read-only for decisions.
// ---------------------------------------------------------------------------

/**
 * Brain -> Gate: POST /v1/owner. Asked first, and alone: until it is known who may know about a
 * repository, nothing else is done with it that could take longer, fail, or otherwise tell it apart.
 */
export interface OwnerRequest {
  readonly v: ContractVersion;
  readonly workspace: string;
  readonly repoSlug: string;
}
export type OwnerResponse =
  | { readonly v: ContractVersion; readonly outcome: 'NOT_FOUND' | 'UNAVAILABLE' }
  | ({ readonly v: ContractVersion; readonly outcome: 'FOUND' } & RepositoryOwner);

/** Brain -> Gate: POST /v1/inspect. The pull request is named by slugs, as an agent knows it. */
export interface InspectRequest {
  readonly v: ContractVersion;
  readonly workspace: string;
  readonly repoSlug: string;
  readonly prId: number;
}
/** What decides who may know about a repository. Read from the main branch, which a pull request cannot choose. */
export interface RepositoryOwner {
  readonly fullName: string;
  /** Jira space of the service the repository is; null when none is declared, or that could not be read. */
  readonly serviceSpace: SpaceKey | null;
}
export type InspectResponse =
  | { readonly v: ContractVersion; readonly outcome: 'NOT_FOUND' }
  | ({ readonly v: ContractVersion; readonly outcome: 'NOT_OPEN' } & RepositoryOwner)
  | { readonly v: ContractVersion; readonly outcome: 'UNAVAILABLE'; readonly message: string }
  | (RepositoryOwner & {
      readonly v: ContractVersion;
      readonly outcome: 'FOUND';
      /** The live head, read from Bitbucket for this request. */
      readonly key: AnalysisKey;
      /** The downstream spaces the main branch declares. The verdict may name others, chosen by whoever wrote the change. */
      readonly mainSpaces: readonly SpaceKey[];
      /** A gate state, RETARGETED, or NOT_EVALUATED for a head without a record. */
      readonly state: string;
      /** What the merge check answers for the record as it stands. */
      readonly check: { readonly status: 'PASSED' | 'FAILED' | 'INELIGIBLE'; readonly message: string };
      /** false = a stored decision no longer matches its attestation. */
      readonly intact: boolean;
      readonly verdict: CompleteVerdict | null;
      readonly signed: readonly { readonly spaceKey: SpaceKey; readonly signer: RosterMember }[];
    });

/** Brain -> Gate: POST /v1/simulate. Stores nothing. */
export interface SimulateRequest {
  readonly v: ContractVersion;
  readonly workspace: string;
  readonly repoSlug: string;
  readonly diff: string;
}
export type SimulateResponse =
  | { readonly v: ContractVersion; readonly outcome: 'NOT_FOUND' | 'NOT_A_DIFF' }
  | { readonly v: ContractVersion; readonly outcome: 'UNAVAILABLE'; readonly message: string }
  | (RepositoryOwner & {
      readonly v: ContractVersion;
      readonly outcome: 'SIMULATED';
      /**
       * INVALID blocks until ripple.yml is repaired. ABSENT blocks nothing. PROPOSED: there is none on
       * the main branch, and the diff adds the one that would be used. REMOVED: there is none on the
       * main branch any more, the branch may still carry it, and something in the diff would call for it.
       */
      readonly declaration: 'VALID' | 'INVALID' | 'ABSENT' | 'PROPOSED' | 'REMOVED';
      readonly rules: readonly string[];
      readonly affected: readonly { readonly spaceKey: SpaceKey; readonly approvals: number }[];
    });

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

export type ApiErrorCode =
  | 'UNAUTHENTICATED'
  | 'UNSUPPORTED_VERSION'
  | 'MALFORMED_PAYLOAD'
  | 'INVALID_ATTESTATION_CANONICAL_FORM'
  | 'ATTESTATION_SIGNER_UNAUTHORIZED'
  | 'UNKNOWN_ROUTE'
  | 'METHOD_NOT_ALLOWED'
  | 'ANALYSIS_NOT_FOUND'
  | 'JIRA_FAILED'
  | 'GATE_PUSH_FAILED'
  | 'NOT_PAIRED'
  | 'PAIRING_REFUSED'
  | 'INTERNAL';

export const API_ERROR_STATUS = {
  UNAUTHENTICATED: 401,
  UNSUPPORTED_VERSION: 400,
  MALFORMED_PAYLOAD: 400,
  INVALID_ATTESTATION_CANONICAL_FORM: 400,
  ATTESTATION_SIGNER_UNAUTHORIZED: 403,
  UNKNOWN_ROUTE: 404,
  METHOD_NOT_ALLOWED: 405,
  ANALYSIS_NOT_FOUND: 404,
  JIRA_FAILED: 502,
  GATE_PUSH_FAILED: 502,
  NOT_PAIRED: 503,
  PAIRING_REFUSED: 403,
  INTERNAL: 500,
} as const satisfies Record<ApiErrorCode, number>;

export interface ApiErrorResponse {
  readonly v: ContractVersion;
  readonly error: {
    readonly code: ApiErrorCode;
    readonly message: string;
  };
}

// ---------------------------------------------------------------------------
// Typed route maps — handlers and clients are both derived from these
// ---------------------------------------------------------------------------

export interface BrainApi {
  readonly [BRAIN_ROUTES.analyze]: { readonly request: AnalyzeRequest; readonly response: AnalyzeResponse };
  readonly [BRAIN_ROUTES.verdict]: { readonly request: VerdictQueryRequest; readonly response: VerdictQueryResponse };
  readonly [BRAIN_ROUTES.signoff]: { readonly request: SignoffRequest; readonly response: SignoffResponse };
  readonly [BRAIN_ROUTES.acceptRisk]: { readonly request: AcceptRiskRequest; readonly response: AcceptRiskResponse };
  readonly [BRAIN_ROUTES.rosterCheck]: { readonly request: RosterCheckRequest; readonly response: RosterCheckResponse };
}

export interface GateApi {
  readonly [GATE_ROUTES.decision]: { readonly request: DecisionPushRequest; readonly response: DecisionPushResponse };
  readonly [GATE_ROUTES.verdict]: { readonly request: VerdictPushRequest; readonly response: VerdictPushResponse };
}

/** Shape Forge passes to a web trigger function (subset Ripple relies on). */
export interface WebTriggerRequestShape {
  readonly method: string;
  readonly userPath: string;
  /** Forge delivers arrays; plain strings are accepted so test clients need no adapter. */
  readonly headers?: Readonly<Record<string, readonly string[] | string | undefined>>;
  readonly body?: string;
}

/** Shape a dynamic web trigger function must return. */
export interface WebTriggerResponseShape {
  readonly statusCode: number;
  readonly headers: Readonly<Record<string, readonly string[]>>;
  readonly body: string;
}
