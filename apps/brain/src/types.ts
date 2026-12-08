/**
 * Ripple Brain — internal contracts.
 *
 * Covers: the analysis job, the untrusted LLM output and its validation, the Jira issues Brain
 * opens (risk tickets and consent tasks), pairing and settings, the sealed audit log, and the
 * Forge storage layout. Wire types shared with Gate live in @ripple/contracts.
 *
 * Configuration is not read from the environment: every per-installation value (pairing secret,
 * Gate URL, workspace, risk settings) lives in Forge storage, written by the admin page.
 */
import type {
  AccountId,
  AnalysisKey,
  AnalyzeRequest,
  CompleteVerdict,
  ContractVersion,
  DiffSummary,
  ImpactNarrative,
  IsoDate,
  IsoTimestamp,
  JiraIssueKey,
  Likelihood,
  PrRef,
  PullRequestDescriptor,
  RepoDescriptor,
  RiskTicket,
  RosterMember,
  SigningKey,
  SpaceKey,
  Verdict,
  WorkspaceUuid,
} from '@ripple/contracts';
import { analysisKeyString, prKeyString } from '@ripple/contracts';
import type { AdminSettings } from './ui-contract.ts';

/** A QUEUED/RUNNING analysis older than this is assumed dead and may be re-enqueued. */
export const ANALYSIS_STUCK_MS = 10 * 60 * 1000;

/** Queue name; must equal `modules.consumer[].queue` in manifest.yml. */
export const ANALYSIS_QUEUE = 'ripple-analysis';

/** A project lead in many teams must not make all of them owners: only the first is used. */
export const MAX_LEAD_TEAMS = 1;
/** Cap on the owning teams of one space; equals the wire schema's limit. */
export const MAX_SPACE_TEAMS = 10;
/** People agents may petition for on one commit. Bounds a read that every sign-off makes. */
export const MAX_SPONSORS = 50;
/** Cap on the size of one sign-off roster. */
export const MAX_ROSTER_MEMBERS = 100;

// ---------------------------------------------------------------------------
// Analysis job (webtrigger -> queue -> consumer)
// ---------------------------------------------------------------------------

export interface AnalysisJob {
  readonly v: ContractVersion;
  readonly request: AnalyzeRequest;
  readonly enqueuedAt: IsoTimestamp;
}

// ---------------------------------------------------------------------------
// LLM boundary — output is untrusted until validated against the resolved spaces
// ---------------------------------------------------------------------------

/** Raw structured output requested from Forge LLMs. Identifiers are plain strings on purpose. */
export interface LlmImpactOutput {
  readonly summary: string;
  readonly breakingLikelihood: Likelihood;
  readonly spaceImpacts: readonly { readonly spaceKey: string; readonly explanation: string }[];
}

export type DroppedClaim = { readonly kind: 'UNKNOWN_SPACE' | 'UNGROUNDED_REFERENCE'; readonly spaceKey: string };

export interface NarrativeValidation {
  readonly narrative: ImpactNarrative;
  readonly dropped: readonly DroppedClaim[];
}

// ---------------------------------------------------------------------------
// Jira issues Brain opens (risk tickets and consent tasks), REST v3 `POST /rest/api/3/issue`
// ---------------------------------------------------------------------------

export type AdfInline =
  | { readonly type: 'text'; readonly text: string; readonly marks?: readonly AdfMark[] }
  | { readonly type: 'mention'; readonly attrs: { readonly id: string } }
  | { readonly type: 'hardBreak' };

export type AdfMark =
  | { readonly type: 'strong' }
  | { readonly type: 'code' }
  | { readonly type: 'link'; readonly attrs: { readonly href: string } };

export type AdfBlock =
  | { readonly type: 'paragraph'; readonly content: readonly AdfInline[] }
  | { readonly type: 'heading'; readonly attrs: { readonly level: 1 | 2 | 3 }; readonly content: readonly AdfInline[] }
  | { readonly type: 'bulletList'; readonly content: readonly AdfListItem[] }
  | {
      readonly type: 'panel';
      readonly attrs: { readonly panelType: 'info' | 'note' | 'warning' | 'success' | 'error' };
      /** Jira accepts only these inside a panel. */
      readonly content: readonly Extract<AdfBlock, { type: 'paragraph' | 'heading' | 'bulletList' }>[];
    };

