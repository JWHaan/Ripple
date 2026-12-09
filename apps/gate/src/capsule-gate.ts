/**
 * Reprobase capsules in the merge check. A capsule is a customer bug shrunk to the conditions that
 * cause it (packages/capsule). Once a repository pins a capsule, every pull request must show that
 * capsule passing on its exact head commit before it can merge, and the capsule guards every later
 * pull request too.
 *
 *   guard     `.reprobase/capsules.json`, read at the DESTINATION commit (as ripple.yml is), so a
 *             pull request cannot unpin the capsules that judge it
 *   harness   a pull request that changes `bitbucket-pipelines.yml` or anything under `.reprobase/`
 *             is blocked (noise-gate rule D7): it could change what "the capsule step" runs
 *   run       Gate reads the Pipelines run for the head commit itself, from Bitbucket. It never
 *             trusts a build status, which anyone with write access can post for any commit
 *   result    the run's `Reprobase capsules` step must have succeeded, and its log must carry one
 *             result line per pinned capsule, with the pinned hash, saying PASS
 *
 * Accepted limit: the capsule step runs the pull request's own code, so code written to detect the
 * capsule run and lie to it is out of reach here. What this stops is the cheap fakes: unpinning a
 * capsule, editing the pipeline, posting a green build status, or rerunning an older commit.
 *
 * No LLM, Rovo or Teamwork Graph anywhere on this path.
 */
import { err, ok, type CommitSha, type Result } from '@ripple/contracts';
import { z } from 'zod';
import type { BitbucketError, RepoRef } from './ports.ts';
import type { GateRecord, PullRequestSnapshot } from './types.ts';

export const CAPSULE_GUARD_PATH = '.reprobase/capsules.json';

/**
 * Noise-gate rule D7, the capsule harness: what the capsule run is (`bitbucket-pipelines.yml`, which
 * Pipelines reads at the repository root only) and what it checks (`.reprobase/`: the pinned
 * capsules, the runner and its adapter). A pull request that changes either could fake its own
 * capsule pass. The classifier reports it as CRITICAL; this check blocks on it.
 */
export const CAPSULE_HARNESS_RULE = 'D7.capsule-harness';
export const CAPSULE_HARNESS_FILE: readonly RegExp[] = [/^bitbucket-pipelines\.ya?ml$/i, /^\.reprobase(\/|$)/i];
export const isHarnessPath = (path: string): boolean => CAPSULE_HARNESS_FILE.some((pattern) => pattern.test(path));
/** The step Gate reads. Its name comes from `bitbucket-pipelines.yml`, which rule D7 protects. */
export const CAPSULE_STEP_NAME = 'Reprobase capsules';
/** The custom pipeline that reruns capsules on demand (Run pipeline → reprobase-capsules). */
export const CAPSULE_PIPELINE = 'reprobase-capsules';
export const MAX_GUARDED_CAPSULES = 50;
/** Runs at the head commit whose steps are looked at, newest first. */
export const MAX_RUNS_INSPECTED = 5;

const CAPSULE_ID = /^cap_[0-9a-f]{16}$/;
const CAPSULE_HASH = /^[0-9a-f]{64}$/;

// ---------------------------------------------------------------------------
// Guard file
// ---------------------------------------------------------------------------

export interface GuardedCapsule {
  readonly id: string;
  /** sha256 of the capsule body (packages/capsule `capsuleHash`). The id is `cap_` + its first 16 hex. */
  readonly hash: string;
  readonly issueKey: string;
  readonly title: string | null;
}

export interface CapsuleGuard {
  readonly v: 1;
  readonly capsules: readonly GuardedCapsule[];
}

const guardSchema = z.strictObject({
  v: z.literal(1),
  capsules: z
    .array(
      z.strictObject({
        id: z.string().regex(CAPSULE_ID),
        hash: z.string().regex(CAPSULE_HASH),
        issueKey: z.string().regex(/^[A-Z][A-Z0-9_]{0,63}-[1-9][0-9]{0,9}$/),
        title: z.string().trim().min(1).max(200).optional(),
      }),
    )
    .min(1)
    .max(MAX_GUARDED_CAPSULES),
});

