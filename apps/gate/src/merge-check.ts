/**
 * Merge check evaluator. The decision is a pure function of the GateRecord for the current
 * head SHA, the paired key and the rosters Brain resolved. No LLM output is read. A head with no
 * record yet (or a stale or retryable one) is evaluated first, which can send Brain an analysis
 * request; a decided head makes no such call.
 *
 *   PASSED      the gate applied and is satisfied
 *   FAILED      the gate applies and is not satisfied (or its state cannot be established)
 *   INELIGIBLE  the gate does not apply to this pull request; merging is not blocked
 *
 * RIPPLE-V3 / V8: a record that would pass on the strength of sign-offs is not taken on trust. Every
 * counted signer is re-checked against their space's live roster in Brain at the moment the check
 * runs (`decideLive`). A signer who has left is SIGNER_REVOKED; an answer Gate cannot get or cannot
 * trust blocks too. The outcome is still a pure function of what was read: the record, the keys and
 * Brain's sealed answer (`liveRosterFailure`).
 *
 * Reprobase capsules (capsule-gate.ts) are a second check on the same head: once a branch pins a
 * capsule, the commit must also pass it on its own Pipelines run. Both must let the commit through.
 */
import { randomUUID } from 'node:crypto';
import {
  CONTRACT_VERSION,
  analysisKeyString,
  err,
  errorMessage,
  rosterCheckAttested,
  verdictAttested,
  type AnalysisKey,
  type CallError,
  type Result,
  type RosterCheckResponse,
  type RosterCheckSigner,
  type SigningKey,
} from '@ripple/contracts';
import { combineOutcomes, evaluateCapsules, type CapsuleCheck } from './capsule-gate.ts';
import { appendAudit, auditDecisions, evaluateHead } from './intake.ts';
import { prRefFromEvent } from './pr-hook.ts';
import { signoffAttested, exceptionAttested } from './seals.ts';
import type { GateDeps } from './ports.ts';
import { approvalsOf, outstandingSpaceKeys, satisfied, signerUnauthorized } from './state.ts';
import type { GateRecord, GateState, MergeCheckEvent, MergeCheckResponse, PullRequestSnapshot, SignoffRecord } from './types.ts';

export type MergeCheckStatus = 'PASSED' | 'FAILED' | 'INELIGIBLE';

export const CHECK_STATUS = {
  NO_SENSITIVE_SURFACE: 'INELIGIBLE',
  NOT_IN_CATALOG: 'INELIGIBLE',
  ANALYSIS_PENDING: 'FAILED',
  ANALYSIS_FAILED: 'FAILED',
  SIGNOFF_REQUIRED: 'FAILED',
  CLEARED: 'PASSED',
  RISK_ACCEPTED: 'PASSED',
} as const satisfies Record<GateState, MergeCheckStatus>;

export interface MergeCheckOutcome {
  readonly status: MergeCheckStatus;
  /** null when no record could be established (malformed event, Bitbucket down, PR not open, not paired). */
  readonly state: GateState | null;
  readonly message: string;
  /** Reprobase capsules for this head; absent where no record could be established. */
  readonly capsules?: CapsuleCheck;
}

type Pending = Extract<GateRecord, { state: 'SIGNOFF_REQUIRED' }>;

/** Spaces still short of their approvals, labelled with the owners Brain resolved. */
export function outstandingSpaces(record: Pending): string[] {
  return record.verdict.signoffRequirements
    .filter((requirement) => record.signoffs.filter((signoff) => signoff.spaceKey === requirement.spaceKey).length < approvalsOf(requirement))
    .map((requirement) => {
      const owners = requirement.ownership.teams.map((team) => team.displayName).join(' / ') || requirement.ownership.lead?.displayName;
      const label = owners === undefined ? requirement.spaceKey : `${requirement.spaceKey} (${owners})`;
      const approvals = approvalsOf(requirement);
      if (approvals === 1) return label;
      const signed = record.signoffs.filter((signoff) => signoff.spaceKey === requirement.spaceKey).length;
      return `${label} [${signed} of ${approvals}]`;
    });
}

