/** In-memory implementations of Gate's ports, for unit and cross-app tests. */
import {
  analysisKeyString,
  attestRosterCheck,
  err,
  ok,
  parseAccountId,
  parseCommitSha,
  parseIsoTimestamp,
  parseRepoUuid,
  parseWorkspaceUuid,
  prKeyString,
  stableJson,
  type AccountId,
  type IsoTimestamp,
  type LiveRosterStatus,
  type RosterCheckRequest,
  type RosterCheckResponse,
  type AcceptRiskRequest,
  type AcceptRiskResponse,
  type SignoffRequest,
  type SignoffResponse,
  type AnalysisKey,
  type AnalyzeRequest,
  type AnalyzeResponse,
  type CallError,
  type CommitSha,
  type RosterMember,
  type SignoffRequirement,
  type Verdict,
  type PrRef,
  type RepoUuid,
  type Result,
  type SigningKey,
  type SpaceKey,
  type WorkspaceUuid,
} from '@ripple/contracts';
import { CAPSULE_STEP_NAME, sameCommit, type CapsulePort, type PipelineRun, type PipelineStep } from '../capsule-gate.ts';
import type { BitbucketError, BitbucketPort, BrainClient, Contributors, GateDeps, GateStore, PairingStore, RepoRef, RepositoryFacts } from '../ports.ts';
import { signoffSlotLimit, type StoredSignoff } from '../signoffs.ts';
import { approvalsOf, hasVerdict, withSignoffs } from '../state.ts';
import { GATE_STORAGE, type AuditEvent, type GateRecord, type PairingRecord, type PrPointer, type PullRequestSnapshot, type SignoffRecord } from '../types.ts';

function must<T>(value: T | null): T {
  if (value === null) throw new Error('invalid test fixture value');
  return value;
}

export const TEST_PR: PrRef = {
  workspaceUuid: must(parseWorkspaceUuid('{11111111-1111-4111-8111-111111111111}')),
  repoUuid: must(parseRepoUuid('{22222222-2222-4222-8222-222222222222}')),
  prId: 7,
};
export const SHA_A: CommitSha = must(parseCommitSha('a'.repeat(40)));
export const SHA_B: CommitSha = must(parseCommitSha('b'.repeat(40)));
/** Tip of the main branch. Differs from the destination commit a pull request reports. */
export const SHA_MAIN: CommitSha = must(parseCommitSha('d'.repeat(40)));
export const TEST_KEY: SigningKey = { id: 'test', secret: 'k'.repeat(64) };
/** A second, different key: what a re-keyed or foreign pairing would hold. */
export const OTHER_KEY: SigningKey = { id: 'other', secret: 'o'.repeat(64) };

/** The pairing every test harness starts with: ACTIVE, in the test workspace, under TEST_KEY. */
export const ACTIVE_PAIRING: PairingRecord = {
  status: 'ACTIVE',
  key: TEST_KEY,
  workspaceUuid: TEST_PR.workspaceUuid,
  brainUrl: 'https://brain-install.webtrigger.atlassian.app/public/brain-id',
  pairedAt: must(parseIsoTimestamp('2026-11-26T09:00:00.000Z')),
};

const slotKey = (key: AnalysisKey, spaceKey: SpaceKey): string => `${analysisKeyString(key)}:${spaceKey}`;

export class MemoryGateStore implements GateStore {
  readonly pointers = new Map<string, PrPointer>();
  readonly records = new Map<string, GateRecord>();
  readonly audit: AuditEvent[] = [];
  /** Sign-off slots by space, keyed by slot number. Exposed so tests can tamper with them directly. */
  readonly signoffs = new Map<string, Map<number, SignoffRecord>>();
  readonly destinations = new Map<string, string>();
  readonly claims = new Set<string>();

