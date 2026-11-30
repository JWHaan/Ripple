/**
 * The single evaluation pipeline for a pull request head. Both the PR event hook and the
 * merge check call it, so a delayed or lost trigger can never leave a commit unclassified.
 *
 *   classify       deterministic detectors D0-D6 over the diff
 *   declaration    read ripple.yml (always, so a declared path can make a PR sensitive)
 *   declared paths one R1 finding per file that touches a declared path
 *   affected       which declared spaces this change reaches
 *   dispatch       one analysis request to Brain, with the contributors for exclusion
 *
 * Idempotent on {workspaceUuid, repoUuid, prId, headSha}: a head that already has a decision
 * is returned from storage without any further Bitbucket or Brain traffic.
 */
import {
  CONTRACT_VERSION,
  analysisKeyString,
  isoNow,
  verdictAttested,
  type AnalysisKey,
  type AnalyzeRequest,
  type CallError,
  type DiffSummary,
  type PrRef,
  type ServiceDeclaration,
  type SurfaceFinding,
} from '@ripple/contracts';
import { globMatches } from './glob.ts';
import { detectFindings, parseUnifiedDiff, RIPPLE_CONFIG_RULE, sortFindings, summaryOf, UNREAD_DIFF_RULE, type FileChange } from './noise-gate.ts';
import type { BitbucketError, GateDeps } from './ports.ts';
import { resolveServiceDeclaration, type DownstreamRule } from './ripple-yml.ts';
import { sealAudit, type UnsealedAuditEvent } from './seals.ts';
import { EMPTY_DIFF, applyVerdict, failed, invalidatedBy, noRippleConfig, noSensitiveSurface, pending } from './state.ts';
import {
  MAX_ANALYSIS_ATTEMPTS,
  PENDING_STALE_MS,
  type AnalysisPendingRecord,
  type GateRecord,
  type PullRequestSnapshot,
} from './types.ts';

/** Log prefix matching Brain's `PR <id> @ <sha>` so the two apps' lines can be read together. */
export function logLabel(key: AnalysisKey): string {
  return `PR ${key.prId} @ ${key.headSha}`;
}

/** Rule id of the finding a touched declared path adds. */
export const DECLARED_PATH_RULE = 'R1.declared-path';

/** Another caller (hook or merge check) won the dispatch claim and owns the Brain request. */
interface AlreadyDispatched {
  readonly alreadyDispatched: AnalysisPendingRecord;
}

/** Diffs larger than this are classified on their first N characters and marked truncated. */
export const MAX_DIFF_CHARS = 2_000_000;

export type IntakeOutcome =
  | { readonly kind: 'EVALUATED'; readonly snapshot: PullRequestSnapshot; readonly record: GateRecord }
  | { readonly kind: 'NOT_OPEN'; readonly snapshot: PullRequestSnapshot }
  /** The PR now targets another branch than the one this head was analysed against. */
  | { readonly kind: 'RETARGETED'; readonly snapshot: PullRequestSnapshot; readonly message: string }
  /** The invocation names a workspace other than the paired one. Nothing is read or written. */
  | { readonly kind: 'WRONG_WORKSPACE'; readonly message: string }
  /** Gate is not ACTIVE. Nothing is read or written. */
  | { readonly kind: 'NOT_PAIRED'; readonly message: string }
  | { readonly kind: 'BITBUCKET_UNAVAILABLE'; readonly error: BitbucketError };

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;
type AuditInput = DistributiveOmit<UnsealedAuditEvent, 'id' | 'pr' | 'headSha' | 'at'>;

/** Writes one sealed audit event, keyed to the paired key. */
export async function appendAudit(deps: GateDeps, key: AnalysisKey, event: AuditInput): Promise<void> {
  const { headSha, ...pr } = key;
  const unsealed = { ...event, id: deps.newId(), pr, headSha, at: isoNow(deps.now()) } as UnsealedAuditEvent;
  await deps.store.appendAudit(sealAudit(unsealed, deps.signingKey));
}

