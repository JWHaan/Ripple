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
  AnalysisKey,
  AnalyzeRequest,
  ContractVersion,
  DiffSummary,
  ImpactNarrative,
  IsoDate,
  IsoTimestamp,
  JiraIssueKey,
  Likelihood,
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
  | { readonly type: 'hardBreak' };

export type AdfMark =
  | { readonly type: 'strong' }
  | { readonly type: 'code' }
  | { readonly type: 'link'; readonly attrs: { readonly href: string } };

export type AdfBlock =
  | { readonly type: 'paragraph'; readonly content: readonly AdfInline[] }
  | { readonly type: 'heading'; readonly attrs: { readonly level: 1 | 2 | 3 }; readonly content: readonly AdfInline[] }
  | { readonly type: 'bulletList'; readonly content: readonly AdfListItem[] };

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
      /** false until Gate acknowledged the push; `/v1/verdict` covers the gap. */
      readonly pushedToGate: boolean;
      readonly updatedAt: IsoTimestamp;
    };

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
  | 'CONSENT_REFUSED';

/** `seal` is HMAC over the event without `seal`, under the key named by `keyId`. */
export interface BrainAuditEvent {
  readonly kind: BrainAuditKind;
  readonly at: IsoTimestamp;
  readonly detail: AuditDetail;
  readonly keyId: string;
  readonly seal: string;
}

export const BRAIN_STORAGE = {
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
