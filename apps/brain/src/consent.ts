/**
 * Consent tasks: a Jira issue in each downstream space, asking that space's owners to approve a
 * verified commit. Brain opens them after a COMPLETE verdict. Approving one is the same act as
 * POST /v1/signoff, so eligibility rules are not duplicated here.
 *
 * Opening a task never changes the verdict: every failure is logged and the analysis continues.
 */
import {
  CONTRACT_VERSION,
  claimPeriods,
  isoNow,
  type AccountId,
  type AnalysisKey,
  type CompleteVerdict,
  type IsoTimestamp,
  type JiraIssueKey,
  type PullRequestDescriptor,
  type SignoffRequirement,
  type SpaceKey,
  prKeyString,
} from '@ripple/contracts';
import { adfBullets, adfDocument, adfLink, adfParagraph, adfText } from './adf.ts';
import { audit } from './audit.ts';
import { recordSignoff, type SignoffOutcome } from './decisions.ts';
import { approvalsNeeded, signoffEligibility, subject, type Subject } from './eligibility.ts';
import { agentName, endPetitions, sponsors, voidedAt } from './mcp/petition.ts';
import type { BrainDeps } from './ports.ts';
import type { ConsentView, PetitionView } from './ui-contract.ts';
import { BRAIN_STORAGE, consentTaskLabel, type ConsentRecord, type JiraCreateIssueRequest } from './types.ts';

/** Pure: the consent task for one required space. */
export function buildConsentIssue(
  verdict: CompleteVerdict,
  key: AnalysisKey,
  pullRequest: PullRequestDescriptor,
  requirement: SignoffRequirement,
  issueType: string,
  withAssignee: boolean,
): JiraCreateIssueRequest {
  const approvals = approvalsNeeded(requirement);
  return {
    fields: {
      project: { key: requirement.spaceKey },
      issuetype: { name: issueType },
      summary: `Ripple consent: ${verdict.service.id} PR #${key.prId} needs ${requirement.spaceKey} sign-off`.slice(0, 250),
      description: adfDocument([
        adfParagraph(adfText(`${verdict.service.id} changed and affects the ${requirement.spaceName} space. `), adfText(`${approvals} approval${approvals === 1 ? '' : 's'} needed.`, true)),
        adfParagraph(adfText('Open the Ripple panel on this task to read the change and approve it. Approval applies to the newest commit only.')),
        adfParagraph(adfLink(pullRequest.title, pullRequest.url)),
        adfBullets([[adfText(`Owners: ${requirement.ownership.teams.map((team) => team.displayName).join(', ') || requirement.ownership.lead?.displayName || 'none resolved'}`)]]),
      ]),
      labels: ['ripple-consent', consentTaskLabel(key, requirement.spaceKey)],
      ...(withAssignee && requirement.ownership.lead !== null ? { assignee: { id: requirement.ownership.lead.accountId } } : {}),
    },
  };
}

/** Opens (or reuses, or repoints) the consent task for every required space of a COMPLETE verdict. */
export async function openConsentTasks(deps: BrainDeps, key: AnalysisKey, verdict: CompleteVerdict, pullRequest: PullRequestDescriptor): Promise<void> {
  if (verdict.signoffRequirements.length === 0) return;
  const settings = await deps.store.getSettings();
  for (const requirement of verdict.signoffRequirements) {
    try {
      await openTask(deps, key, verdict, pullRequest, requirement, settings.issueType);
    } catch (cause) {
      // Never allowed to change the verdict: the gate is decided, the task is a convenience.
      console.error(`consent task for ${requirement.spaceKey} failed: ${cause instanceof Error ? cause.message : String(cause)}`);
    }
  }
}