/** Refuses anything ambiguous: unknown fields, an id that is not its hash's prefix, a capsule pinned twice. */
export function parseCapsuleGuard(text: string): Result<CapsuleGuard, string> {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return err(`${CAPSULE_GUARD_PATH} is not JSON`);
  }
  const parsed = guardSchema.safeParse(raw);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    return err(`${CAPSULE_GUARD_PATH} is invalid at ${issue?.path.join('.') || '(root)'}: ${issue?.message ?? 'unknown problem'}`);
  }
  const seen = new Set<string>();
  for (const capsule of parsed.data.capsules) {
    if (capsule.id !== `cap_${capsule.hash.slice(0, 16)}`) return err(`${CAPSULE_GUARD_PATH}: ${capsule.id} does not match its hash`);
    if (seen.has(capsule.id)) return err(`${CAPSULE_GUARD_PATH}: ${capsule.id} is pinned twice`);
    seen.add(capsule.id);
  }
  return ok({
    v: 1,
    capsules: parsed.data.capsules.map((capsule) => ({ id: capsule.id, hash: capsule.hash, issueKey: capsule.issueKey, title: capsule.title ?? null })),
  });
}

// ---------------------------------------------------------------------------
// Result lines (written by `reprobase run`, packages/reprobase-cli)
// ---------------------------------------------------------------------------

export type CapsuleLineOutcome = 'PASS' | 'FAIL' | 'FAIL_OTHER' | 'ERROR';

export interface CapsuleResultLine {
  readonly id: string;
  readonly hash: string;
  readonly outcome: CapsuleLineOutcome;
  readonly detail: string;
}

/**
 * `REPROBASE-RESULT v1 <cap_id> <hash> <PASS|FAIL|FAIL_OTHER|ERROR> [detail]`, one per capsule, at
 * the start of a line. Pipelines prefixes nothing, but a timestamp prefix is tolerated. Where a
 * capsule has several lines, the worst one counts, so a printed PASS cannot hide a FAIL.
 */
const RESULT_LINE = /(?:^|\s)REPROBASE-RESULT v1 (cap_[0-9a-f]{16}) ([0-9a-f]{64}) (PASS|FAIL_OTHER|FAIL|ERROR)(?: (.{0,300}))?$/;
const OUTCOME_RANK: Record<CapsuleLineOutcome, number> = { PASS: 0, FAIL_OTHER: 1, FAIL: 2, ERROR: 3 };

export function parseResultLines(log: string): ReadonlyMap<string, CapsuleResultLine> {
  const results = new Map<string, CapsuleResultLine>();
  for (const rawLine of log.split('\n')) {
    const match = RESULT_LINE.exec(rawLine.replace(/\r$/, ''));
    if (match === null) continue;
    const [, id = '', hash = '', outcome = 'ERROR', detail = ''] = match;
    const line: CapsuleResultLine = { id, hash, outcome: outcome as CapsuleLineOutcome, detail: detail.trim() };
    const existing = results.get(id);
    if (existing === undefined) results.set(id, line);
    else if (existing.hash !== line.hash) results.set(id, { ...line, outcome: 'ERROR', detail: 'the log names two different capsules under this id' });
    else if (OUTCOME_RANK[line.outcome] > OUTCOME_RANK[existing.outcome]) results.set(id, line);
  }
  return results;
}

// ---------------------------------------------------------------------------
// Pipelines, as Gate reads them
// ---------------------------------------------------------------------------

export type PipelineStateName = 'PENDING' | 'IN_PROGRESS' | 'COMPLETED' | 'PAUSED' | 'HALTED' | 'UNKNOWN';
export type PipelineResultName = 'SUCCESSFUL' | 'FAILED' | 'ERROR' | 'STOPPED' | 'EXPIRED' | 'NOT_RUN' | 'SKIPPED' | 'UNKNOWN';

export interface PipelineRun {
  readonly uuid: string;
  readonly buildNumber: number;
  /** Full or abbreviated: Bitbucket abbreviates on pull request pipelines. */
  readonly commit: string;
  readonly state: PipelineStateName;
  readonly result: PipelineResultName | null;
  readonly createdOn: string;
}

export interface PipelineStep {
  readonly uuid: string;
  readonly name: string;
  readonly state: PipelineStateName;
  readonly result: PipelineResultName | null;
}

