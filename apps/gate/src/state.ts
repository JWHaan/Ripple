/**
 * Pure gate-state transitions. No I/O: every function maps (record, input) -> record,
 * so the whole state machine is unit-testable and deterministic.
 *
 * Sign-offs are read from their own slots (see signoffs.ts) and counted on every read, so the
 * stored `state` is a hint that `withSignoffs` re-derives. The merge check re-verifies them.
 */
import {
  CONTRACT_VERSION,
  type AnalysisKey,
  type CompleteVerdict,
  type Decision,
  type DiffSummary,
  type IsoTimestamp,
  type SpaceKey,
  type SignoffRequirement,
  type Verdict,
} from '@ripple/contracts';
import { countedEntries } from './signoffs.ts';
import type {
  AnalysisFailedRecord,
  NotInCatalogRecord,
  AnalysisPendingRecord,
  GateRecord,
  NoSensitiveSurfaceRecord,
  SignoffRecord,
} from './types.ts';

export const EMPTY_DIFF: DiffSummary = {
  filesChanged: 0,
  linesAdded: 0,
  linesRemoved: 0,
  findings: [],
  truncated: false,
};

export function noSensitiveSurface(key: AnalysisKey, at: IsoTimestamp): NoSensitiveSurfaceRecord {
  return { v: CONTRACT_VERSION, key, state: 'NO_SENSITIVE_SURFACE', createdAt: at, updatedAt: at };
}

export function pending(key: AnalysisKey, diff: DiffSummary, attempts: number, at: IsoTimestamp): AnalysisPendingRecord {
  return {
    v: CONTRACT_VERSION,
    key,
    state: 'ANALYSIS_PENDING',
    diff,
    requestedAt: at,
    attempts,
    createdAt: at,
    updatedAt: at,
  };
}

export function failed(
  key: AnalysisKey,
  diff: DiffSummary,
  attempts: number,
  failure: Omit<AnalysisFailedRecord['failure'], 'failedAt'>,
  at: IsoTimestamp,
): AnalysisFailedRecord {
  return {
    v: CONTRACT_VERSION,
    key,
    state: 'ANALYSIS_FAILED',
    diff,
    attempts,
    failure: { ...failure, failedAt: at },
    createdAt: at,
    updatedAt: at,
  };
}

export function noRippleConfig(key: AnalysisKey, diff: DiffSummary, at: IsoTimestamp): NotInCatalogRecord {
  return {
    v: CONTRACT_VERSION,
    key,
    state: 'NOT_IN_CATALOG',
    diff,
    reason: 'NO_RIPPLE_CONFIG',
    createdAt: at,
    updatedAt: at,
  };
}

/** Records that a verdict may still be applied to. Anything else already holds a decision. */
export function awaitsVerdict(record: GateRecord): record is AnalysisPendingRecord | AnalysisFailedRecord {
  return record.state === 'ANALYSIS_PENDING' || record.state === 'ANALYSIS_FAILED';
}

/** Applies Brain's verdict. The narrative inside the verdict is never consulted. */
export function applyVerdict(
  record: AnalysisPendingRecord | AnalysisFailedRecord,
  verdict: Verdict,
  at: IsoTimestamp,
): GateRecord {
  const base = { v: record.v, key: record.key, diff: record.diff, createdAt: record.createdAt, updatedAt: at };
  switch (verdict.status) {
    case 'FAILED':
      return {
        ...base,
        state: 'ANALYSIS_FAILED',
        attempts: record.attempts,
        failure: { ...verdict.error, failedAt: at },
      };
    case 'COMPLETE':
      return verdict.signoffRequirements.length === 0
        ? { ...base, state: 'CLEARED', verdict, signoffs: [] }
        : { ...base, state: 'SIGNOFF_REQUIRED', verdict, signoffs: [] };
  }
}

// ---------------------------------------------------------------------------
// Sign-off counting
// ---------------------------------------------------------------------------

/** How many distinct people must sign a space. Absent = 1. */
export const approvalsOf = (requirement: Pick<SignoffRequirement, 'approvals'>): number => requirement.approvals ?? 1;

type WithVerdict = Extract<GateRecord, { readonly verdict: Verdict }>;

export function hasVerdict(record: GateRecord): record is WithVerdict {
  return 'verdict' in record;
}

/** The counted sign-offs of every required space, from stored entries plus any kept on the record. */
function countedFor(requirements: readonly SignoffRequirement[], entries: readonly SignoffRecord[]): SignoffRecord[] {
  return requirements.flatMap((requirement) => {
    const forSpace = entries.filter((entry) => entry.spaceKey === requirement.spaceKey);
    return countedEntries(
      forSpace.map((signoff, index) => ({ slot: index + 1, signoff })),
      approvalsOf(requirement),
    ).map((entry) => entry.signoff);
  });
}