  async getPointer(pr: PrRef): Promise<PrPointer | null> {
    return this.pointers.get(prKeyString(pr)) ?? null;
  }
  async setPointer(pointer: PrPointer): Promise<void> {
    this.pointers.set(prKeyString(pointer.pr), pointer);
  }
  async getRecord(key: AnalysisKey): Promise<GateRecord | null> {
    const record = this.records.get(analysisKeyString(key));
    if (record === undefined || !hasVerdict(record)) return record ?? null;
    const stored = record.verdict.signoffRequirements.flatMap((requirement) =>
      this.slotsOf(key, requirement.spaceKey, signoffSlotLimit(approvalsOf(requirement))),
    );
    return withSignoffs(record, stored.map((entry) => entry.signoff));
  }
  async putRecord(record: GateRecord): Promise<void> {
    this.records.set(analysisKeyString(record.key), record);
  }
  private slotsOf(key: AnalysisKey, spaceKey: SpaceKey, limit: number): StoredSignoff[] {
    const stored = this.signoffs.get(slotKey(key, spaceKey)) ?? new Map<number, SignoffRecord>();
    const found: StoredSignoff[] = [];
    for (let slot = 1; slot <= limit; slot += 1) {
      const signoff = stored.get(slot);
      if (signoff !== undefined) found.push({ slot, signoff });
    }
    return found;
  }
  async readSignoffs(key: AnalysisKey, spaceKey: SpaceKey, limit: number): Promise<readonly StoredSignoff[]> {
    return this.slotsOf(key, spaceKey, limit);
  }
  async writeSignoffSlot(key: AnalysisKey, spaceKey: SpaceKey, slot: number, signoff: SignoffRecord): Promise<boolean> {
    const stored = this.signoffs.get(slotKey(key, spaceKey)) ?? new Map<number, SignoffRecord>();
    this.signoffs.set(slotKey(key, spaceKey), stored);
    if (stored.has(slot)) return false;
    stored.set(slot, signoff);
    return true;
  }
  async bindDestination(key: AnalysisKey, branch: string): Promise<string> {
    const bound = this.destinations.get(analysisKeyString(key)) ?? branch;
    this.destinations.set(analysisKeyString(key), bound);
    return bound;
  }
  async getDestination(key: AnalysisKey): Promise<string | null> {
    return this.destinations.get(analysisKeyString(key)) ?? null;
  }
  async claimDispatch(key: AnalysisKey, attempt: number): Promise<boolean> {
    const claimKey = `${analysisKeyString(key)}:${attempt}`;
    if (this.claims.has(claimKey)) return false;
    this.claims.add(claimKey);
    return true;
  }
  async appendAudit(event: AuditEvent): Promise<void> {
    // As in Forge: one entry per identity, written once. The same entry again changes nothing.
    const known = this.audit.find((entry) => GATE_STORAGE.audit(entry) === GATE_STORAGE.audit(event));
    if (known === undefined) this.audit.push(event);
    else if (stableJson(known) !== stableJson(event)) throw new Error('KEY_ALREADY_EXISTS');
  }
}

export class MemoryPairingStore implements PairingStore {
  record: PairingRecord | null;
  constructor(record: PairingRecord | null = ACTIVE_PAIRING) {
    this.record = record;
  }
  async read(): Promise<PairingRecord | null> {
    return this.record;
  }
  async writePending(record: PairingRecord): Promise<void> {
    if (this.record?.status !== 'ACTIVE') this.record = record;
  }
  async activate(record: PairingRecord): Promise<boolean> {
    if (this.record?.status === 'ACTIVE') return false;
    this.record = record;
    return true;
  }
  async clear(): Promise<void> {
    this.record = null;
  }
}

export class FakeBitbucket implements BitbucketPort {
  headSha: CommitSha = SHA_A;
  state: PullRequestSnapshot['state'] = 'OPEN';
  destinationBranch = 'main';
  diff = '';
  readonly files = new Map<string, string>();
  failure: BitbucketError | null = null;
  authorAccountId: PullRequestSnapshot['descriptor']['authorAccountId'] = null;
  /** What the contributors lookup answers. Set to an error to simulate a failed or incomplete read. */
  contributors: Result<Contributors, BitbucketError> = ok({ accountIds: [], names: [] });
  /** The only repository there is, found by the slug in its full name. */
  repository: RepositoryFacts = { workspaceUuid: TEST_PR.workspaceUuid, repoUuid: TEST_PR.repoUuid, workspaceSlug: 'acme', fullName: 'acme/auth-service', mainBranch: 'main' };
  readonly branches = new Map<string, CommitSha>([['main', SHA_MAIN]]);
  calls = { pullRequest: 0, diff: 0, file: 0, history: 0, contributors: 0, repository: 0, branch: 0 };