/** Everything the capsule check reads. Forge: forge/capsules.ts. Tests: testing/fakes.ts. */
export interface CapsulePort {
  /** The guard file's text at a commit; null when there is none. */
  guardFile(repo: RepoRef, commit: string): Promise<Result<string | null, BitbucketError>>;
  /** Recent runs whose target commit is `headSha`, newest first. */
  runsAt(repo: RepoRef, headSha: CommitSha): Promise<Result<readonly PipelineRun[], BitbucketError>>;
  steps(repo: RepoRef, runUuid: string): Promise<Result<readonly PipelineStep[], BitbucketError>>;
  /** The step's log, cut to its last MAX_LOG_CHARS characters. */
  stepLog(repo: RepoRef, runUuid: string, stepUuid: string): Promise<Result<string, BitbucketError>>;
}

export const MAX_LOG_CHARS = 512 * 1024;

/** True when an abbreviated or full hash names `headSha`. Bitbucket abbreviates to 12 at least. */
export function sameCommit(commit: string, headSha: CommitSha): boolean {
  const short = commit.trim().toLowerCase();
  return short.length >= 12 && /^[0-9a-f]+$/.test(short) && headSha.startsWith(short);
}

// ---------------------------------------------------------------------------
// The check
// ---------------------------------------------------------------------------

export type CapsuleCheckState =
  /** No guard file on the destination branch: capsules do not apply. */
  | 'NO_CAPSULES'
  | 'CAPSULE_HARNESS_CHANGED'
  | 'CAPSULE_RUN_PENDING'
  | 'CAPSULE_FAILING'
  /** Gate cannot establish the result (unreadable guard, run or log). Blocks. */
  | 'CAPSULE_UNVERIFIABLE'
  | 'CAPSULES_PASSING';

export type CapsuleCheckStatus = 'PASSED' | 'FAILED' | 'INELIGIBLE';

export const CAPSULE_CHECK_STATUS = {
  NO_CAPSULES: 'INELIGIBLE',
  CAPSULE_HARNESS_CHANGED: 'FAILED',
  CAPSULE_RUN_PENDING: 'FAILED',
  CAPSULE_FAILING: 'FAILED',
  CAPSULE_UNVERIFIABLE: 'FAILED',
  CAPSULES_PASSING: 'PASSED',
} as const satisfies Record<CapsuleCheckState, CapsuleCheckStatus>;

export type CapsuleRowResult = 'PASS' | 'FAIL' | 'FAIL_OTHER' | 'ERROR' | 'NOT_RUN' | 'PENDING';

export interface CapsuleRow {
  readonly id: string;
  readonly issueKey: string;
  readonly title: string | null;
  readonly result: CapsuleRowResult;
  readonly detail: string;
}

export interface CapsuleRunRef {
  readonly buildNumber: number;
  readonly state: PipelineStateName;
  readonly result: PipelineResultName | null;
}

export interface CapsuleCheck {
  readonly state: CapsuleCheckState;
  readonly status: CapsuleCheckStatus;
  readonly message: string;
  readonly headSha: CommitSha;
  readonly capsules: readonly CapsuleRow[];
  readonly run: CapsuleRunRef | null;
  /** Files the pull request changed that rule D7 protects. */
  readonly harnessFiles: readonly string[];
}

const short = (sha: string): string => sha.slice(0, 7);

function label(row: Pick<CapsuleRow, 'id' | 'issueKey'>): string {
  return `${row.id} (${row.issueKey})`;
}

function check(state: CapsuleCheckState, message: string, headSha: CommitSha, extra: Partial<Pick<CapsuleCheck, 'capsules' | 'run' | 'harnessFiles'>> = {}): CapsuleCheck {
  return { state, status: CAPSULE_CHECK_STATUS[state], message, headSha, capsules: extra.capsules ?? [], run: extra.run ?? null, harnessFiles: extra.harnessFiles ?? [] };
}

const rowsOf = (guard: CapsuleGuard, result: CapsuleRowResult, detail: string): CapsuleRow[] =>
  guard.capsules.map((capsule) => ({ id: capsule.id, issueKey: capsule.issueKey, title: capsule.title, result, detail }));

/**
 * What the stored record says about the harness. Every record that carries a diff carries its
 * findings, and D7 is CRITICAL, so it sorts ahead of everything a full findings list could cut.
 * Returns null when that cannot be told: the list was cut and is all CRITICAL.
 */
export function harnessFilesOf(record: GateRecord): readonly string[] | null {
  if (!('diff' in record)) return [];
  const { findings, truncated } = record.diff;
  const files = findings.filter((finding) => finding.ruleId === CAPSULE_HARNESS_RULE).map((finding) => finding.filePath);
  if (files.length > 0) return [...new Set(files)];
  if (truncated && findings.every((finding) => finding.severity === 'CRITICAL')) return null;
  return [];
}

