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
  type IsoTimestamp,
} from '@ripple/contracts';
import { impactOf, readDiff } from './impact.ts';
import { RIPPLE_CONFIG_RULE, summaryOf } from './noise-gate.ts';
import type { BitbucketError, GateDeps } from './ports.ts';
import { resolveServiceDeclaration } from './ripple-yml.ts';
import { sealAudit, type UnsealedAuditEvent } from './seals.ts';
import { EMPTY_DIFF, applyVerdict, awaitsVerdict, failed, hasVerdict, invalidatedBy, noRippleConfig, noSensitiveSurface, pending } from './state.ts';
import {
  MAX_ANALYSIS_ATTEMPTS,
  PENDING_STALE_MS,
  SLOW_RETRY_MS,
  type AnalysisPendingRecord,
  type GateRecord,
  type PullRequestSnapshot,
  type PrPointer,
  type RiskExceptionRecord,
  type SignoffRecord,
} from './types.ts';

/** Log prefix matching Brain's `PR <id> @ <sha>` so the two apps' lines can be read together. */
export function logLabel(key: AnalysisKey): string {
  return `PR ${key.prId} @ ${key.headSha}`;
}

/** Another caller (hook or merge check) won the dispatch claim and owns the Brain request. */
interface AlreadyDispatched {
  readonly alreadyDispatched: AnalysisPendingRecord;
}

export { MAX_DIFF_CHARS } from './impact.ts';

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

/**
 * Writes one sealed audit event, keyed to the paired key. `as` fixes its identity: an event that
 * records a stored decision can then be written again, by whoever next meets the decision, without
 * there being two.
 */
export async function appendAudit(deps: GateDeps, key: AnalysisKey, event: AuditInput, as: { readonly id: string; readonly at: IsoTimestamp } = { id: deps.newId(), at: isoNow(deps.now()) }): Promise<void> {
  const { headSha, ...pr } = key;
  const unsealed = { ...event, ...as, pr, headSha } as UnsealedAuditEvent;
  await deps.store.appendAudit(sealAudit(unsealed, deps.signingKey));
}

/**
 * Puts a decision that counts on record, under an identity of its own, so that repeating it repairs a
 * log that lacks it and changes one that has it in nothing.
 */
export const auditSignoff = (deps: GateDeps, key: AnalysisKey, signoff: SignoffRecord): Promise<void> =>
  appendAudit(deps, key, { type: 'SIGNOFF_RECORDED', signoff }, { id: signoff.attestation.mac, at: signoff.signedAt });
export const auditException = (deps: GateDeps, key: AnalysisKey, exception: RiskExceptionRecord): Promise<void> =>
  appendAudit(deps, key, { type: 'RISK_ACCEPTED', exception }, { id: exception.attestation.mac, at: exception.acceptedAt });

/** Every decision this commit stands on. */
export async function auditDecisions(deps: GateDeps, record: GateRecord): Promise<void> {
  if (!hasVerdict(record)) return;
  await Promise.all(record.signoffs.map((signoff) => auditSignoff(deps, record.key, signoff)));
  if (record.state === 'RISK_ACCEPTED') await auditException(deps, record.key, record.exception);
}

function needsDispatch(record: GateRecord, now: Date): boolean {
  if (record.state === 'ANALYSIS_PENDING') {
    return now.getTime() - Date.parse(record.requestedAt) > (record.attempts < MAX_ANALYSIS_ATTEMPTS ? PENDING_STALE_MS : SLOW_RETRY_MS);
  }
  if (record.state === 'ANALYSIS_FAILED') {
    return record.failure.retryable && (record.attempts < MAX_ANALYSIS_ATTEMPTS || now.getTime() - Date.parse(record.failure.failedAt) > SLOW_RETRY_MS);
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

/** `pointer` is the one the caller's decision was based on: a newer one may be newer knowledge, and stays. */
async function supersedeIfHeadMoved(deps: GateDeps, key: AnalysisKey, pointer: PrPointer | null): Promise<void> {
  const { headSha, ...pr } = key;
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

  const reading = readDiff(diffText.value);
  const { files, builtin, truncated: oversized } = reading;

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

  const { findings, diff, affected, touched } = impactOf(reading, service.rules);
  await appendAudit(deps, key, { type: 'CLASSIFIED', sensitive: findings.length > 0, findingCount: findings.length });
  const hits = [...new Set(findings.map((finding) => `${finding.ruleId} (${finding.filePath})`))];
  console.log(
    `classified ${logLabel(key)}: ${findings.length} finding(s)` +
      (hits.length > 0 ? `: ${hits.join(', ')}` : '') +
      (oversized ? ' [diff truncated]' : ''),
  );

  // Blast radius is zero by construction: nothing sensitive was touched.
  if (findings.length === 0) return noSensitiveSurface(key, at());

  const approvals = Object.fromEntries(affected.filter((rule) => rule.approvals > 1).map((rule) => [rule.spaceKey, rule.approvals]));
  const declaration: ServiceDeclaration = {
    id: service.id,
    spaceKey: service.spaceKey,
    downstream: affected.map((rule) => rule.spaceKey),
    ...(Object.keys(approvals).length > 0 ? { approvals } : {}),
    ...(Object.keys(touched).length > 0 ? { touched } : {}),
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

  // All that reading took a while: a verdict may have arrived, and people signed. That stands.
  const meanwhile = await deps.store.getRecord(key);
  if (meanwhile !== null && !awaitsVerdict(meanwhile)) return { alreadyDispatched: waiting };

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

export const retargetedMessage = (bound: string, target: string): string =>
  `This commit was analysed for merging into ${bound}, but the pull request now targets ${target}. Push a new commit to analyse it again.`;

export async function evaluateHead(deps: GateDeps, pr: PrRef, again = false): Promise<IntakeOutcome> {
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
  const pointer = await deps.store.getPointer(snapshot.ref);
  if (pointer !== null && pointer.headSha !== key.headSha && !again) {
    // Either a push, or this read is older than one somebody else has already seen. Looking again
    // keeps a slow caller from pointing the pull request back at a commit it has left.
    const latest = await deps.bitbucket.getPullRequest(pr);
    if (!latest.ok) return { kind: 'BITBUCKET_UNAVAILABLE', error: latest.error };
    if (latest.value.headSha !== key.headSha) return evaluateHead(deps, pr, true);
  }
  await supersedeIfHeadMoved(deps, key, pointer);

  // Diff and declaration both depend on the destination, so a decision never carries over to
  // another branch. Brain caches by head too: only a new commit gets a fresh analysis.
  const target = snapshot.descriptor.destinationBranch;
  const bound = await deps.store.bindDestination(key, target);
  if (bound !== target) {
    return { kind: 'RETARGETED', snapshot, message: retargetedMessage(bound, target) };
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

  // A verdict push may have landed while we were waiting on Brain, even if Brain's answer then got
  // lost. Whatever this call came to: never overwrite a decision.
  const latest = await deps.store.getRecord(key);
  if (latest !== null && !awaitsVerdict(latest)) {
    return { kind: 'EVALUATED', snapshot, record: latest };
  }
  await deps.store.putRecord(record);
  return { kind: 'EVALUATED', snapshot, record };
}