async function openTask(
  deps: BrainDeps,
  key: AnalysisKey,
  verdict: CompleteVerdict,
  pullRequest: PullRequestDescriptor,
  requirement: SignoffRequirement,
  issueType: string,
): Promise<void> {
  const prKey = prKeyString(key);
  const label = `PR ${key.prId} @ ${key.headSha} / ${requirement.spaceKey}`;
  let issueKey: JiraIssueKey;
  const known = await deps.store.getConsentTask(prKey, requirement.spaceKey);
  if (known !== null) {
    issueKey = known.issueKey;
  } else {
    const found = await deps.consentTasks.findByLabel(consentTaskLabel(key, requirement.spaceKey));
    if (!found.ok) {
      console.error(`consent task for ${label}: Jira search failed: ${found.error.message}`);
      return;
    }
    let ticket = found.value;
    if (ticket === null) {
      const issue = buildConsentIssue(verdict, key, pullRequest, requirement, issueType, true);
      let made = await deps.consentTasks.create(issue);
      if (!made.ok && made.error.kind === 'INVALID' && issue.fields.assignee !== undefined) {
        // The lead may not be assignable in that project; the task still matters more than the assignee.
        console.warn(`consent task for ${label}: ${made.error.message}; retrying unassigned`);
        const { assignee: _unassigned, ...fields } = issue.fields;
        made = await deps.consentTasks.create({ fields });
      }
      if (!made.ok) {
        console.error(`consent task for ${label}: create failed: ${made.error.message}`);
        return;
      }
      ticket = made.value;
      console.log(`consent task for ${label}: created ${ticket.issueKey}`);
    }
    // Two callers may both have found none and opened one. The first one counts, for both.
    const task = await deps.store.claimConsentTask({ v: CONTRACT_VERSION, prKey, spaceKey: requirement.spaceKey, issueKey: ticket.issueKey });
    issueKey = task.issueKey;
  }

  // Repoint to this head unless a newer analysis already did: a slow older job must not win.
  const current = await deps.store.getConsent(issueKey);
  if (current !== null && Date.parse(current.analyzedAt) > Date.parse(verdict.analyzedAt)) return;
  if (current !== null && current.key.headSha !== key.headSha) {
    // An older commit can also finish later; Gate knows which one is the head. If it cannot be
    // asked, the card stays: it moves by itself when it is next opened (see consentView).
    const status = await deps.gate.status({ v: CONTRACT_VERSION, key });
    if (!status.ok || !status.value.current) return;
    await repointCard(deps, current, key, verdict.analyzedAt);
    return;
  }
  await deps.store.putConsent({ v: CONTRACT_VERSION, key, spaceKey: requirement.spaceKey, issueKey, analyzedAt: verdict.analyzedAt });
}

/** The worker that analysed a commit opens its cards, and is gone by then: it may run for five minutes. */
export const CARD_GRACE_MS = 6 * 60 * 1000;
/** How long an agent's call to open one may take before another may try. */
const CARD_TURN_MS = 2 * 60 * 1000;

/**
 * Opens one space's card for an agent, if the worker could not. Not before the worker has had its
 * chance, so that neither can get in the other's way, and for one agent at a time.
 */
export async function openMissingCard(deps: BrainDeps, key: AnalysisKey, { verdict, pullRequest }: Subject, spaceKey: SpaceKey): Promise<void> {
  const requirement = verdict.signoffRequirements.find((entry) => entry.spaceKey === spaceKey);
  if (requirement === undefined || deps.now().getTime() - Date.parse(verdict.analyzedAt) < CARD_GRACE_MS) return;
  for (const period of claimPeriods(deps.now().getTime(), CARD_TURN_MS)) {
    if (!(await deps.store.claimOnce(BRAIN_STORAGE.cardTurn(prKeyString(key), spaceKey, period)))) return;
  }
  const { issueType } = await deps.store.getSettings();
  await openTask(deps, key, verdict, pullRequest, requirement, issueType);
}

/**
 * Moves a card to another commit, for a caller that knows it to be the head. What an agent argued for
 * the old one says nothing about this one, so it ends. First the card moves, then petitions are looked
 * for; a petition is put on record first, and then looks at the card. So one always sees the other.
 */