/** Pure: the guard, the record and what Pipelines says -> the capsule check. */
export function judgeRun(
  guard: CapsuleGuard,
  headSha: CommitSha,
  run: PipelineRun,
  step: PipelineStep,
  log: string | null,
): CapsuleCheck {
  const runRef: CapsuleRunRef = { buildNumber: run.buildNumber, state: step.state, result: step.result };
  if (step.state !== 'COMPLETED') {
    return check('CAPSULE_RUN_PENDING', `Capsules are running on ${short(headSha)} (pipeline #${run.buildNumber}). Re-run this check when it finishes.`, headSha, {
      capsules: rowsOf(guard, 'PENDING', 'running'),
      run: runRef,
    });
  }
  const lines = log === null ? new Map<string, CapsuleResultLine>() : parseResultLines(log);
  const rows: CapsuleRow[] = guard.capsules.map((capsule) => {
    const line = lines.get(capsule.id);
    const base = { id: capsule.id, issueKey: capsule.issueKey, title: capsule.title };
    if (line === undefined) return { ...base, result: 'NOT_RUN', detail: 'no result in the capsule step log' };
    if (line.hash !== capsule.hash) return { ...base, result: 'ERROR', detail: 'the run used a different capsule than the one pinned' };
    return { ...base, result: line.outcome, detail: line.detail };
  });

  const failing = rows.filter((row) => row.result === 'FAIL' || row.result === 'FAIL_OTHER');
  if (failing.length > 0) {
    const named = failing
      .map((row) => `${label(row)} ${row.result === 'FAIL' ? 'still fails the same way' : 'now fails differently'}${row.detail === '' ? '' : `: ${row.detail}`}`)
      .join('; ');
    return check('CAPSULE_FAILING', `BLOCKED: CAPSULE_FAILING on ${short(headSha)} (pipeline #${run.buildNumber}): ${named}.`, headSha, { capsules: rows, run: runRef });
  }
  const unknown = rows.filter((row) => row.result !== 'PASS');
  if (unknown.length > 0) {
    return check(
      'CAPSULE_UNVERIFIABLE',
      `BLOCKED: CAPSULE_UNVERIFIABLE on ${short(headSha)} (pipeline #${run.buildNumber}): ${unknown.map((row) => `${label(row)}: ${row.detail}`).join('; ')}.`,
      headSha,
      { capsules: rows, run: runRef },
    );
  }
  if (step.result !== 'SUCCESSFUL') {
    return check(
      'CAPSULE_UNVERIFIABLE',
      `BLOCKED: CAPSULE_UNVERIFIABLE: every capsule printed PASS, but the capsule step ended ${String(step.result ?? 'without a result').toLowerCase()} (pipeline #${run.buildNumber}).`,
      headSha,
      { capsules: rows, run: runRef },
    );
  }
  return check(
    'CAPSULES_PASSING',
    `${rows.length === 1 ? `Capsule ${label(rows[0] as CapsuleRow)} passes` : `All ${rows.length} capsules pass`} on ${short(headSha)} (pipeline #${run.buildNumber}).`,
    headSha,
    { capsules: rows, run: runRef },
  );
}

const unreadable = (what: string, error: BitbucketError): string =>
  error.kind === 'FORBIDDEN'
    ? `Gate is not allowed to read ${what}. Accept the app's upgrade so it can read Pipelines (read:pipeline:bitbucket).`
    : `Gate could not read ${what}: ${error.message}`;

/**
 * Reads the guard, the run and its log, and judges them. Fails closed wherever it cannot tell,
 * except that a branch without a guard is simply not gated by capsules.
 */
