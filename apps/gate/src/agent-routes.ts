/**
 * The routes behind the agent tools: whose a repository is, why a pull request is blocked, and what
 * a diff would affect. None can record a decision.
 *
 *   owner      says whose the repository is, so that Brain can decide whether to ask for more.
 *   inspect    reports where the head stands, as far as anything has evaluated it. It writes nothing
 *              and starts nothing: only people and Bitbucket make Gate evaluate a commit.
 *   simulate   is given Bitbucket and nothing else: it cannot reach the store or Brain.
 *
 * Slugs are text an agent chose. They only ever pick a repository inside the paired workspace, and
 * a repository that is missing, unreadable or in another workspace gets one and the same answer.
 */
import {
  CONTRACT_VERSION,
  RIPPLE_CONFIG_PATHS,
  apiError,
  decodeJson,
  err,
  inspectRequestSchema,
  jsonResponse,
  ok,
  ownerRequestSchema,
  simulateRequestSchema,
  type AnalysisKey,
  type CommitSha,
  type InspectRequest,
  type InspectResponse,
  type OwnerRequest,
  type OwnerResponse,
  type RepositoryOwner,
  type Result,
  type SimulateRequest,
  type SimulateResponse,
  type WebTriggerResponseShape,
} from '@ripple/contracts';
import { isCompleteGitDiff } from './diff-form.ts';
import { impactOf, readDiff, type DiffReading } from './impact.ts';
import { retargetedMessage } from './intake.ts';
import { decide, integrityFailure } from './merge-check.ts';
import type { BitbucketError, BitbucketPort, GateDeps, RepositoryFacts } from './ports.ts';
import { parseRippleYml, readDeclaration, type DeclarationError, type FiledDeclaration, type ParsedDeclaration } from './ripple-yml.ts';
import { hasVerdict } from './state.ts';
import type { GateRecord, PullRequestSnapshot } from './types.ts';

/** What finding a repository needs, and all that a simulation gets. */
type ReadOnlyDeps = Pick<GateDeps, 'bitbucket' | 'workspaceUuid'>;

const NOT_FOUND = { v: CONTRACT_VERSION, outcome: 'NOT_FOUND' } as const;

/** Bounds of the contract's schemas: a longer text would make Brain drop the whole answer. */
const MAX_ERROR_CHARS = 1000;
const MAX_CHECK_CHARS = 4000;

const unavailable = (error: BitbucketError) => ({ v: CONTRACT_VERSION, outcome: 'UNAVAILABLE', message: error.message.slice(0, MAX_ERROR_CHARS) }) as const;

type Unfound = typeof NOT_FOUND | ReturnType<typeof unavailable>;

async function findRepository(deps: ReadOnlyDeps, named: { readonly workspace: string; readonly repoSlug: string }): Promise<Result<RepositoryFacts, Unfound>> {
  // The paired workspace, never the caller's text, decides where Bitbucket looks.
  const found = await deps.bitbucket.findRepository(deps.workspaceUuid, named.repoSlug);
  if (!found.ok) return err(found.error.kind === 'NOT_FOUND' || found.error.kind === 'FORBIDDEN' ? NOT_FOUND : unavailable(found.error));
  const { workspaceUuid, workspaceSlug } = found.value;
  const ours = workspaceUuid === deps.workspaceUuid && workspaceSlug.toLowerCase() === named.workspace.toLowerCase();
  return ours ? found : err(NOT_FOUND);
}

/** The tip of the main branch; `null` when there is none. */
async function mainHead(bitbucket: BitbucketPort, { workspaceUuid, repoUuid, mainBranch }: RepositoryFacts): Promise<Result<CommitSha | null, BitbucketError>> {
  if (mainBranch === null) return ok(null);
  const head = await bitbucket.branchHead(workspaceUuid, repoUuid, mainBranch);
  // An empty repository has a main branch in name only.
  return head.ok || head.error.kind !== 'NOT_FOUND' ? head : ok(null);
}

/** The declaration on the main branch, read at its commit; `null` when there is no branch or no file. */
async function mainDeclaration(bitbucket: BitbucketPort, repository: RepositoryFacts): Promise<Result<FiledDeclaration | null, DeclarationError>> {
  const head = await mainHead(bitbucket, repository);
  if (!head.ok) return err({ kind: 'BITBUCKET', error: head.error });
  return head.value === null ? ok(null) : readDeclaration(bitbucket, repository, head.value);
}