/**
 * Re-verifies everything the record counts. Sign-offs and the accepted risk are checked against
 * the attestation Brain made for them, every signer against the roster the verdict attests for
 * their space, and a CLEARED record must still match its approval counts.
 * Returns the reason to block, or null when the record is what it claims to be.
 */
export function integrityFailure(record: GateRecord, keys: readonly SigningKey[], live: AnalysisKey): string | null {
  // A genuine record of another commit, moved under this one's storage key, proves nothing about it.
  const about = ['verdict' in record ? record.verdict.key : record.key, record.key];
  if (about.some((key) => analysisKeyString(key) !== analysisKeyString(live))) {
    return 'BLOCKED: ATTESTATION_INVALID: the stored record for this commit is about a different one. Push a new commit to analyse it again.';
  }
  const key: AnalysisKey = record.key;
  if ('verdict' in record) {
    if (!verdictAttested(record.verdict, keys)) {
      return 'BLOCKED: ATTESTATION_INVALID: the stored analysis for this commit is not the one Jira sent under the current pairing. Push a new commit to analyse it again.';
    }
    const bad = record.signoffs.find((signoff) => !signoffAttested(key, signoff, keys));
    if (bad !== undefined) {
      return `BLOCKED: ATTESTATION_INVALID: the sign-off for ${bad.spaceKey} does not match the decision Ripple recorded for this commit.`;
    }
    // RIPPLE-V5: each counted signer must also hold authority over their space under the attested verdict.
    for (const signoff of record.signoffs) {
      const unauthorized = signerUnauthorized(record.verdict, signoff);
      if (unauthorized !== null) return `BLOCKED: ATTESTATION_SIGNER_UNAUTHORIZED: ${unauthorized}. That sign-off does not count.`;
    }
  }
  if (record.state === 'CLEARED' && !satisfied(record.verdict, record.signoffs)) {
    return 'BLOCKED: ATTESTATION_INVALID: the stored sign-offs for this commit do not match the approvals its verdict requires.';
  }
  if (record.state === 'RISK_ACCEPTED' && !exceptionAttested(key, record.exception, keys)) {
    return 'BLOCKED: ATTESTATION_INVALID: the accepted risk for this commit does not match the decision Ripple recorded.';
  }
  return null;
}

/** Pure: stored record + paired keys -> outcome. */
export function decide(record: GateRecord, keys: readonly SigningKey[], live: AnalysisKey): MergeCheckOutcome {
  const status = CHECK_STATUS[record.state];
  const of = (message: string): MergeCheckOutcome => ({ status, state: record.state, message });
  const tampered = integrityFailure(record, keys, live);
  if (tampered !== null) return { status: 'FAILED', state: record.state, message: tampered };

  switch (record.state) {
    case 'NO_SENSITIVE_SURFACE':
      return of('No cross-cutting surface touched; Ripple does not apply to this pull request.');
    case 'NOT_IN_CATALOG':
      return of('This repository has no ripple.yml, so no blast radius can be computed. Add one to bring it under the gate.');
    case 'ANALYSIS_PENDING':
      return of('Blast-radius analysis for the current commit is in progress. Re-run this check shortly.');
    case 'ANALYSIS_FAILED':
      return of(`Blast-radius analysis failed (${record.failure.code}): ${record.failure.message}`);
    case 'SIGNOFF_REQUIRED': {
      // A space whose owners could not be verified has nobody who may sign for it, so say so first.
      const outstanding = new Set(outstandingSpaceKeys(record));
      const unverifiable = record.verdict.signoffRequirements
        .filter((requirement) => outstanding.has(requirement.spaceKey) && requirement.roster.status === 'DEGRADED')
        .map((requirement) => requirement.spaceKey);
      if (unverifiable.length > 0) {
        return of(
          `BLOCKED: UNVERIFIABLE_DOWNSTREAM_OWNER: ownership of ${unverifiable.join(', ')} could not be verified, so nobody can sign for it. ` +
            `Sign-off required from: ${outstandingSpaces(record).join(', ')}. A risk override can still release this commit.`,
        );
      }
      return of(
        `Sign-off required from: ${outstandingSpaces(record).join(', ')}. Alternatively, request a risk override in the Ripple panel; a risk officer must approve it.`,
      );
    }
    case 'CLEARED':
      return of(
        record.verdict.signoffRequirements.length === 0
          ? 'Sensitive surface touched, but no downstream owner requires sign-off.'
          : 'Every downstream space has signed off on this commit.',
      );
    case 'RISK_ACCEPTED':
      return of(`Risk accepted by ${record.exception.acceptedBy.displayName}; tracked in ${record.exception.ticket.issueKey}.`);
  }
}

