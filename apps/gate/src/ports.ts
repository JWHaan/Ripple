/**
 * Everything Gate's logic needs from the outside world. Handlers depend only on these
 * interfaces; `forge/` supplies the real implementations and `testing/` the fakes.
 */
import type {
  AcceptRiskRequest,
  AcceptRiskResponse,
  SignoffRequest,
  SignoffResponse,
  AccountId,
  AnalysisKey,
  AnalyzeRequest,
  AnalyzeResponse,
  CallError,
  CommitSha,
  PrRef,
  RepoUuid,
  Result,
  RosterCheckRequest,
  RosterCheckResponse,
  SigningKey,
  SpaceKey,
  WorkspaceUuid,
} from '@ripple/contracts';
import type { CapsulePort } from './capsule-gate.ts';
import type { StoredSignoff } from './signoffs.ts';
import type { AuditEvent, GateRecord, PairingRecord, PrPointer, PullRequestSnapshot, SignoffRecord } from './types.ts';

export interface GateStore {
  getPointer(pr: PrRef): Promise<PrPointer | null>;
  setPointer(pointer: PrPointer): Promise<void>;
  /**
   * The record with every stored sign-off applied (see `withSignoffs`). Sign-offs are read
   * from their slots, so concurrent writers cannot clobber each other.
   */
  getRecord(key: AnalysisKey): Promise<GateRecord | null>;
  putRecord(record: GateRecord): Promise<void>;
  /** One space's stored sign-off slots, in slot order, for slots 1..`limit`. */
  readSignoffs(key: AnalysisKey, spaceKey: SpaceKey, limit: number): Promise<readonly StoredSignoff[]>;
  /** Atomically writes one slot; `false` if it already holds a sign-off. */
  writeSignoffSlot(key: AnalysisKey, spaceKey: SpaceKey, slot: number, signoff: SignoffRecord): Promise<boolean>;
  /** Binds a head to the destination branch it was first analysed against; returns the bound branch. */
  bindDestination(key: AnalysisKey, branch: string): Promise<string>;
  /** The branch a head is bound to; null when it is not yet. */
  getDestination(key: AnalysisKey): Promise<string | null>;
  /**
   * Atomically claims the right to send analysis `attempt` for `key` to Brain. Exactly one
   * concurrent caller gets `true`. Claims expire after DISPATCH_CLAIM_TTL_SECONDS, so a
   * claimant that dies before writing a record cannot block the head forever.
   */
  claimDispatch(key: AnalysisKey, attempt: number): Promise<boolean>;
  /** Stores a sealed audit event, write-once. */
  appendAudit(event: AuditEvent): Promise<void>;
}

/** The single pairing secret. Only ever read and written as a whole. */
export interface PairingStore {
  read(): Promise<PairingRecord | null>;
  /** Stores an unconfirmed pairing. Never touches an ACTIVE one. */
  writePending(record: PairingRecord): Promise<void>;
  /** Atomic and write-once: `false` when a pairing is already ACTIVE. */
  activate(record: PairingRecord): Promise<boolean>;
  clear(): Promise<void>;
}

export interface BitbucketError {
  readonly kind: 'NOT_FOUND' | 'FORBIDDEN' | 'RATE_LIMITED' | 'UPSTREAM' | 'MALFORMED' | 'TOO_MANY_PAGES';
  readonly message: string;
}

/** Everyone who wrote a commit in the pull request, by account where Bitbucket knows it, otherwise by name. */
export interface Contributors {
  readonly accountIds: readonly AccountId[];
  readonly names: readonly string[];
}

/** A repository, for reads that concern no particular pull request. */
export type RepoRef = Pick<PrRef, 'workspaceUuid' | 'repoUuid'>;

/**
 * A repository found by its slug. `workspaceUuid` is the workspace that answered, which callers
 * must check: Bitbucket is lenient about the one it was asked for.
 */
export interface RepositoryFacts extends RepoRef {
  readonly workspaceSlug: string;
  /** `{workspace-slug}/{repo-slug}` */
  readonly fullName: string;
  /** null when the repository has no main branch. */
  readonly mainBranch: string | null;
}

export interface BitbucketPort {
  /** Live PR state with the head resolved to a full 40-character SHA. */
  getPullRequest(pr: PrRef): Promise<Result<PullRequestSnapshot, BitbucketError>>;
  /** Unified diff of exactly `snapshot.headSha` against the destination. */
  getDiff(snapshot: PullRequestSnapshot): Promise<Result<string, BitbucketError>>;
  /** File content at a commit (full or abbreviated hash); `null` when the file does not exist there. */
  getFile(repo: RepoRef, commit: string, path: string): Promise<Result<string | null, BitbucketError>>;
  /** Whether this commit or any before it changed the file, whether or not it still exists. */
  everTouched(repo: RepoRef, commit: CommitSha, path: string): Promise<Result<boolean, BitbucketError>>;
  /** Every commit author and co-author of the pull request. Fails closed: an incomplete list cannot exclude anyone. */
  getContributors(snapshot: PullRequestSnapshot): Promise<Result<Contributors, BitbucketError>>;
  /** Looks a slug up in one workspace. NOT_FOUND or FORBIDDEN = it does not exist, as far as this app can tell. */
  findRepository(workspaceUuid: WorkspaceUuid, repoSlug: string): Promise<Result<RepositoryFacts, BitbucketError>>;
  /**
   * Full SHA at the tip of a branch. Files are then read at that SHA: Bitbucket cannot read a file
   * by branch name when the name has a slash in it.
   */
  branchHead(workspaceUuid: WorkspaceUuid, repoUuid: RepoUuid, branch: string): Promise<Result<CommitSha, BitbucketError>>;
}

export interface BrainClient {
  analyze(request: AnalyzeRequest): Promise<Result<AnalyzeResponse, CallError>>;
  signoff(request: SignoffRequest): Promise<Result<SignoffResponse, CallError>>;
  acceptRisk(request: AcceptRiskRequest): Promise<Result<AcceptRiskResponse, CallError>>;
  /** RIPPLE-V3/V8: is each signer still on their space's live roster? Asked at every passing merge check. */
  rosterCheck(request: RosterCheckRequest): Promise<Result<RosterCheckResponse, CallError>>;
}

export interface GateDeps {
  readonly store: GateStore;
  readonly pairings: PairingStore;
  readonly bitbucket: BitbucketPort;
  readonly brain: BrainClient;
  /** Reprobase: the guard file and the Pipelines runs the capsule check reads (capsule-gate.ts). */
  readonly capsules: CapsulePort;
  /** Accepted keys for inbound requests. Exactly the paired key (single key, no fallback). */
  readonly verifyKeys: readonly SigningKey[];
  /** The paired key, used for signed outbound calls and for sealing audit events. */
  readonly signingKey: SigningKey;
  /** The only workspace this Gate may serve. */
  readonly workspaceUuid: WorkspaceUuid;
  /** PENDING answers only ping. Analysis and decisions need ACTIVE. */
  readonly pairingStatus: PairingRecord['status'];
  readonly now: () => Date;
  readonly newId: () => string;
}