  snapshot(pr: PrRef): PullRequestSnapshot {
    return {
      ref: pr,
      headSha: this.headSha,
      destinationCommit: DESTINATION_COMMIT,
      state: this.state,
      repo: { fullName: 'acme/auth-service', url: 'https://bitbucket.org/acme/auth-service' },
      descriptor: {
        title: 'Change token format',
        url: 'https://bitbucket.org/acme/auth-service/pull-requests/7',
        authorAccountId: this.authorAccountId,
        sourceBranch: 'feature/token',
        destinationBranch: this.destinationBranch,
      },
      authorDisplayName: this.authorAccountId === null ? null : 'Pat Author',
    };
  }
  async getPullRequest(pr: PrRef): Promise<Result<PullRequestSnapshot, BitbucketError>> {
    this.calls.pullRequest += 1;
    return this.failure === null ? ok(this.snapshot(pr)) : err(this.failure);
  }
  async getDiff(): Promise<Result<string, BitbucketError>> {
    this.calls.diff += 1;
    return this.failure === null ? ok(this.diff) : err(this.failure);
  }
  async getFile(_repo: RepoRef, commit: string, path: string): Promise<Result<string | null, BitbucketError>> {
    this.calls.file += 1;
    if (this.failure !== null) return err(this.failure);
    // `path` alone = present at every commit; `commit:path` = present at that commit only.
    return ok(this.files.get(`${commit}:${path}`) ?? this.files.get(path) ?? null);
  }
  /** Files that the history knows. */
  readonly history = new Set<string>();
  async everTouched(_repo: RepoRef, _commit: CommitSha, path: string): Promise<Result<boolean, BitbucketError>> {
    this.calls.history += 1;
    return this.failure === null ? ok(this.history.has(path)) : err(this.failure);
  }
  async getContributors(): Promise<Result<Contributors, BitbucketError>> {
    this.calls.contributors += 1;
    return this.contributors;
  }
  async findRepository(_workspaceUuid: WorkspaceUuid, repoSlug: string): Promise<Result<RepositoryFacts, BitbucketError>> {
    this.calls.repository += 1;
    if (this.failure !== null) return err(this.failure);
    const known = this.repository.fullName.endsWith(`/${repoSlug.toLowerCase()}`);
    return known ? ok(this.repository) : err({ kind: 'NOT_FOUND', message: 'find repository: HTTP 404' });
  }
  async branchHead(_workspaceUuid: WorkspaceUuid, _repoUuid: RepoUuid, branch: string): Promise<Result<CommitSha, BitbucketError>> {
    this.calls.branch += 1;
    if (this.failure !== null) return err(this.failure);
    const head = this.branches.get(branch);
    return head === undefined ? err({ kind: 'NOT_FOUND', message: 'read branch: HTTP 404' }) : ok(head);
  }
}

/**
 * Pipelines and the guard file, for the capsule check. No guard by default, so capsules do not
 * apply and every Ripple test sees Gate as it was.
 */
export class FakeCapsules implements CapsulePort {
  /** `.reprobase/capsules.json` text, by commit; `*` = at every commit. */
  readonly guards = new Map<string, string>();
  runs: PipelineRun[] = [];
  readonly stepsByRun = new Map<string, PipelineStep[]>();
  readonly logs = new Map<string, string>();
  failure: BitbucketError | null = null;
  calls = { guard: 0, runs: 0, steps: 0, log: 0 };

  async guardFile(_repo: RepoRef, commit: string): Promise<Result<string | null, BitbucketError>> {
    this.calls.guard += 1;
    if (this.failure !== null) return err(this.failure);
    return ok(this.guards.get(commit) ?? this.guards.get('*') ?? null);
  }
  async runsAt(_repo: RepoRef, headSha: CommitSha): Promise<Result<readonly PipelineRun[], BitbucketError>> {
    this.calls.runs += 1;
    if (this.failure !== null) return err(this.failure);
    return ok(this.runs.filter((run) => sameCommit(run.commit, headSha)).sort((a, b) => b.buildNumber - a.buildNumber));
  }
  async steps(_repo: RepoRef, runUuid: string): Promise<Result<readonly PipelineStep[], BitbucketError>> {
    this.calls.steps += 1;
    if (this.failure !== null) return err(this.failure);
    return ok(this.stepsByRun.get(runUuid) ?? []);
  }
  async stepLog(_repo: RepoRef, runUuid: string, stepUuid: string): Promise<Result<string, BitbucketError>> {
    this.calls.log += 1;
    if (this.failure !== null) return err(this.failure);
    return ok(this.logs.get(`${runUuid}/${stepUuid}`) ?? '');
  }