function needsDispatch(record: GateRecord, now: Date): boolean {
  if (record.state === 'ANALYSIS_PENDING') {
    return record.attempts < MAX_ANALYSIS_ATTEMPTS && now.getTime() - Date.parse(record.requestedAt) > PENDING_STALE_MS;
  }
  if (record.state === 'ANALYSIS_FAILED') {
    return record.failure.retryable && record.attempts < MAX_ANALYSIS_ATTEMPTS;
  }
  return false;
}

function brainFailure(error: CallError): { code: 'BRAIN_UNREACHABLE' | 'BRAIN_REJECTED'; message: string; retryable: boolean } {
  if (error.kind === 'REJECTED') {
    // 4xx means Brain understood and refused the request; resending the same bytes cannot help.
    return { code: 'BRAIN_REJECTED', message: error.message, retryable: error.status >= 500 };
  }
  return { code: 'BRAIN_UNREACHABLE', message: error.message, retryable: true };
}

/** Both old and new names of every changed file: a rename is judged by both, and so is a docs or comment-only change. */
export function touchedPaths(files: readonly FileChange[]): string[] {
  const paths = new Set<string>();
  for (const file of files) {
    if (file.path !== '') paths.add(file.path);
    if (file.previousPath !== undefined && file.previousPath !== '') paths.add(file.previousPath);
  }
  return [...paths];
}

/** One R1 finding per file that touches a declared path of any space that declares paths. */
export function declaredPathFindings(files: readonly FileChange[], rules: readonly DownstreamRule[]): SurfaceFinding[] {
  const scoped = rules.flatMap((rule) => (rule.paths === null ? [] : [{ rule, globs: rule.paths }]));
  const findings: SurfaceFinding[] = [];
  for (const file of files) {
    const names = new Set<string>();
    const paths = [file.path, file.previousPath].filter((path): path is string => path !== undefined && path !== '');
    for (const { rule, globs } of scoped) {
      if (globs.some((glob) => paths.some((path) => globMatches(glob, path)))) names.add(rule.spaceKey);
    }
    if (names.size === 0) continue;
    const moved = file.previousPath !== undefined && file.previousPath !== file.path ? `${file.previousPath} → ` : '';
    findings.push({
      ruleId: DECLARED_PATH_RULE,
      kind: 'DECLARED_PATH',
      method: 'PATH_PATTERN',
      severity: 'HIGH',
      filePath: file.path,
      statement: `Declared path changed: ${moved}${file.path} is in the scope of ${[...names].join(', ')}`,
      excerpt: '',
      breaking: null,
    });
  }
  return findings;
}

/**
 * Which declared spaces this change reaches. `everything` (an unread diff, a ripple.yml edit,
 * or a truncated summary) reaches all of them. Otherwise a space without paths is reached by any
 * built-in finding, and a space with paths by any touched path that matches.
 */
export function affectedRules(rules: readonly DownstreamRule[], files: readonly FileChange[], sensitive: boolean, everything: boolean): DownstreamRule[] {
  if (everything) return [...rules];
  const touched = touchedPaths(files);
  return rules.filter((rule) => {
    const globs = rule.paths;
    if (globs === null) return sensitive;
    return touched.some((path) => globs.some((glob) => globMatches(glob, path)));
  });
}

async function supersedeIfHeadMoved(deps: GateDeps, key: AnalysisKey): Promise<void> {
  const { headSha, ...pr } = key;
  const pointer = await deps.store.getPointer(pr);
  if (pointer?.headSha === headSha) return;
  if (pointer !== null) {
    const old = await deps.store.getRecord({ ...pr, headSha: pointer.headSha });
    const invalidated = invalidatedBy(old);
    await appendAudit(deps, { ...pr, headSha: pointer.headSha }, {
      type: 'HEAD_SUPERSEDED',
      newHeadSha: headSha,
      invalidatedSignoffs: invalidated.signoffs,
      invalidatedException: invalidated.exception,
    });
  }
  await deps.store.setPointer({ pr, headSha, updatedAt: isoNow(deps.now()) });
}