/**
 * The sign-offs a record passes on, which the live roster must still back. Only CLEARED passes on
 * sign-offs: an accepted risk passes on the risk officer's decision, and every other state either
 * fails already or needs no sign-off.
 */
export function signoffsToRecheck(record: GateRecord): readonly SignoffRecord[] {
  return record.state === 'CLEARED' ? record.signoffs : [];
}

const signerId = (spaceKey: string, accountId: string): string => `${spaceKey}\n${accountId}`;

function describeCallError(error: CallError): string {
  switch (error.kind) {
    case 'UNREACHABLE':
      return `Jira could not be reached: ${error.message}`;
    case 'REJECTED':
      return `Jira refused the check (${error.code ?? `HTTP ${error.status}`}): ${error.message}`;
    case 'MALFORMED_RESPONSE':
      return `Jira's answer could not be read: ${error.message}`;
  }
}

function listed(signoffs: readonly SignoffRecord[]): string {
  return signoffs.map((signoff) => `${signoff.signer.displayName} (${signoff.spaceKey})`).join(', ');
}

/**
 * Pure: why Brain's live roster answer blocks the merge, or null when every counted signer is still
 * a member. Fails closed on everything else: no answer, an answer not sealed under the paired key,
 * an answer to another request or another commit, a signer it leaves out, or one it cannot verify.
 */
export function liveRosterFailure(
  signoffs: readonly SignoffRecord[],
  nonce: string,
  answer: Result<RosterCheckResponse, CallError>,
  keys: readonly SigningKey[],
  live: AnalysisKey,
): string | null {
  if (signoffs.length === 0) return null;
  if (!answer.ok) {
    return `BLOCKED: LIVE_ROSTER_UNAVAILABLE: Ripple could not confirm that ${listed(signoffs)} still own what they signed for, so the merge stays blocked. ${describeCallError(answer.error)}. Re-run this check once Jira is reachable.`;
  }
  const response = answer.value;
  if (!rosterCheckAttested(response, keys) || response.nonce !== nonce || analysisKeyString(response.key) !== analysisKeyString(live)) {
    return 'BLOCKED: ATTESTATION_INVALID: the live roster answer is not one the paired Jira app gave for this commit and this check. Re-run this check.';
  }
  const status = new Map(response.results.map((result) => [signerId(result.spaceKey, result.accountId), result.status]));
  const of = (signoff: SignoffRecord) => status.get(signerId(signoff.spaceKey, signoff.signer.accountId));
  const revoked = signoffs.filter((signoff) => of(signoff) === 'REVOKED');
  if (revoked.length > 0) {
    return (
      `BLOCKED: SIGNER_REVOKED: ${listed(revoked)} signed off on this commit but ${revoked.length === 1 ? 'is' : 'are'} no longer on the owner roster of that space, ` +
      'so the sign-off no longer counts. Push a new commit so that current owners can sign it.'
    );
  }
  // A signer the answer leaves out is as unknown as one it could not verify.
  const unverified = signoffs.filter((signoff) => of(signoff) !== 'MEMBER');
  if (unverified.length > 0) {
    return `BLOCKED: UNVERIFIABLE_DOWNSTREAM_OWNER: the live owner roster could not be verified for ${listed(unverified)}, so ${unverified.length === 1 ? 'that sign-off' : 'those sign-offs'} cannot count right now. Re-run this check shortly.`;
  }
  return null;
}

/**
 * `decide`, then, for a record that would pass on sign-offs, Brain's live roster for every counted
 * signer (RIPPLE-V3 / V8). Never more permissive than `decide`: it can only turn a pass into a block.
 */