  /** Adds a run of the capsule step at `commit`, completed with `result` and `log` unless still running. */
  addRun(commit: string, buildNumber: number, step: { readonly state?: PipelineStep['state']; readonly result?: PipelineStep['result']; readonly log?: string; readonly name?: string } = {}): PipelineRun {
    const hex = buildNumber.toString(16).padStart(12, '0');
    const uuid = `{00000000-0000-4000-8000-${hex}}`;
    const stepUuid = `{11111111-0000-4000-8000-${hex}}`;
    const state = step.state ?? 'COMPLETED';
    const result = state === 'COMPLETED' ? (step.result ?? 'SUCCESSFUL') : null;
    const run: PipelineRun = { uuid, buildNumber, commit, state, result, createdOn: '2026-12-09T10:00:00.000Z' };
    this.runs.push(run);
    this.stepsByRun.set(uuid, [
      { uuid: `{22222222-0000-4000-8000-${hex}}`, name: 'Build', state: 'COMPLETED', result: 'SUCCESSFUL' },
      { uuid: stepUuid, name: step.name ?? CAPSULE_STEP_NAME, state, result },
    ]);
    this.logs.set(`${uuid}/${stepUuid}`, step.log ?? '');
    return run;
  }
}

export class FakeBrain implements BrainClient {
  readonly requests: AnalyzeRequest[] = [];
  /** Every live roster question Gate asked (RIPPLE-V3 / V8). */
  readonly rosterChecks: RosterCheckRequest[] = [];
  /** Live roster status by `SPACE accountId`; anyone not listed is a MEMBER. */
  readonly liveRoster = new Map<string, LiveRosterStatus>();
  /** The key the fake Brain seals its roster answers with: the test pairing's, unless a test swaps it. */
  rosterKey: SigningKey = TEST_KEY;
  /** Replaces the whole answer, for tests of transport failures and forged answers. */
  rosterAnswer: ((request: RosterCheckRequest) => Result<RosterCheckResponse, CallError>) | null = null;
  async rosterCheck(request: RosterCheckRequest): Promise<Result<RosterCheckResponse, CallError>> {
    this.rosterChecks.push(request);
    if (this.rosterAnswer !== null) return this.rosterAnswer(request);
    return ok(sealedRosterAnswer(request, this.rosterKey, (spaceKey, accountId) => this.liveRoster.get(`${spaceKey} ${accountId}`) ?? 'MEMBER'));
  }
  respond: (request: AnalyzeRequest) => Result<AnalyzeResponse, CallError> = (request) =>
    ok({ v: 'v1', key: request.key, state: 'ACCEPTED' });
  async signoff(_request: SignoffRequest): Promise<Result<SignoffResponse, CallError>> {
    return err({ kind: 'UNREACHABLE', message: 'not wired' });
  }
  async acceptRisk(_request: AcceptRiskRequest): Promise<Result<AcceptRiskResponse, CallError>> {
    return err({ kind: 'UNREACHABLE', message: 'not wired' });
  }
  async analyze(request: AnalyzeRequest): Promise<Result<AnalyzeResponse, CallError>> {
    this.requests.push(request);
    return this.respond(request);
  }
}

/** What Brain's /v1/roster-check would answer, sealed under `key`. */
export function sealedRosterAnswer(
  request: RosterCheckRequest,
  key: SigningKey,
  statusOf: (spaceKey: SpaceKey, accountId: AccountId) => LiveRosterStatus,
  checkedAt = '2026-11-26T10:00:00.000Z' as IsoTimestamp,
): RosterCheckResponse {
  const facts = { key: request.key, nonce: request.nonce, checkedAt, results: request.signers.map(({ spaceKey, accountId }) => ({ spaceKey, accountId, status: statusOf(spaceKey, accountId) })) };
  return { v: 'v1', ...facts, attestation: attestRosterCheck(facts, key) };
}