export interface AdfListItem {
  readonly type: 'listItem';
  readonly content: readonly Extract<AdfBlock, { type: 'paragraph' }>[];
}

export interface AdfDocument {
  readonly type: 'doc';
  readonly version: 1;
  readonly content: readonly AdfBlock[];
}

export interface JiraCreateIssueRequest {
  readonly fields: {
    readonly project: { readonly key: string };
    readonly issuetype: { readonly name: string };
    readonly summary: string;
    readonly description: AdfDocument;
    readonly duedate?: IsoDate | undefined;
    /** Dropped when Jira will not assign the issue to them. */
    readonly assignee?: { readonly id: string } | undefined;
    /** Always includes the idempotency label. */
    readonly labels: readonly string[];
  };
}

export interface JiraCreateIssueResponse {
  readonly id: string;
  readonly key: string;
  readonly self: string;
}

// ---------------------------------------------------------------------------
// Forge storage layout
// ---------------------------------------------------------------------------

export type AnalysisRecord =
  | {
      readonly state: 'QUEUED' | 'RUNNING';
      readonly v: ContractVersion;
      readonly key: AnalysisKey;
      readonly request: AnalyzeRequest;
      readonly updatedAt: IsoTimestamp;
    }
  | {
      readonly state: 'COMPLETE';
      readonly v: ContractVersion;
      readonly key: AnalysisKey;
      readonly verdict: Verdict;
      /** Kept after completion: author exclusion, the risk ticket and the consent view need it. */
      readonly pullRequest: PullRequestDescriptor;
      /** Absent on records written before the consent view existed. */
      readonly diff?: DiffSummary | undefined;
      readonly repo?: RepoDescriptor | undefined;
      readonly updatedAt: IsoTimestamp;
    };

/** The analysis of a commit that people sign by. A FAILED one is not: Gate may ask for another. */
export type FinishedAnalysis = Extract<AnalysisRecord, { readonly state: 'COMPLETE' }> & { readonly verdict: CompleteVerdict };

/** An accepted-risk REQUEST. Nothing reaches Gate until a risk officer moves the ticket. */
export interface RiskExceptionRecord {
  readonly v: ContractVersion;
  readonly key: AnalysisKey;
  readonly requester: RosterMember;
  readonly justification: string;
  readonly dueDate: IsoDate;
  readonly ticket: RiskTicket;
  readonly createdAt: IsoTimestamp;
}

/** The consent task for one (pull request, downstream space). Reused across commits. */
export interface ConsentTaskRecord {
  readonly v: ContractVersion;
  readonly prKey: string;
  readonly spaceKey: SpaceKey;
  readonly issueKey: JiraIssueKey;
}

/** Which analysis a consent task currently approves. Repointed to the newest head. */
export interface ConsentRecord {
  readonly v: ContractVersion;
  readonly key: AnalysisKey;
  readonly spaceKey: SpaceKey;
  readonly issueKey: JiraIssueKey;
  readonly analyzedAt: IsoTimestamp;
}

/** Attempts to post one petition. Generous, because they are minutes apart and a commit does not last. */
export const MAX_PETITION_ATTEMPTS = 10;
/** Commits of one pull request that one space can be petitioned for. */
export const MAX_PETITIONS_PER_PR = 20;

/**
 * One attempt of an AI agent to have one space consent to one commit. It is addressed by that commit,
 * so a new head has no petition by construction, exactly as it has no sign-offs.
 */
export interface PetitionRecord {
  readonly v: ContractVersion;
  readonly id: string;
  readonly key: AnalysisKey;
  readonly spaceKey: SpaceKey;
  readonly issueKey: JiraIssueKey;
  /**
   * OPENED: nothing has been put on record or in front of anybody yet. REFUSED: and it never will be.
   * POSTING: it may be in front of people any moment. FAILED: Jira refused or did not answer, so it
   * may be all the same. That an attempt is void is not a state, see BRAIN_STORAGE.petitionVoid: only
   * the call that opened an attempt writes its record.
   */
  readonly state: 'OPENED' | 'POSTING' | 'POSTED' | 'FAILED' | 'REFUSED';
  /** Counted from 1. Each attempt has a record, and a comment, of its own: none ever touches another's. */
  readonly attempt: number;
  /** Trusted: from the credential or the Forge context, never from what the agent says it is. */
  readonly agent: string;
  /** Which credential was used, e.g. `token 1f3a…`: labels are not unique. */
  readonly credential: string;
  readonly onBehalfOf: AccountId;
  /** Untrusted agent text, already stripped of control and direction-override characters. */
  readonly justification: string;
  readonly migrationStrategy: string | null;
  readonly evidenceUrl: string | null;
  readonly commentId: string | null;
  readonly updatedAt: IsoTimestamp;
}