export async function decideLive(deps: GateDeps, record: GateRecord, live: AnalysisKey): Promise<MergeCheckOutcome> {
  const outcome = decide(record, deps.verifyKeys, live);
  if (outcome.status !== 'PASSED') return outcome;
  const signoffs = signoffsToRecheck(record);
  if (signoffs.length === 0) return outcome;

  const seen = new Set<string>();
  const signers: RosterCheckSigner[] = [];
  for (const { spaceKey, signer } of signoffs) {
    const id = signerId(spaceKey, signer.accountId);
    if (!seen.has(id)) signers.push({ spaceKey, accountId: signer.accountId });
    seen.add(id);
  }
  const nonce = randomUUID();
  let answer: Result<RosterCheckResponse, CallError>;
  try {
    answer = await deps.brain.rosterCheck({ v: CONTRACT_VERSION, key: live, nonce, signers });
  } catch (cause) {
    answer = err({ kind: 'UNREACHABLE', message: errorMessage(cause) });
  }
  const failure = liveRosterFailure(signoffs, nonce, answer, deps.verifyKeys, live);
  if (failure === null) return outcome;
  console.warn(`merge check for PR ${live.prId} @ ${live.headSha}: ${failure}`);
  return { status: 'FAILED', state: record.state, message: failure };
}

/** Merge check outcome for a repository with no Gate pairing at all. Never passes. */
export function unpairedOutcome(): MergeCheckOutcome {
  return {
    status: 'FAILED',
    state: null,
    message: 'Ripple is not paired with Jira. A Jira admin generates a connection string in Ripple\'s Jira settings, and a Bitbucket admin pairs it in Ripple\'s Bitbucket settings.',
  };
}

export async function evaluateMergeCheck(deps: GateDeps, event: MergeCheckEvent): Promise<MergeCheckOutcome> {
  const pr = prRefFromEvent(event);
  if (!pr.ok) {
    return { status: 'FAILED', state: null, message: 'Ripple could not identify this pull request from the merge check payload.' };
  }

  const intake = await evaluateHead(deps, pr.value);
  switch (intake.kind) {
    case 'BITBUCKET_UNAVAILABLE':
      // Fail closed: without the head SHA there is no way to know which record applies.
      return { status: 'FAILED', state: null, message: `Ripple could not read this pull request from Bitbucket: ${intake.error.message}` };
    case 'NOT_OPEN':
      return { status: 'INELIGIBLE', state: null, message: 'Pull request is not open.' };
    case 'RETARGETED':
    case 'WRONG_WORKSPACE':
    case 'NOT_PAIRED':
      return { status: 'FAILED', state: null, message: intake.message };
    case 'EVALUATED': {
      const outcome = await withCapsules(deps, intake.snapshot, intake.record, await decideLive(deps, intake.record, { ...intake.snapshot.ref, headSha: intake.snapshot.headSha }));
      // What lets a commit through is on record by then, even if the call that stored it died first.
      if (outcome.status === 'PASSED') await auditDecisions(deps, intake.record);
      await appendAudit(deps, intake.record.key, {
        type: 'MERGE_CHECK_EVALUATED',
        trigger: event.trigger?.type ?? 'unknown',
        state: intake.record.state,
        passed: outcome.status !== 'FAILED',
      });
      return outcome;
    }
  }
}

/**
 * Adds the Reprobase capsule check: both must let the commit through. A capsule check that throws
 * blocks, as every other failure to establish state does.
 */
export async function withCapsules(deps: GateDeps, snapshot: PullRequestSnapshot, record: GateRecord, ripple: MergeCheckOutcome): Promise<MergeCheckOutcome> {
  let capsules: CapsuleCheck;
  try {
    capsules = await evaluateCapsules(deps.capsules, snapshot, record);
  } catch (cause) {
    capsules = {
      state: 'CAPSULE_UNVERIFIABLE',
      status: 'FAILED',
      message: `BLOCKED: CAPSULE_UNVERIFIABLE: Gate could not establish the capsule result: ${errorMessage(cause)}`,
      headSha: snapshot.headSha,
      capsules: [],
      run: null,
      harnessFiles: [],
    };
  }
  return { ...combineOutcomes(ripple, capsules), capsules };
}

/** Forge only understands success / failure: INELIGIBLE does not block the merge. */
export function toMergeCheckResponse(outcome: MergeCheckOutcome): MergeCheckResponse {
  return { success: outcome.status !== 'FAILED', message: `[${outcome.status}] ${outcome.message}` };
}