export interface GateHarness {
  readonly deps: GateDeps;
  readonly store: MemoryGateStore;
  readonly pairings: MemoryPairingStore;
  readonly bitbucket: FakeBitbucket;
  readonly capsules: FakeCapsules;
  readonly brain: FakeBrain;
  readonly clock: { now: Date };
}

export function gateHarness(brain: BrainClient & Partial<FakeBrain> = new FakeBrain(), pairing: PairingRecord | null = ACTIVE_PAIRING): GateHarness {
  const store = new MemoryGateStore();
  const pairings = new MemoryPairingStore(pairing);
  const bitbucket = new FakeBitbucket();
  const capsules = new FakeCapsules();
  const clock = { now: new Date('2026-11-26T10:00:00.000Z') };
  let id = 0;
  const deps: GateDeps = {
    store,
    pairings,
    bitbucket,
    capsules,
    brain,
    verifyKeys: pairing === null ? [] : [pairing.key],
    signingKey: pairing?.key ?? TEST_KEY,
    workspaceUuid: pairing?.workspaceUuid ?? TEST_PR.workspaceUuid,
    pairingStatus: pairing?.status ?? 'ACTIVE',
    now: () => clock.now,
    newId: () => `audit-${(id += 1)}`,
  };
  return { deps, store, pairings, bitbucket, capsules, brain: brain as FakeBrain, clock };
}

export const TOKEN_DIFF = [
  'diff --git a/src/auth/token.ts b/src/auth/token.ts',
  '--- a/src/auth/token.ts',
  '+++ b/src/auth/token.ts',
  '@@ -10 +10 @@',
  "-  return jwt.sign({ sub: user.id }, key, { expiresIn: '1h' });",
  "+  return jwt.sign({ sub: user.id, tenant: user.tenantId }, key, { expiresIn: '15m' });",
  '',
].join('\n');

export const TYPO_DIFF = [
  'diff --git a/README.md b/README.md',
  '--- a/README.md',
  '+++ b/README.md',
  '@@ -1 +1 @@',
  '-Teh auth service',
  '+The auth service',
  '',
].join('\n');

export const DESTINATION_COMMIT = 'c0ffee000000';

export const RIPPLE_YML = ['service:', '  id: auth-service', '  jiraSpaceKey: PLAT', 'downstream: [MPLAT, MOB]', ''].join('\n');

/** Everyone the Gate tests sign as. Mallory, the stranger, the author and the officer are left out on purpose. */
export const TEST_SIGNER_NAMES = ['lead', 'alice', 'bob', 'mia', 'mo', 'mob-lead', 'one', 'pat', 'x', 'a', 'first', 'second'] as const;
export const testSigner = (name: string): RosterMember => ({ accountId: must(parseAccountId(`712020:${name}`)), displayName: name });

/**
 * RIPPLE-V5: Gate counts a sign-off only from someone on the roster the verdict attests for that
 * space, so a test verdict must name its signers. Adds them to every VERIFIED roster; `verify` also
 * turns the named DEGRADED spaces VERIFIED, for tests that sign spaces the fixture leaves unverified.
 */
export function rostered<V extends Verdict>(verdict: V, verify: readonly string[] = [], names: readonly string[] = TEST_SIGNER_NAMES): V {
  if (verdict.status !== 'COMPLETE') return verdict;
  const signers = names.map(testSigner);
  const signoffRequirements = verdict.signoffRequirements.map((requirement): SignoffRequirement => {
    if (requirement.roster.status === 'VERIFIED') {
      const known = new Set(requirement.roster.members.map((member) => member.accountId));
      return { ...requirement, roster: { status: 'VERIFIED', members: [...requirement.roster.members, ...signers.filter((signer) => !known.has(signer.accountId))] as [RosterMember, ...RosterMember[]] } };
    }
    return verify.includes(requirement.spaceKey) ? { ...requirement, roster: { status: 'VERIFIED', members: signers as [RosterMember, ...RosterMember[]] } } : requirement;
  });
  return { ...verdict, signoffRequirements };
}
