import type { Severity, SignoffRequirement, SpaceKey, SurfaceKind } from '@ripple/contracts';
import type { CapsuleCheckState } from '../capsule-gate.ts';
import type { GateState, SignoffRecord } from '../types.ts';

export type Tone = 'neutral' | 'info' | 'warn' | 'danger' | 'ok' | 'accent';

export const STATE_LABEL: Record<GateState, { readonly label: string; readonly tone: Tone }> = {
  NO_SENSITIVE_SURFACE: { label: 'Not applicable', tone: 'neutral' },
  NOT_IN_CATALOG: { label: 'Not in catalog', tone: 'warn' },
  ANALYSIS_PENDING: { label: 'Analyzing', tone: 'info' },
  ANALYSIS_FAILED: { label: 'Analysis failed', tone: 'danger' },
  SIGNOFF_REQUIRED: { label: 'Sign-off required', tone: 'warn' },
  CLEARED: { label: 'Cleared', tone: 'ok' },
  RISK_ACCEPTED: { label: 'Risk accepted', tone: 'accent' },
};

export const CAPSULE_STATE_LABEL: Record<CapsuleCheckState, { readonly label: string; readonly tone: Tone }> = {
  NO_CAPSULES: { label: 'No capsules', tone: 'neutral' },
  CAPSULE_HARNESS_CHANGED: { label: 'Harness changed', tone: 'danger' },
  CAPSULE_RUN_PENDING: { label: 'Waiting for run', tone: 'info' },
  CAPSULE_FAILING: { label: 'Capsule failing', tone: 'danger' },
  CAPSULE_UNVERIFIABLE: { label: 'Unverified', tone: 'danger' },
  CAPSULES_PASSING: { label: 'Capsules pass', tone: 'ok' },
};

/**
 * The panel's status pill. The stored record can say CLEARED or RISK_ACCEPTED while the live merge
 * check blocks (a signer left the roster, or a pinned capsule fails), so the pill follows the live
 * check whenever that check blocks a record that looks settled.
 */
export function statusBadge(
  state: GateState,
  check: 'PASSED' | 'FAILED' | 'INELIGIBLE',
  capsules: CapsuleCheckState | null,
): { readonly label: string; readonly tone: Tone } {
  const capsuleGated = capsules !== null && capsules !== 'NO_CAPSULES';
  // Where Ripple does not apply (nothing sensitive, or no ripple.yml), the capsules alone decide.
  if (capsuleGated && (state === 'NO_SENSITIVE_SURFACE' || state === 'NOT_IN_CATALOG')) return CAPSULE_STATE_LABEL[capsules];
  if ((state === 'CLEARED' || state === 'RISK_ACCEPTED') && check === 'FAILED') {
    return capsuleGated && capsules !== 'CAPSULES_PASSING' ? CAPSULE_STATE_LABEL[capsules] : { label: 'Blocked', tone: 'danger' };
  }
  return STATE_LABEL[state];
}

export const SEVERITY_TONE: Record<Severity, Tone> = {
  LOW: 'neutral',
  MEDIUM: 'info',
  HIGH: 'warn',
  CRITICAL: 'danger',
};

/** Every surface kind a finding can carry, in words a reviewer can scan. */
export const KIND_LABEL: Record<SurfaceKind, string> = {
  SCHEMA_MIGRATION: 'Schema migration',
  API_CONTRACT: 'API contract',
  AUTH_TOKEN: 'Auth or token',
  CONFIG_CONTRACT: 'Config contract',
  SHARED_LIBRARY: 'Shared library',
  DECLARED_PATH: 'Declared path',
};

/** Approvals a space needs. Absent means one. */
export const approvalsNeeded = (requirement: SignoffRequirement): number => requirement.approvals ?? 1;

/** Distinct people who signed for a space. Someone who signed twice counts once. */
export function signersFor(signoffs: readonly SignoffRecord[], spaceKey: SpaceKey): readonly SignoffRecord[] {
  const byAccount = new Map<string, SignoffRecord>();
  for (const signoff of signoffs) {
    if (signoff.spaceKey === spaceKey && !byAccount.has(signoff.signer.accountId)) byAccount.set(signoff.signer.accountId, signoff);
  }
  return [...byAccount.values()];
}

/** A space is complete once it has its full number of distinct approvals. */
export const isComplete = (requirement: SignoffRequirement, signoffs: readonly SignoffRecord[]): boolean =>
  signersFor(signoffs, requirement.spaceKey).length >= approvalsNeeded(requirement);

export const shortSha = (sha: string): string => sha.slice(0, 12);

export function formatDate(iso: string): string {
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? iso : date.toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' });
}

/** YYYY-MM-DD, `days` from today in the viewer's time zone. */
export function isoDateFromToday(days: number): string {
  const date = new Date();
  date.setDate(date.getDate() + days);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}