export async function repointCard(deps: BrainDeps, card: ConsentRecord, key: AnalysisKey, analyzedAt: IsoTimestamp = isoNow(deps.now())): Promise<void> {
  const moved: ConsentRecord = { ...card, key, analyzedAt };
  await deps.store.putConsent(moved);
  await settleCard(deps, moved);
}

/**
 * Ends whatever petition on this card must not stand any more, for whatever commit it was. Nothing is
 * kept in mind for this: every commit that was petitioned for is gone through, every time the card
 * moves or is opened. So what could not be finished once is finished the next time.
 */
async function settleCard(deps: BrainDeps, { key, spaceKey }: ConsentRecord): Promise<void> {
  const commits = await deps.store.petitionedCommits(key, spaceKey);
  await Promise.all(commits.map((headSha) => endPetitions(deps, { ...key, headSha }, spaceKey)));
}

const REASON_TEXT: Record<string, string> = {
  AUTHOR_UNKNOWN: 'The author of this pull request is unknown, so sign-off is refused.',
  AUTHOR_CANNOT_SIGN: 'You wrote part of this change, so you cannot approve it.',
  PETITIONER_CANNOT_SIGN: 'An AI agent petitioned for this commit on your behalf, so you cannot also be the one who consents to it.',
  NOT_ON_ROSTER: 'You are not on the verified owner roster for this space.',
  SIGNER_REVOKED: 'You are no longer on the owner roster for this space, so you cannot sign off for it.',
  UNVERIFIABLE_DOWNSTREAM_OWNER: 'Ownership of this space could not be verified, so nobody can approve it yet.',
  SPACE_NOT_REQUIRED: 'This space is not required to approve this change.',
  ANALYSIS_NOT_COMPLETE: 'The analysis for this commit is not complete.',
};

const reasonText = (reason: string): string => REASON_TEXT[reason] ?? `Ripple refused this approval (${reason}).`;

/** The petition for exactly the commit and space the card shows; a petition for another commit is none. */
async function petitionView(deps: BrainDeps, { key, spaceKey }: ConsentRecord, requirements: readonly SignoffRequirement[]): Promise<PetitionView | null> {
  const petition = (await deps.store.getPetitions(key, spaceKey)).at(-1);
  if (petition === undefined || petition.state !== 'POSTED' || (await voidedAt(deps.store, petition)) !== null) return null;
  const members = requirements.flatMap((requirement) => (requirement.roster.status === 'VERIFIED' ? requirement.roster.members : []));
  return {
    id: petition.id,
    agent: agentName(petition),
    onBehalfOf: members.find((member) => member.accountId === petition.onBehalfOf)?.displayName ?? petition.onBehalfOf,
    justification: petition.justification,
    migrationStrategy: petition.migrationStrategy,
    evidenceUrl: petition.evidenceUrl,
    petitionedAt: petition.updatedAt,
  };
}

