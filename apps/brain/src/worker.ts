/**
 * Queue consumer: runs one analysis end to end and pushes the verdict to Gate.
 *
 * Every failure becomes a typed FAILED verdict that is stored and pushed, so Gate always
 * learns the outcome. Gate fails closed on FAILED; nothing here can produce a pass by accident.
 */
import {
  CONTRACT_VERSION,
  attestVerdict,
  decodeValue,
  errorMessage,
  isoNow,
  stableJson,
  verdictSchema,
  type AnalysisErrorCode,
  type AnalysisKey,
  type AnalyzeRequest,
  type CompleteVerdict,
  type ImpactedSpace,
  type RosterMember,
  type SignoffRequirement,
  type SpaceKey,
  type Verdict,
} from '@ripple/contracts';
import { openConsentTasks } from './consent.ts';
import { generateNarrative } from './narrative.ts';
import { resolveOwnership } from './ownership.ts';
import type { BrainDeps, DirectoryError, JiraSpace } from './ports.ts';

export type WorkerOutcome =
  | { readonly kind: 'DONE'; readonly verdict: Verdict; readonly pushed: boolean }
  | { readonly kind: 'SKIPPED'; readonly reason: 'NO_SUCH_ANALYSIS' | 'ALREADY_COMPLETE' };

type Failure = { code: AnalysisErrorCode; message: string; retryable: boolean };

function directoryFailure(error: DirectoryError): Failure {
  switch (error.kind) {
    case 'FORBIDDEN':
      return { code: 'JIRA_FORBIDDEN', message: error.message, retryable: false };
    case 'UNAVAILABLE':
      return { code: 'JIRA_UNAVAILABLE', message: error.message, retryable: true };
    case 'MALFORMED':
      return { code: 'INTERNAL', message: error.message, retryable: false };
  }
}

/** For `ripple_simulate_impact` only. Nothing that authorises anyone reads it, so failing to write it is harmless. */
async function rememberRoster(deps: BrainDeps, spaceKey: SpaceKey, members: readonly RosterMember[]): Promise<void> {
  try {
    await deps.store.putRosterEstimate({ v: CONTRACT_VERSION, spaceKey, members, resolvedAt: isoNow(deps.now()) });
  } catch (cause) {
    console.warn(`roster estimate for ${spaceKey} not stored: ${errorMessage(cause)}`);
  }
}

async function analyse(deps: BrainDeps, request: AnalyzeRequest): Promise<Verdict> {
  const base = () => ({ v: CONTRACT_VERSION, key: request.key, analyzedAt: isoNow(deps.now()) });
  const failed = (error: Failure): Verdict => ({ ...base(), status: 'FAILED', error });

  /** A declared space that Jira does not know is a configuration error and blocks the merge. */
  const lookup = async (key: SpaceKey, role: string): Promise<JiraSpace | Failure> => {
    const space = await deps.spaces.getSpace(key);
    if (!space.ok) return directoryFailure(space.error);
    return space.value ?? { code: 'UNKNOWN_SPACE', message: `ripple.yml ${role} space ${key} does not exist in Jira`, retryable: false };
  };

  const serviceSpace = await lookup(request.service.spaceKey, 'service');
  if ('code' in serviceSpace) return failed(serviceSpace);

  // Blast radius = the declared downstream spaces. Ownership is resolved per space.
  const impacted: ImpactedSpace[] = [];
  const signoffRequirements: SignoffRequirement[] = [];
  for (const key of request.service.downstream) {
    const space = await lookup(key, 'downstream');
    if ('code' in space) return failed(space);
    const { ownership, roster } = await resolveOwnership(deps.graph, space);
    if (roster.status === 'VERIFIED') await rememberRoster(deps, key, roster.members);
    impacted.push({ spaceKey: key, name: space.name, ownership });
    // Only a space that needs more than one signer carries the count; one is the default.
    const approvals = request.service.approvals?.[key];
    signoffRequirements.push({ spaceKey: key, spaceName: space.name, ownership, roster, ...(approvals !== undefined && approvals > 1 ? { approvals } : {}) });
  }

  // Everything that decides the gate is fixed before the model is asked anything.
  const narrative = await generateNarrative(deps.model, {
    diff: request.diff,
    service: request.service,
    serviceSpaceName: serviceSpace.name,
    impacted,
  });

  return { ...base(), status: 'COMPLETE', service: request.service, impacted, signoffRequirements, narrative };
}

/** What Forge takes for one value, less a margin. */
const MAX_STORED_BYTES = 235 * 1024;

