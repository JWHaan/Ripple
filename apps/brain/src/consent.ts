/**
 * Consent tasks: a Jira issue in each downstream space, asking that space's owners to approve a
 * verified commit. Brain opens them after a COMPLETE verdict. Approving one is the same act as
 * POST /v1/signoff, so eligibility rules are not duplicated here.
 *
 * Opening a task never changes the verdict: every failure is logged and the analysis continues.
 */
import {
  CONTRACT_VERSION,
  type AccountId,
  type AnalysisKey,
  type CompleteVerdict,
  type JiraIssueKey,
  type PullRequestDescriptor,
  type SignoffRequirement,
  prKeyString,
} from '@ripple/contracts';
import { adfBullets, adfDocument, adfLink, adfParagraph, adfText } from './adf.ts';
import { audit } from './audit.ts';
import { recordSignoff, signoffEligibility, type SignoffOutcome } from './decisions.ts';
import type { BrainDeps } from './ports.ts';
import type { ConsentView } from './ui-contract.ts';
import { consentTaskLabel, type JiraCreateIssueRequest } from './types.ts';

/** Pure: the consent task for one required space. */
export function buildConsentIssue(
  verdict: CompleteVerdict,
  key: AnalysisKey,
  pullRequest: PullRequestDescriptor,
  requirement: SignoffRequirement,
  issueType: string,
  withAssignee: boolean,
): JiraCreateIssueRequest {
  const approvals = requirement.approvals ?? 1;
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
    issueKey = ticket.issueKey;
    await deps.store.putConsentTask({ v: CONTRACT_VERSION, prKey, spaceKey: requirement.spaceKey, issueKey });
  }

  // Repoint to this head unless a newer analysis already did: a slow older job must not win.
  const current = await deps.store.getConsent(issueKey);
  if (current !== null && Date.parse(current.analyzedAt) > Date.parse(verdict.analyzedAt)) return;
  if (current !== null && current.key.headSha !== key.headSha) {
    // An older commit can also finish later; Gate knows which one is the head.
    const status = await deps.gate.status({ v: CONTRACT_VERSION, key });
    if (status.ok && !status.value.current) return;
  }
  await deps.store.putConsent({ v: CONTRACT_VERSION, key, spaceKey: requirement.spaceKey, issueKey, analyzedAt: verdict.analyzedAt });
}

const REASON_TEXT: Record<string, string> = {
  AUTHOR_UNKNOWN: 'The author of this pull request is unknown, so sign-off is refused.',
  AUTHOR_CANNOT_SIGN: 'You wrote part of this change, so you cannot approve it.',
  NOT_ON_ROSTER: 'You are not on the verified owner roster for this space.',
  UNVERIFIABLE_DOWNSTREAM_OWNER: 'Ownership of this space could not be verified, so nobody can approve it yet.',
  SPACE_NOT_REQUIRED: 'This space is not required to approve this change.',
  ANALYSIS_NOT_COMPLETE: 'The analysis for this commit is not complete.',
};

const reasonText = (reason: string): string => REASON_TEXT[reason] ?? `Ripple refused this approval (${reason}).`;

/** The read model for the consent panel. Everything comes from Brain's records and Gate's status. */
export async function consentView(deps: BrainDeps, issueKey: JiraIssueKey | null, viewer: AccountId): Promise<ConsentView> {
  if (issueKey === null) return { status: 'NOT_A_TASK' };
  const record = await deps.store.getConsent(issueKey);
  if (record === null) return { status: 'NOT_A_TASK' };
  const analysis = await deps.store.getAnalysis(record.key);
  if (analysis === null || analysis.state !== 'COMPLETE' || analysis.verdict.status !== 'COMPLETE') {
    return { status: 'UNAVAILABLE', message: 'The analysis for this commit is not complete yet.' };
  }
  if (deps.pairing !== 'ACTIVE') return { status: 'UNAVAILABLE', message: 'Ripple is not paired with a Bitbucket workspace.' };
  const progress = await deps.gate.status({ v: CONTRACT_VERSION, key: record.key });
  if (!progress.ok) return { status: 'UNAVAILABLE', message: 'Ripple could not read the progress of this change from Bitbucket.' };

  const { verdict, pullRequest } = analysis;
  const stale = !progress.value.current;
  const requirements = verdict.signoffRequirements;
  const eligibility = signoffEligibility({ verdict, pullRequest }, record.spaceKey, viewer);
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
      needed: requirement.approvals ?? 1,
      signers: progress.value.signed.filter((entry) => entry.spaceKey === requirement.spaceKey).map((entry) => entry.signer.displayName),
      verifiable: requirement.roster.status === 'VERIFIED',
    })),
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
