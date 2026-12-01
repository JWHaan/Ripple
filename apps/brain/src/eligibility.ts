/**
 * Who may consent to a commit. Pure, and shared by the sign-off route, the consent card, the risk
 * override and the agent tools, so none of them can answer differently from another.
 */
import type { AccountId, AnalysisKey, CompleteVerdict, DecisionRejection, PullRequestDescriptor, RosterMember, SignoffRequirement, SpaceKey, StatusResponse } from '@ripple/contracts';
import type { BrainStore } from './ports.ts';
import { BRAIN_STORAGE } from './types.ts';

export interface Subject {
  readonly verdict: CompleteVerdict;
  readonly pullRequest: PullRequestDescriptor;
}

export async function subject(deps: { readonly store: Pick<BrainStore, 'getAnalysis'> }, key: AnalysisKey): Promise<Subject | null> {
  const record = await deps.store.getAnalysis(key);
  if (record === null || record.state !== 'COMPLETE' || record.verdict.status !== 'COMPLETE') return null;
  return { verdict: record.verdict, pullRequest: record.pullRequest };
}

/** Names compare loosely: trimmed, case-insensitive, internal spaces collapsed. */
export const normalisedName = (name: string): string => name.trim().replace(/\s+/g, ' ').toLowerCase();

/** Pure: is `accountId` excluded from signing, as author or co-author, by id or by name? */
export function isAuthorOrCoAuthor(pullRequest: PullRequestDescriptor, accountId: AccountId, displayName: string | null): boolean {
  if (accountId === pullRequest.authorAccountId) return true;
  if (pullRequest.coAuthors?.accountIds.includes(accountId)) return true;
  if (displayName === null) return false;
  const names = new Set((pullRequest.coAuthors?.names ?? []).map(normalisedName));
  return names.has(normalisedName(displayName));
}

export const approvalsNeeded = (requirement: SignoffRequirement): number => requirement.approvals ?? 1;

export type OfficerRefusal = 'OFFICER_IS_AUTHOR' | 'OFFICER_IS_CO_AUTHOR' | 'OFFICER_IS_REQUESTER' | 'OFFICER_IS_PETITIONER';

/**
 * Pure: why this officer may not override this commit, or null. `requested`: did they ask for it
 * themselves? Without a name, a co-author known only by name cannot be recognised.
 */
export function officerRefusal(
  pullRequest: PullRequestDescriptor,
  officer: AccountId,
  name: string | null,
  requested: boolean,
  petitioners: ReadonlySet<AccountId>,
): OfficerRefusal | null {
  if (officer === pullRequest.authorAccountId) return 'OFFICER_IS_AUTHOR';
  if (isAuthorOrCoAuthor(pullRequest, officer, name)) return 'OFFICER_IS_CO_AUTHOR';
  if (requested) return 'OFFICER_IS_REQUESTER';
  return petitioners.has(officer) ? 'OFFICER_IS_PETITIONER' : null;
}

/** Has this person asked for an override of this commit? Anyone who has, not only whoever the ticket is filed under. */
export async function requestedOverride(store: Pick<BrainStore, 'claimedAt'>, key: AnalysisKey, accountId: AccountId, record: { readonly requester: RosterMember } | null): Promise<boolean> {
  return record?.requester.accountId === accountId || (await store.claimedAt(BRAIN_STORAGE.overrideRequested(key, accountId))) !== null;
}

type Eligibility<T> = { readonly ok: true; readonly value: T } | { readonly ok: false; readonly reason: DecisionRejection };

/**
 * Pure: may `accountId` sign off for `spaceKey`? `petitioners` are the people an agent petitioned
 * for on this commit (see mcp/petition.ts); it has no default, so no caller can forget them.
 */
export function signoffEligibility(
  { verdict, pullRequest }: Subject,
  spaceKey: SpaceKey,
  accountId: AccountId,
  petitioners: ReadonlySet<AccountId>,
): Eligibility<{ readonly signer: RosterMember }> {
  if (pullRequest.authorAccountId === null) return { ok: false, reason: 'AUTHOR_UNKNOWN' };
  const requirement = verdict.signoffRequirements.find((entry) => entry.spaceKey === spaceKey);
  if (requirement === undefined) return { ok: false, reason: 'SPACE_NOT_REQUIRED' };
  if (accountId === pullRequest.authorAccountId || pullRequest.coAuthors?.accountIds.includes(accountId)) {
    return { ok: false, reason: 'AUTHOR_CANNOT_SIGN' };
  }
  if (petitioners.has(accountId)) return { ok: false, reason: 'PETITIONER_CANNOT_SIGN' };
  if (requirement.roster.status === 'DEGRADED') return { ok: false, reason: 'UNVERIFIABLE_DOWNSTREAM_OWNER' };
  // Record the name Brain resolved, not whatever the caller supplied.
  const member = requirement.roster.members.find((entry) => entry.accountId === accountId);
  if (member === undefined) return { ok: false, reason: 'NOT_ON_ROSTER' };
  if (isAuthorOrCoAuthor(pullRequest, accountId, member.displayName)) return { ok: false, reason: 'AUTHOR_CANNOT_SIGN' };
  return { ok: true, value: { signer: member } };
}

/** Pure: everyone who could still consent for one space. Empty when its ownership is unverified. */
export function eligibleSigners(target: Subject, requirement: SignoffRequirement, signed: StatusResponse['signed'], petitioners: ReadonlySet<AccountId>): RosterMember[] {
  if (requirement.roster.status !== 'VERIFIED') return [];
  const done = new Set(signed.filter((entry) => entry.spaceKey === requirement.spaceKey).map((entry) => entry.signer.accountId));
  return requirement.roster.members.filter((member) => !done.has(member.accountId) && signoffEligibility(target, requirement.spaceKey, member.accountId, petitioners).ok);
}