async function analyse(
  deps: GateDeps,
  snapshot: PullRequestSnapshot,
  key: AnalysisKey,
  attempt: number,
): Promise<GateRecord | AlreadyDispatched> {
  const at = () => isoNow(deps.now());
  const fail = (diff: DiffSummary, error: BitbucketError) =>
    failed(key, diff, attempt, { code: 'DIFF_UNAVAILABLE', message: error.message, retryable: error.kind !== 'FORBIDDEN' && error.kind !== 'TOO_MANY_PAGES' }, at());

  const diffText = await deps.bitbucket.getDiff(snapshot);
  if (!diffText.ok) return fail(EMPTY_DIFF, diffText.error);

  const oversized = diffText.value.length > MAX_DIFF_CHARS;
  const files = parseUnifiedDiff(oversized ? diffText.value.slice(0, MAX_DIFF_CHARS) : diffText.value);
  const builtin = detectFindings(files, oversized);

  // The declaration is read for every head. A PR that only touches ripple.yml may repair a broken one.
  const allowRepair = builtin.length > 0 && builtin.every((finding) => finding.ruleId === RIPPLE_CONFIG_RULE);
  const declared = await resolveServiceDeclaration(deps.bitbucket, snapshot, allowRepair);
  if (!declared.ok) {
    if (declared.error.kind === 'BITBUCKET') return fail(summaryOf(files, builtin, oversized), declared.error.error);
    // A broken declaration blocks until fixed; it must not degrade to "not in catalog".
    return failed(key, summaryOf(files, builtin, oversized), attempt, { code: 'INVALID_RIPPLE_CONFIG', message: declared.error.message, retryable: false }, at());
  }

  if (declared.value === null) {
    await appendAudit(deps, key, { type: 'CLASSIFIED', sensitive: builtin.length > 0, findingCount: builtin.length });
    if (builtin.length === 0) return noSensitiveSurface(key, at());
    return noRippleConfig(key, summaryOf(files, builtin, oversized), at());
  }
  const service = declared.value;

  const findings = sortFindings([...builtin, ...declaredPathFindings(files, service.rules)]);
  const diff = summaryOf(files, findings, oversized);
  await appendAudit(deps, key, { type: 'CLASSIFIED', sensitive: findings.length > 0, findingCount: findings.length });
  const hits = [...new Set(findings.map((finding) => `${finding.ruleId} (${finding.filePath})`))];
  console.log(
    `classified ${logLabel(key)}: ${findings.length} finding(s)` +
      (hits.length > 0 ? `: ${hits.join(', ')}` : '') +
      (oversized ? ' [diff truncated]' : ''),
  );

  // Blast radius is zero by construction: nothing sensitive was touched.
  if (findings.length === 0) return noSensitiveSurface(key, at());

  // Computed from the complete findings, never from the capped list, so the cap cannot change who is affected.
  const everything = diff.truncated || findings.some((finding) => finding.ruleId === RIPPLE_CONFIG_RULE || finding.ruleId === UNREAD_DIFF_RULE);
  const affected = affectedRules(service.rules, files, builtin.length > 0, everything);
  const approvals = Object.fromEntries(affected.filter((rule) => rule.approvals > 1).map((rule) => [rule.spaceKey, rule.approvals]));
  const declaration: ServiceDeclaration = {
    id: service.id,
    spaceKey: service.spaceKey,
    downstream: affected.map((rule) => rule.spaceKey),
    ...(Object.keys(approvals).length > 0 ? { approvals } : {}),
    configPath: service.configPath,
    configSource: service.configSource,
  };

  // Brain needs the contributors to exclude them from signing. An incomplete list fails closed.
  const contributors = await deps.bitbucket.getContributors(snapshot);
  if (!contributors.ok) return fail(diff, contributors.error);

  const request: AnalyzeRequest = {
    v: CONTRACT_VERSION,
    key,
    repo: snapshot.repo,
    pullRequest: {
      ...snapshot.descriptor,
      ...(snapshot.authorDisplayName === null ? {} : { authorDisplayName: snapshot.authorDisplayName.slice(0, 300) }),
      coAuthors: { accountIds: [...contributors.value.accountIds], names: [...contributors.value.names] },
    },
    diff,
    service: declaration,
  };

  const waiting = pending(key, diff, attempt, at());
  // The PR hook and the merge check usually evaluate a new head within seconds of each
  // other; only the first to claim this attempt calls Brain.
  if (!(await deps.store.claimDispatch(key, attempt))) {
    console.log(`analysis attempt ${attempt} for ${logLabel(key)} already dispatched by another invocation; not sending again`);
    return { alreadyDispatched: waiting };
  }

  // Persist PENDING before the call so a verdict push that races the response finds a record.
  await deps.store.putRecord(waiting);
  await appendAudit(deps, key, { type: 'ANALYSIS_REQUESTED', attempt });
  console.log(`analysis attempt ${attempt} requested from Brain for ${logLabel(key)}`);

  const response = await deps.brain.analyze(request);
  if (!response.ok) return failed(key, diff, attempt, brainFailure(response.error), at());
  if (response.value.state !== 'COMPLETE') return waiting;
  const received = response.value.verdict;
  // The same conditions a pushed verdict must meet: about this commit, and attested.
  const unproven = received.status === 'COMPLETE' && !verdictAttested(received, deps.verifyKeys);
  if (unproven || analysisKeyString(received.key) !== analysisKeyString(key)) {
    return failed(key, diff, attempt, { code: 'BRAIN_REJECTED', message: 'Jira answered with a verdict that could not be verified', retryable: true }, at());
  }

  await appendAudit(deps, key, { type: 'VERDICT_RECEIVED', status: response.value.verdict.status });
  const decided = applyVerdict(waiting, response.value.verdict, at());
  console.log(`verdict for ${logLabel(key)} (in response): ${waiting.state} -> ${decided.state} (${response.value.verdict.status})`);
  return decided;
}