/** True when every required space has all of its approvals counted in `signoffs`. */
export function satisfied(verdict: CompleteVerdict, signoffs: readonly SignoffRecord[]): boolean {
  return verdict.signoffRequirements.every(
    (requirement) => signoffs.filter((signoff) => signoff.spaceKey === requirement.spaceKey).length >= approvalsOf(requirement),
  );
}

/**
 * Derives the counted sign-offs from stored entries. An undecided SIGNOFF_REQUIRED record
 * becomes CLEARED once every space is satisfied. A CLEARED record is never changed here, so a
 * record that no longer matches its sign-offs is caught by the merge check, not silently fixed.
 */
export function withSignoffs(record: GateRecord, stored: readonly SignoffRecord[]): GateRecord {
  if (!hasVerdict(record)) return record;
  const entries = [...record.signoffs, ...stored];
  const signoffs = countedFor(record.verdict.signoffRequirements, entries);
  if (record.state === 'SIGNOFF_REQUIRED') {
    return satisfied(record.verdict, signoffs) ? { ...record, state: 'CLEARED', signoffs } : { ...record, signoffs };
  }
  return { ...record, signoffs };
}

export function outstandingSpaceKeys(record: Extract<GateRecord, { state: 'SIGNOFF_REQUIRED' }>): SpaceKey[] {
  return record.verdict.signoffRequirements
    .filter((requirement) => record.signoffs.filter((signoff) => signoff.spaceKey === requirement.spaceKey).length < approvalsOf(requirement))
    .map((requirement) => requirement.spaceKey);
}

/** What a new head SHA invalidates on the record it supersedes (for the audit log). */
export function invalidatedBy(record: GateRecord | null): { signoffs: number; exception: boolean } {
  if (record === null) return { signoffs: 0, exception: false };
  const signoffs = 'signoffs' in record ? record.signoffs.length : 0;
  return { signoffs, exception: record.state === 'RISK_ACCEPTED' };
}

/** Whether a sign-off for this space may be recorded right now. */
export function signoffEligible(record: GateRecord, spaceKey: SpaceKey): boolean {
  if (record.state !== 'SIGNOFF_REQUIRED' && record.state !== 'CLEARED') return false;
  return record.verdict.signoffRequirements.some((requirement) => requirement.spaceKey === spaceKey);
}

export type RiskEffect =
  | { readonly kind: 'APPLIED'; readonly record: GateRecord; readonly changed: boolean }
  | { readonly kind: 'WRONG_STATE' };

type RiskDecision = Extract<Decision, { readonly type: 'RISK_ACCEPTED' }>;

/**
 * Applies a verified accepted-risk decision. Idempotent: a replay changes nothing. The record
 * is persisted without its sign-offs, which live in their own slots.
 */
export function applyRisk(record: GateRecord, decision: RiskDecision): RiskEffect {
  if (record.state === 'RISK_ACCEPTED') return { kind: 'APPLIED', record, changed: false };
  if (record.state !== 'SIGNOFF_REQUIRED') return { kind: 'WRONG_STATE' };
  const outstanding = outstandingSpaceKeys(record);
  return {
    kind: 'APPLIED',
    changed: true,
    record: {
      ...record,
      state: 'RISK_ACCEPTED',
      // They are read from their slots. Kept here too, they could make the record too large to store.
      signoffs: [],
      updatedAt: decision.decidedAt,
      exception: {
        acceptedBy: decision.acceptedBy,
        acceptedAs: decision.acceptedAs,
        justification: decision.justification,
        dueDate: decision.dueDate,
        outstandingSpaces: outstanding,
        ticket: decision.ticket,
        headSha: record.key.headSha,
        acceptedAt: decision.decidedAt,
        attestation: decision.attestation,
      },
    },
  };
}

/**
 * RIPPLE-V5. Why this attested sign-off does not give its signer authority over its space, or null
 * when it does. A valid MAC proves Brain made the decision, not that Brain was right to: Gate checks
 * it against the verdict Brain attested for the same commit, whose roster is built from the
 * destination branch's ripple.yml. Only a member of that space's VERIFIED roster, signing as one,
 * may count. A space the verdict does not require, or whose roster is DEGRADED, has no such member.
 */
export function signerUnauthorized(verdict: CompleteVerdict, signoff: Pick<SignoffRecord, 'spaceKey' | 'signer' | 'authorization'>): string | null {
  const requirement = verdict.signoffRequirements.find((entry) => entry.spaceKey === signoff.spaceKey);
  if (requirement === undefined) return `${signoff.spaceKey} is not a space this commit needs sign-off from`;
  if (requirement.roster.status !== 'VERIFIED') return `ownership of ${signoff.spaceKey} is unverified, so nobody may sign for it`;
  if (signoff.authorization !== 'ROSTER_MEMBER') return `${signoff.signer.accountId} signed ${signoff.spaceKey} with an authorization Gate does not recognise`;
  if (!requirement.roster.members.some((member) => member.accountId === signoff.signer.accountId)) {
    return `${signoff.signer.accountId} is not on the attested roster of ${signoff.spaceKey}`;
  }
  return null;
}