export async function evaluateCapsules(port: CapsulePort, snapshot: PullRequestSnapshot, record: GateRecord): Promise<CapsuleCheck> {
  const { headSha } = snapshot;
  const repo = snapshot.ref;
  const file = await port.guardFile(repo, snapshot.destinationCommit);
  if (!file.ok) return check('CAPSULE_UNVERIFIABLE', `BLOCKED: CAPSULE_UNVERIFIABLE: ${unreadable(`${CAPSULE_GUARD_PATH} on ${snapshot.descriptor.destinationBranch}`, file.error)}`, headSha);
  if (file.value === null) return check('NO_CAPSULES', `No capsules guard ${snapshot.descriptor.destinationBranch}.`, headSha);
  const guard = parseCapsuleGuard(file.value);
  if (!guard.ok) return check('CAPSULE_UNVERIFIABLE', `BLOCKED: CAPSULE_UNVERIFIABLE: ${guard.error} (on ${snapshot.descriptor.destinationBranch}).`, headSha);

  const harness = harnessFilesOf(record);
  // An accepted risk is attested by Brain for exactly this commit and re-verified by the merge check.
  const waived = record.state === 'RISK_ACCEPTED';
  if (harness === null && !waived) {
    return check('CAPSULE_UNVERIFIABLE', 'BLOCKED: CAPSULE_UNVERIFIABLE: the diff is too large to tell whether it changes the capsule harness.', headSha, {
      capsules: rowsOf(guard.value, 'NOT_RUN', 'not judged'),
    });
  }
  if (harness !== null && harness.length > 0 && !waived) {
    return check(
      'CAPSULE_HARNESS_CHANGED',
      `BLOCKED: CAPSULE_HARNESS_CHANGED: this pull request changes ${harness.join(', ')}, which decides what the capsule run checks, so its result cannot be trusted. ` +
        'Land harness changes in their own pull request, reviewed by a person.',
      headSha,
      { capsules: rowsOf(guard.value, 'NOT_RUN', 'not trusted on this commit'), harnessFiles: harness },
    );
  }

  const runs = await port.runsAt(repo, headSha);
  if (!runs.ok) return check('CAPSULE_UNVERIFIABLE', `BLOCKED: CAPSULE_UNVERIFIABLE: ${unreadable('Pipelines for this commit', runs.error)}`, headSha, { capsules: rowsOf(guard.value, 'NOT_RUN', 'unknown') });
  for (const run of runs.value.filter((candidate) => sameCommit(candidate.commit, headSha)).slice(0, MAX_RUNS_INSPECTED)) {
    const steps = await port.steps(repo, run.uuid);
    if (!steps.ok) return check('CAPSULE_UNVERIFIABLE', `BLOCKED: CAPSULE_UNVERIFIABLE: ${unreadable(`pipeline #${run.buildNumber}`, steps.error)}`, headSha, { capsules: rowsOf(guard.value, 'NOT_RUN', 'unknown') });
    const step = steps.value.find((candidate) => candidate.name === CAPSULE_STEP_NAME);
    if (step === undefined) continue;
    if (step.state !== 'COMPLETED') return judgeRun(guard.value, headSha, run, step, null);
    const log = await port.stepLog(repo, run.uuid, step.uuid);
    if (!log.ok) return check('CAPSULE_UNVERIFIABLE', `BLOCKED: CAPSULE_UNVERIFIABLE: ${unreadable(`the log of pipeline #${run.buildNumber}`, log.error)}`, headSha, { capsules: rowsOf(guard.value, 'NOT_RUN', 'unknown') });
    return judgeRun(guard.value, headSha, run, step, log.value);
  }
  return check(
    'CAPSULE_RUN_PENDING',
    `Capsules have not run on ${short(headSha)} yet. Pipelines runs them on every push; to run them now, start the custom pipeline "${CAPSULE_PIPELINE}" on this commit.`,
    headSha,
    { capsules: rowsOf(guard.value, 'NOT_RUN', 'waiting for a run on this commit') },
  );
}

// ---------------------------------------------------------------------------
// Combining with Ripple's own outcome
// ---------------------------------------------------------------------------

export interface CombinableOutcome {
  readonly status: CapsuleCheckStatus;
  readonly message: string;
}

/**
 * Both gates must let the commit through. INELIGIBLE on one side defers to the other. The failing
 * side speaks first, so the message names what is blocking.
 */
export function combineOutcomes<T extends CombinableOutcome>(ripple: T, capsules: CapsuleCheck): T {
  if (capsules.status === 'INELIGIBLE') return ripple;
  const status: CapsuleCheckStatus =
    ripple.status === 'FAILED' || capsules.status === 'FAILED' ? 'FAILED' : ripple.status === 'PASSED' || capsules.status === 'PASSED' ? 'PASSED' : 'INELIGIBLE';
  const rippleFirst = ripple.status === 'FAILED' && capsules.status !== 'FAILED';
  const rippleText = `Blast radius: ${ripple.message}`;
  const message = rippleFirst ? `${rippleText} | Capsules: ${capsules.message}` : `Capsules: ${capsules.message} | ${rippleText}`;
  return { ...ripple, status, message };
}