// ---------------------------------------------------------------------------
// Owner
// ---------------------------------------------------------------------------

async function ownerOf(deps: ReadOnlyDeps, request: OwnerRequest): Promise<OwnerResponse> {
  const repository = await findRepository(deps, request);
  if (!repository.ok) return { v: CONTRACT_VERSION, outcome: repository.error.outcome };
  const declared = await mainDeclaration(deps.bitbucket, repository.value);
  if (!declared.ok && declared.error.kind === 'BITBUCKET') return { v: CONTRACT_VERSION, outcome: 'UNAVAILABLE' };
  return { v: CONTRACT_VERSION, outcome: 'FOUND', fullName: repository.value.fullName, serviceSpace: declared.ok ? (declared.value?.spaceKey ?? null) : null };
}

export async function owner(deps: ReadOnlyDeps, body: string): Promise<WebTriggerResponseShape> {
  const decoded = decodeJson(ownerRequestSchema, body);
  if (!decoded.ok) return apiError('MALFORMED_PAYLOAD', decoded.error.message);
  return jsonResponse(200, await ownerOf(deps, decoded.value));
}

// ---------------------------------------------------------------------------
// Inspect
// ---------------------------------------------------------------------------

/** What is on record for a head: what `evaluateHead` would find, without what it would do. */
async function standing(deps: GateDeps, snapshot: PullRequestSnapshot): Promise<{ readonly retargeted: string } | { readonly record: GateRecord | null }> {
  const key: AnalysisKey = { ...snapshot.ref, headSha: snapshot.headSha };
  const bound = await deps.store.getDestination(key);
  const target = snapshot.descriptor.destinationBranch;
  return bound !== null && bound !== target ? { retargeted: retargetedMessage(bound, target) } : { record: await deps.store.getRecord(key) };
}

async function inspectPullRequest(deps: GateDeps, request: InspectRequest): Promise<InspectResponse> {
  const repository = await findRepository(deps, request);
  if (!repository.ok) return repository.error;
  const { workspaceUuid, repoUuid, fullName } = repository.value;
  // The main branch says who may know, whatever branch the pull request aims at.
  const declared = await mainDeclaration(deps.bitbucket, repository.value);
  const main = declared.ok ? declared.value : null;
  const owner: RepositoryOwner = { fullName, serviceSpace: main?.spaceKey ?? null };
  if (!declared.ok && declared.error.kind === 'BITBUCKET') return unavailable(declared.error.error);

  const fetched = await deps.bitbucket.getPullRequest({ workspaceUuid, repoUuid, prId: request.prId });
  if (!fetched.ok) return fetched.error.kind === 'NOT_FOUND' ? NOT_FOUND : unavailable(fetched.error);
  const snapshot = fetched.value;
  if (snapshot.state !== 'OPEN') return { v: CONTRACT_VERSION, outcome: 'NOT_OPEN', ...owner };

  const key: AnalysisKey = { ...snapshot.ref, headSha: snapshot.headSha };
  const common = { v: CONTRACT_VERSION, outcome: 'FOUND', key, ...owner, mainSpaces: main?.rules.map((rule) => rule.spaceKey) ?? [] } as const;
  // Nothing stored was looked at, so nothing stored was found altered.
  const undecided = { intact: true, verdict: null, signed: [] } as const;
  const found = await standing(deps, snapshot);
  if ('retargeted' in found) {
    return { ...common, state: 'RETARGETED', check: { status: 'FAILED', message: found.retargeted.slice(0, MAX_CHECK_CHARS) }, ...undecided };
  }
  const { record } = found;
  if (record === null) {
    return { ...common, state: 'NOT_EVALUATED', check: { status: 'FAILED', message: 'This commit has not been analysed yet.' }, ...undecided };
  }

  const outcome = decide(record, deps.verifyKeys, key);
  return {
    ...common,
    state: record.state,
    check: { status: outcome.status, message: outcome.message.slice(0, MAX_CHECK_CHARS) },
    intact: integrityFailure(record, deps.verifyKeys, key) === null,
    verdict: hasVerdict(record) ? record.verdict : null,
    signed: hasVerdict(record) ? record.signoffs.map(({ spaceKey, signer }) => ({ spaceKey, signer })) : [],
  };
}