/** The last VERIFIED roster of a space. Only ever an estimate; never used to authorise anyone. */
export interface RosterEstimate {
  readonly v: ContractVersion;
  readonly spaceKey: SpaceKey;
  readonly members: readonly RosterMember[];
  readonly resolvedAt: IsoTimestamp;
}

/** A credential for an agent outside Atlassian. Only the hash of its secret is stored. */
export interface AgentTokenRecord {
  readonly v: ContractVersion;
  /** 16 hex characters, public: the part of the token that names this record. */
  readonly id: string;
  readonly secretHash: string;
  readonly label: string;
  /** The admin who issued it. Every call is made on this person's behalf. */
  readonly issuedBy: AccountId;
  /** Lower-case `workspace/repo`. The token is useless for any other repository. */
  readonly repositories: readonly string[];
  readonly workspaceUuid: WorkspaceUuid;
  readonly issuedAt: IsoTimestamp;
  readonly expiresAt: IsoTimestamp;
  readonly revokedAt: IsoTimestamp | null;
}

/** One-time pairing code. Kept as a secret: the code and seed together derive the pairing key. */
export interface PairingOffer {
  readonly id: string;
  readonly code: string;
  readonly seed: string;
  readonly keyId: string;
  readonly expiresAt: IsoTimestamp;
}

/**
 * The pairing with one Bitbucket workspace. PENDING until Gate proves itself at confirm;
 * ACTIVE after. Stored as a secret: `key.secret` is the shared secret.
 */
export interface PairingRecord {
  readonly status: 'PENDING' | 'ACTIVE';
  readonly key: SigningKey;
  readonly workspaceUuid: WorkspaceUuid;
  readonly gateUrl: string;
  readonly pairedAt: IsoTimestamp | null;
}

export type PairingPhase = 'UNPAIRED' | 'PENDING' | 'ACTIVE';

export type AuditDetail = Readonly<Record<string, string | number | boolean | null>>;

/** Kinds of event in Brain's own sealed log (Gate keeps its own `AuditEvent`). */
export type BrainAuditKind =
  | 'PAIRED'
  | 'PAIRING_CONFIRMED'
  | 'UNPAIRED'
  | 'SETTINGS_CHANGED'
  | 'OVERRIDE_REQUESTED'
  | 'OVERRIDE_ACCEPTED'
  | 'OVERRIDE_REFUSED'
  | 'CONSENT_APPROVED'
  | 'CONSENT_REFUSED'
  | 'AGENT_PETITIONED'
  | 'AGENT_PETITION_VOIDED'
  | 'AGENT_TOKEN_ISSUED'
  | 'AGENT_TOKEN_REVOKED'
  | 'REPROBASE_MODE_CHANGED'
  | 'CAPSULE_TOKEN_ISSUED'
  | 'CAPSULE_TOKEN_REVOKED';

/** `seal` is HMAC over the event without `seal`, under the key named by `keyId`. */
export interface BrainAuditEvent {
  readonly kind: BrainAuditKind;
  readonly at: IsoTimestamp;
  readonly detail: AuditDetail;
  readonly keyId: string;
  readonly seal: string;
}