/** Stores how the analysis ended; null if it has ended before. What is stored here is what Gate gets. */
async function store(deps: BrainDeps, { key, pullRequest, diff, repo }: AnalyzeRequest, verdict: Verdict): Promise<Verdict | null> {
  const record = { state: 'COMPLETE' as const, v: CONTRACT_VERSION, key, pullRequest, diff, repo, updatedAt: isoNow(deps.now()) };
  let ended = verdict;
  if (ended.status === 'COMPLETE' && !decodeValue(verdictSchema, ended).ok) {
    const fallback: CompleteVerdict = { ...ended, narrative: { status: 'UNAVAILABLE', reason: 'VALIDATION_REJECTED' } };
    if (decodeValue(verdictSchema, fallback).ok) {
      console.warn(`analysis of PR ${key.prId} @ ${key.headSha}: verdict failed schema check; falling back to UNAVAILABLE narrative`);
      ended = fallback;
    } else {
      ended = {
        v: CONTRACT_VERSION,
        key,
        analyzedAt: ended.analyzedAt,
        status: 'FAILED',
        error: { code: 'INTERNAL', message: 'The analysis verdict did not match the wire contract.', retryable: false },
      };
    }
  }
  if (ended.status === 'COMPLETE') {
    try {
      const finished = await deps.store.finishAnalysis({ ...record, verdict: ended });
      return stableJson(finished.verdict) === stableJson(ended) ? ended : null;
    } catch (cause) {
      console.error(`analysis of PR ${key.prId} @ ${key.headSha} could not be stored: ${errorMessage(cause)}`);
      // Trying again helps unless it is the size, and Gate has to learn which of the two it is.
      const tooLarge = Buffer.byteLength(JSON.stringify({ ...record, verdict: ended })) > MAX_STORED_BYTES;
      const error = tooLarge
        ? { code: 'INTERNAL' as const, message: 'The analysis is too large to be stored: too many downstream spaces with too many members.', retryable: false }
        : { code: 'INTERNAL' as const, message: 'The analysis could not be stored.', retryable: true };
      ended = { v: CONTRACT_VERSION, key, analyzedAt: ended.analyzedAt, status: 'FAILED', error };
    }
  }
  const known = await deps.store.getAnalysis(key);
  if (known?.state === 'COMPLETE' && known.verdict.status === 'COMPLETE') return null;
  // Once, and never again after the push: from then on Gate may have asked for another attempt.
  await deps.store.putAnalysis({ ...record, verdict: ended });
  return ended;
}

export async function runAnalysisJob(deps: BrainDeps, key: AnalysisKey): Promise<WorkerOutcome> {
  const record = await deps.store.getAnalysis(key);
  if (record === null) return { kind: 'SKIPPED', reason: 'NO_SUCH_ANALYSIS' };
  // Queue redelivery: the work is already done.
  if (record.state === 'COMPLETE') return { kind: 'SKIPPED', reason: 'ALREADY_COMPLETE' };

  await deps.store.putAnalysis({ ...record, state: 'RUNNING', updatedAt: isoNow(deps.now()) });

  let verdict: Verdict;
  try {
    verdict = await analyse(deps, record.request);
  } catch (cause) {
    console.error('analysis crashed', cause instanceof Error ? cause.message : String(cause));
    verdict = {
      v: CONTRACT_VERSION,
      key,
      analyzedAt: isoNow(deps.now()),
      status: 'FAILED',
      error: { code: 'INTERNAL', message: 'analysis failed unexpectedly', retryable: true },
    };
  }

  const stored = await store(deps, record.request, verdict);
  // Redelivered or requested again meanwhile: the first answer is the one Gate has, so it stands.
  if (stored === null) return { kind: 'SKIPPED', reason: 'ALREADY_COMPLETE' };
  verdict = stored;

  // If the push is lost, Gate re-requests the analysis and receives this verdict inline.
  const pushed = await deps.gate.pushVerdict(deps.signingKey === null ? verdict : attestVerdict(verdict, deps.signingKey));
  if (!pushed.ok) {
    console.error(`verdict push failed (${pushed.error.kind}): ${pushed.error.message}`);
    if (verdict.status === 'COMPLETE') await openConsentTasks(deps, key, verdict, record.request.pullRequest);
    return { kind: 'DONE', verdict, pushed: false };
  }
  if (verdict.status === 'COMPLETE') await openConsentTasks(deps, key, verdict, record.request.pullRequest);
  return { kind: 'DONE', verdict, pushed: true };
}