export async function inspect(deps: GateDeps, body: string): Promise<WebTriggerResponseShape> {
  const decoded = decodeJson(inspectRequestSchema, body);
  if (!decoded.ok) return apiError('MALFORMED_PAYLOAD', decoded.error.message);
  return jsonResponse(200, await inspectPullRequest(deps, decoded.value));
}

// ---------------------------------------------------------------------------
// Simulate
// ---------------------------------------------------------------------------

/**
 * The declaration a diff would introduce: a ripple.yml that is new in it, put back together from its
 * added lines. Null when the diff adds none; an error when it adds one that could not be used.
 */
function proposedDeclaration({ files }: DiffReading): Result<ParsedDeclaration, string> | null {
  const added = RIPPLE_CONFIG_PATHS.flatMap((path) => files.filter((file) => file.path === path));
  const [file] = added;
  if (file === undefined) return null;
  // Anything but a plain new file cannot be read back from the diff alone.
  const isNew = added.length === 1 && file.removed.length === 0 && file.opaque !== true && file.added.length > 0;
  return isNew ? parseRippleYml(file.added.join('\n')) : err('not a new file');
}

/** Has any commit up to this one ever touched a declaration? */
async function everDeclared(bitbucket: BitbucketPort, repository: RepositoryFacts, head: CommitSha): Promise<Result<boolean, BitbucketError>> {
  for (const path of RIPPLE_CONFIG_PATHS) {
    const touched = await bitbucket.everTouched(repository, head, path);
    if (!touched.ok || touched.value) return touched;
  }
  return ok(false);
}

async function simulateDiff(deps: ReadOnlyDeps, request: SimulateRequest): Promise<SimulateResponse> {
  // Its form first: that bounds what the classifier is then given. And both before the repository is
  // looked up, so that the answer says nothing about it.
  if (!isCompleteGitDiff(request.diff)) return { v: CONTRACT_VERSION, outcome: 'NOT_A_DIFF' };
  const reading = readDiff(request.diff);
  if (reading.files.length === 0 || reading.files.some((file) => file.path === '')) {
    return { v: CONTRACT_VERSION, outcome: 'NOT_A_DIFF' };
  }

  const repository = await findRepository(deps, request);
  if (!repository.ok) return repository.error;
  const head = await mainHead(deps.bitbucket, repository.value);
  if (!head.ok) return unavailable(head.error);
  const declared = head.value === null ? ok(null) : await readDeclaration(deps.bitbucket, repository.value, head.value);
  if (!declared.ok && declared.error.kind === 'BITBUCKET') return unavailable(declared.error.error);

  const filed = declared.ok ? declared.value : null;
  // As intake does: without a declaration on the destination, the pull request's own is used.
  const proposed = declared.ok && filed === null ? proposedDeclaration(reading) : null;
  const rules = filed?.rules ?? (proposed?.ok === true ? proposed.value.rules : []);
  const { findings, affected } = impactOf(reading, rules);
  const broken = !declared.ok || proposed?.ok === false;
  // A branch from before main removed its declaration still carries it, and a diff does not show that.
  const gone = declared.ok && filed === null && proposed === null && head.value !== null && findings.length > 0
    ? await everDeclared(deps.bitbucket, repository.value, head.value)
    : ok(false);
  if (!gone.ok) return unavailable(gone.error);
  return {
    v: CONTRACT_VERSION,
    outcome: 'SIMULATED',
    fullName: repository.value.fullName,
    serviceSpace: filed?.spaceKey ?? null,
    declaration: broken ? 'INVALID' : filed !== null ? 'VALID' : proposed !== null ? 'PROPOSED' : gone.value ? 'REMOVED' : 'ABSENT',
    rules: [...new Set(findings.map((finding) => finding.ruleId))].sort(),
    affected: broken ? [] : affected.map(({ spaceKey, approvals }) => ({ spaceKey, approvals })),
  };
}

export async function simulate(deps: ReadOnlyDeps, body: string): Promise<WebTriggerResponseShape> {
  const decoded = decodeJson(simulateRequestSchema, body);
  if (!decoded.ok) return apiError('MALFORMED_PAYLOAD', decoded.error.message);
  return jsonResponse(200, await simulateDiff(deps, decoded.value));
}