export const BRAIN_STORAGE = {
  /** -> PetitionRecord, created once, without gaps. Addressed by commit, so a new head has none. */
  petition: (key: AnalysisKey, spaceKey: SpaceKey, attempt: number): string => `petition:${analysisKeyString(key)}:${spaceKey}:${attempt}`,
  /**
   * -> { headSha }: a commit of this pull request that this space was petitioned for. Write-once,
   * filled from 1 without gaps, before there is a petition. So whoever moves the card can find every
   * petition there ever was, and nobody can make them forget one.
   */
  petitioned: (pr: PrRef, spaceKey: SpaceKey, slot: number): string => `petitioned:${prKeyString(pr)}:${spaceKey}:${slot}`,
  /**
   * Set before a person's consent to a commit is sent, and read by a petition on their behalf after
   * it has made them a sponsor. Each side writes before it reads, so at least one sees the other.
   * By commit and nothing else: the same one can be in two pull requests, and survives a new pairing.
   */
  deciding: ({ headSha }: AnalysisKey, accountId: AccountId): string => `deciding:${headSha}:${accountId}`,
  /** -> { accountId }. Write-once, filled from 1 without gaps, by commit for the same reason. */
  sponsor: ({ headSha }: AnalysisKey, slot: number): string => `sponsor:${headSha}:${slot}`,
  /** Write-once claim on opening a card, so that two callers do not open two. */
  cardTurn: (prKey: string, spaceKey: SpaceKey, period: number): string => `card-turn:${prKey}:${spaceKey}:${period}`,
  /** Write-once: this attempt is void. A marker of its own, so that it can neither overwrite nor be overwritten. */
  petitionVoid: (key: AnalysisKey, spaceKey: SpaceKey, attempt: number): string => `petition-void:${analysisKeyString(key)}:${spaceKey}:${attempt}`,
  /** Write-once: nothing in Jira still shows this attempt as if it stood. */
  petitionSettled: (key: AnalysisKey, spaceKey: SpaceKey, attempt: number): string => `petition-settled:${analysisKeyString(key)}:${spaceKey}:${attempt}`,
  /** -> RosterEstimate */
  rosterEstimate: (spaceKey: SpaceKey): string => `roster-estimate:${spaceKey}`,
  /** -> AgentTokenRecord */
  agentToken: (id: string): string => `agent-token:${id}`,
  /** -> string[] of token ids, newest first, for the admin page only */
  agentTokenIndex: 'agent-tokens',
  /** Write-once slot in one token's one-minute window. */
  agentCall: (tokenId: string, minute: number, slot: number): string => `agent-call:${tokenId}:${minute}:${slot}`,
  /** -> FinishedAnalysis, written once */
  finished: (key: AnalysisKey): string => `verdict:${analysisKeyString(key)}`,
  /** Write-once: this person has asked for an override of this commit, so they cannot be the one who grants it. */
  overrideRequested: (key: AnalysisKey, accountId: AccountId): string => `override-requested:${analysisKeyString(key)}:${accountId}`,
  /** -> AnalysisRecord */
  analysis: (key: AnalysisKey): string => `analysis:${analysisKeyString(key)}`,
  /** -> RiskExceptionRecord, one per commit */
  exception: (key: AnalysisKey): string => `exception:${analysisKeyString(key)}`,
  /** -> RiskExceptionRecord, indexed by the Jira issue that carries the request */
  risk: (issueKey: JiraIssueKey): string => `risk:${issueKey}`,
  /** -> ConsentTaskRecord */
  consentTask: (prKey: string, spaceKey: SpaceKey): string => `consent-task:${prKey}:${spaceKey}`,
  /** -> ConsentRecord */
  consent: (issueKey: JiraIssueKey): string => `consent:${issueKey}`,
  /** -> AdminSettings */
  settings: 'settings',
  /** -> PairingRecord (secret) */
  pairing: 'pairing',
  /** -> PairingOffer (secret) */
  offer: 'pairing-offer',
  /** single-claim markers, written with FAIL_IF_EXISTS */
  attemptSlot: (offerId: string, n: number): string => `pairing-attempt:${offerId}:${n}`,
  pairingUsed: (offerId: string): string => `pairing-used:${offerId}`,
  /** Write-once: the pairing with this key was unpaired or replaced, so it can no longer be confirmed. */
  pairingEnded: (keyId: string): string => `pairing-ended:${keyId}`,
  /** -> BrainAuditEvent; one entry per event */
  audit: (id: string): string => `audit:${id}`,
} as const;

/** Jira label that makes issue creation idempotent even if the KVS write is lost. */
export function riskTicketLabel(key: AnalysisKey): string {
  return `ripple-${analysisKeyString(key).replace(/:/g, '-')}`;
}

/** Jira label for the consent task of one (pull request, space). */
export function consentTaskLabel(key: AnalysisKey, spaceKey: SpaceKey): string {
  return `ripple-consent-${prKeyString(key).replace(/:/g, '-')}-${spaceKey}`;
}

export const DEFAULT_SETTINGS: AdminSettings = { riskProjectKey: '', issueType: 'Task', overrideStatus: '', riskOfficers: [] };