export async function evaluateHead(deps: GateDeps, pr: PrRef): Promise<IntakeOutcome> {
  if (deps.pairingStatus !== 'ACTIVE') {
    return { kind: 'NOT_PAIRED', message: 'Ripple is not fully paired with Jira yet. Finish pairing in Ripple\'s Bitbucket settings, then run this check again.' };
  }
  if (pr.workspaceUuid !== deps.workspaceUuid) {
    return { kind: 'WRONG_WORKSPACE', message: 'This pull request is in a workspace that this Ripple installation is not paired with.' };
  }

  const fetched = await deps.bitbucket.getPullRequest(pr);
  if (!fetched.ok) return { kind: 'BITBUCKET_UNAVAILABLE', error: fetched.error };
  const snapshot = fetched.value;
  if (snapshot.state !== 'OPEN') return { kind: 'NOT_OPEN', snapshot };

  const key: AnalysisKey = { ...snapshot.ref, headSha: snapshot.headSha };
  await supersedeIfHeadMoved(deps, key);

  // Diff and declaration both depend on the destination, so a decision never carries over to
  // another branch. Brain caches by head too: only a new commit gets a fresh analysis.
  const target = snapshot.descriptor.destinationBranch;
  const bound = await deps.store.bindDestination(key, target);
  if (bound !== target) {
    const message = `This commit was analysed for merging into ${bound}, but the pull request now targets ${target}. Push a new commit to analyse it again.`;
    return { kind: 'RETARGETED', snapshot, message };
  }

  const existing = await deps.store.getRecord(key);
  if (existing !== null && !needsDispatch(existing, deps.now())) {
    return { kind: 'EVALUATED', snapshot, record: existing };
  }

  const attempt = existing !== null && 'attempts' in existing ? existing.attempts + 1 : 1;
  const analysed = await analyse(deps, snapshot, key, attempt);
  if ('alreadyDispatched' in analysed) {
    // The claimant owns the record; report what it has stored so far without writing.
    const latest = await deps.store.getRecord(key);
    return { kind: 'EVALUATED', snapshot, record: latest ?? analysed.alreadyDispatched };
  }
  const record = analysed;

  // A verdict push may have landed while we were waiting on Brain; never overwrite a decision.
  const latest = await deps.store.getRecord(key);
  if (latest !== null && latest.state !== 'ANALYSIS_PENDING' && latest.state !== 'ANALYSIS_FAILED' && record.state === 'ANALYSIS_PENDING') {
    return { kind: 'EVALUATED', snapshot, record: latest };
  }
  await deps.store.putRecord(record);
  return { kind: 'EVALUATED', snapshot, record };
}