/** The read model for the consent panel. Everything comes from Brain's records and Gate's status. */
export async function consentView(deps: BrainDeps, issueKey: JiraIssueKey | null, viewer: AccountId, moved = false): Promise<ConsentView> {
  if (issueKey === null) return { status: 'NOT_A_TASK' };
  const record = await deps.store.getConsent(issueKey);
  if (record === null) return { status: 'NOT_A_TASK' };
  await settleCard(deps, record);
  const analysis = await deps.store.getAnalysis(record.key);
  if (analysis === null || analysis.state !== 'COMPLETE' || analysis.verdict.status !== 'COMPLETE') {
    return { status: 'UNAVAILABLE', message: 'The analysis for this commit is not complete yet.' };
  }
  if (deps.pairing !== 'ACTIVE') return { status: 'UNAVAILABLE', message: 'Ripple is not paired with a Bitbucket workspace.' };
  const progress = await deps.gate.status({ v: CONTRACT_VERSION, key: record.key });
  if (!progress.ok) return { status: 'UNAVAILABLE', message: 'Ripple could not read the progress of this change from Bitbucket.' };

  const { verdict, pullRequest } = analysis;
  const stale = !progress.value.current;
  if (stale && !moved) {
    // The card may have missed the new head: a late analysis, a force-push back, a call that failed.
    const { head } = progress.value;
    const next = head === undefined ? null : await subject(deps, { ...record.key, headSha: head });
    if (head !== undefined && next?.verdict.signoffRequirements.some((entry) => entry.spaceKey === record.spaceKey) === true) {
      await repointCard(deps, record, { ...record.key, headSha: head });
      return consentView(deps, issueKey, viewer, true);
    }
  }
  const requirements = verdict.signoffRequirements;
  const eligibility = signoffEligibility({ verdict, pullRequest }, record.spaceKey, viewer, await sponsors(deps.store, record.key));
  const blockedReason = stale ? 'A newer commit replaced this one. Open its task to approve it.' : eligibility.ok ? null : reasonText(eligibility.reason);

  return {
    status: 'READY',
    headSha: record.key.headSha,
    spaceKey: record.spaceKey,
    service: verdict.service.id,
    pullRequest: { title: pullRequest.title, url: pullRequest.url, author: pullRequest.authorDisplayName ?? 'Unknown author' },
    repository: analysis.repo?.fullName ?? '',
    affectedServices: verdict.impacted.map((space) => ({ spaceKey: space.spaceKey, name: space.name })),
    findings: (analysis.diff?.findings ?? []).slice(0, 50).map((finding) => ({ severity: finding.severity, statement: finding.statement, filePath: finding.filePath })),
    signoffs: requirements.map((requirement) => ({
      spaceKey: requirement.spaceKey,
      needed: approvalsNeeded(requirement),
      signers: progress.value.signed.filter((entry) => entry.spaceKey === requirement.spaceKey).map((entry) => entry.signer.displayName),
      verifiable: requirement.roster.status === 'VERIFIED',
    })),
    petition: stale ? null : await petitionView(deps, record, requirements),
    gateState: progress.value.state,
    stale,
    blockedReason,
  };
}

export interface ApproveResult {
  readonly ok: boolean;
  readonly message: string;
  readonly view: ConsentView;
}

/** Approves the consent task's commit. Refused unless `headSha` is the head the task shows. */
export async function approveConsent(deps: BrainDeps, issueKey: JiraIssueKey | null, viewer: AccountId, headSha: string): Promise<ApproveResult> {
  const finish = async (ok: boolean, message: string): Promise<ApproveResult> => ({ ok, message, view: await consentView(deps, issueKey, viewer) });
  if (issueKey === null) return finish(false, 'This is not a Ripple consent task.');
  const record = await deps.store.getConsent(issueKey);
  if (record === null) return finish(false, 'This is not a Ripple consent task.');

  if (record.key.headSha !== headSha) {
    await audit(deps.store, deps.signingKey, 'CONSENT_REFUSED', { issueKey, reason: 'STALE_HEAD' }, deps.now());
    return finish(false, 'This task now shows a newer commit. Reload it before approving.');
  }
  const outcome: SignoffOutcome = await recordSignoff(deps, record.key, record.spaceKey, viewer);
  switch (outcome.kind) {
    case 'RECORDED':
      await audit(deps.store, deps.signingKey, 'CONSENT_APPROVED', { issueKey, spaceKey: record.spaceKey, gateState: outcome.gateState }, deps.now());
      return finish(true, `Approved ${record.spaceKey} for this commit.`);
    case 'REJECTED':
      await audit(deps.store, deps.signingKey, 'CONSENT_REFUSED', { issueKey, reason: outcome.reason }, deps.now());
      return finish(false, reasonText(outcome.reason));
    case 'FAILED':
      await audit(deps.store, deps.signingKey, 'CONSENT_REFUSED', { issueKey, reason: 'GATE_PUSH_FAILED' }, deps.now());
      return finish(false, 'Ripple could not record this approval in Bitbucket. Try again.');
  }
}
