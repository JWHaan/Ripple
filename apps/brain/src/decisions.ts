/**
 * Sign-off and override requests. Brain is the authority on eligibility because it holds the
 * verdict (rosters) and the pull request author; Gate applies whatever Brain pushes.
 *
 * Rules, all deterministic:
 *   - The pull request author and every co-author (by account id, or by name) can never sign off,
 *     on any space, whatever roster they are on. If the author is unknown the rule cannot be
 *     enforced, so sign-off is refused.
 *   - A sign-off must come from the VERIFIED roster of a space that requires one. A DEGRADED roster
 *     means ownership is unverified, so nobody signs, the project lead included.
 *   - An override is REQUESTED here (author, or the changed service's space lead) and files a Jira
 *     ticket. Nothing is pushed to Gate until a risk officer moves that ticket; see override.ts.
 */
import {
  CONTRACT_VERSION,
  acceptRiskRequestSchema,
  apiError,
  attest,
  decodeJson,
  factsOf,
  isoNow,
  jsonResponse,
  signoffRequestSchema,
  type AcceptRiskRequest,
  type AcceptRiskResponse,
  type AnalysisKey,
  type CompleteVerdict,
  type Decision,
  type DecisionRejection,
  type GateDecisionState,
  type IsoDate,
  type PullRequestDescriptor,
  type RiskTicket,
  type RosterMember,
  type SignoffResponse,
  type SpaceKey,
  type WebTriggerResponseShape,
  type AccountId,
  type Result,
  ok,
} from '@ripple/contracts';
import { adfBullets, adfDocument, adfHeading, adfLink, adfParagraph, adfText } from './adf.ts';
import { audit } from './audit.ts';
import { workspaceMatches } from './pairing.ts';
import type { BrainDeps, TicketError } from './ports.ts';
import { riskTicketLabel, type JiraCreateIssueRequest, type RiskExceptionRecord } from './types.ts';

export interface Subject {
  readonly verdict: CompleteVerdict;
  readonly pullRequest: PullRequestDescriptor;
}

export async function subject(deps: BrainDeps, key: AnalysisKey): Promise<Subject | null> {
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

type Eligibility<T> = { readonly ok: true; readonly value: T } | { readonly ok: false; readonly reason: DecisionRejection };

/** Pure: may `accountId` sign off for `spaceKey`? */
export function signoffEligibility({ verdict, pullRequest }: Subject, spaceKey: SpaceKey, accountId: AccountId): Eligibility<{ readonly signer: RosterMember }> {
  if (pullRequest.authorAccountId === null) return { ok: false, reason: 'AUTHOR_UNKNOWN' };
  const requirement = verdict.signoffRequirements.find((entry) => entry.spaceKey === spaceKey);
  if (requirement === undefined) return { ok: false, reason: 'SPACE_NOT_REQUIRED' };
  if (accountId === pullRequest.authorAccountId || pullRequest.coAuthors?.accountIds.includes(accountId)) {
    return { ok: false, reason: 'AUTHOR_CANNOT_SIGN' };
  }
  if (requirement.roster.status === 'DEGRADED') return { ok: false, reason: 'UNVERIFIABLE_DOWNSTREAM_OWNER' };
  // Record the name Brain resolved, not whatever the caller supplied.
  const member = requirement.roster.members.find((entry) => entry.accountId === accountId);
  if (member === undefined) return { ok: false, reason: 'NOT_ON_ROSTER' };
  if (isAuthorOrCoAuthor(pullRequest, accountId, member.displayName)) return { ok: false, reason: 'AUTHOR_CANNOT_SIGN' };
  return { ok: true, value: { signer: member } };
}

/** Matches Gate's `PR <id> @ <sha>` prefix so the two apps' log lines read as one trace. */
const logLabel = (key: AnalysisKey): string => `PR ${key.prId} @ ${key.headSha}`;

export type SignoffOutcome =
  | { readonly kind: 'RECORDED'; readonly gateState: GateDecisionState }
  | { readonly kind: 'REJECTED'; readonly reason: DecisionRejection }
  | { readonly kind: 'FAILED'; readonly message: string };

/** Pushes one attested SIGNOFF to Gate if the viewer is eligible. Shared by the API and consent tasks. */
export async function recordSignoff(deps: BrainDeps, key: AnalysisKey, spaceKey: SpaceKey, accountId: AccountId): Promise<SignoffOutcome> {
  const what = `sign-off ${spaceKey} by ${accountId}`;
  const target = await subject(deps, key);
  if (target === null) {
    console.log(`${what} for ${logLabel(key)} refused: ANALYSIS_NOT_COMPLETE`);
    return { kind: 'REJECTED', reason: 'ANALYSIS_NOT_COMPLETE' };
  }
  const eligible = signoffEligibility(target, spaceKey, accountId);
  if (!eligible.ok) {
    console.log(`${what} for ${logLabel(key)} refused: ${eligible.reason}`);
    return { kind: 'REJECTED', reason: eligible.reason };
  }
  if (deps.signingKey === null) return { kind: 'FAILED', message: 'Ripple is not paired with a Bitbucket workspace' };

  const body = {
    type: 'SIGNOFF' as const,
    key,
    spaceKey,
    signer: eligible.value.signer,
    authorization: 'ROSTER_MEMBER' as const,
    decidedAt: isoNow(deps.now()),
  };
  const decision: Decision = { ...body, attestation: attest(factsOf(body), deps.signingKey) };
  const pushed = await push(deps, decision);
  logPushed(what, key, pushed);
  if (pushed.ok) return { kind: 'RECORDED', gateState: pushed.gateState };
  return 'reason' in pushed ? { kind: 'REJECTED', reason: pushed.reason } : { kind: 'FAILED', message: pushed.transport };
}

type Pushed = { readonly ok: true; readonly gateState: GateDecisionState } | { readonly ok: false; readonly reason: DecisionRejection } | { readonly ok: false; readonly transport: string };

function logPushed(what: string, key: AnalysisKey, pushed: Pushed): void {
  if (pushed.ok) console.log(`${what} for ${logLabel(key)} pushed to Gate; gate now ${pushed.gateState}`);
  else if ('reason' in pushed) console.log(`${what} for ${logLabel(key)} refused by Gate: ${pushed.reason}`);
  else console.error(`${what} for ${logLabel(key)} could not be pushed to Gate: ${pushed.transport}`);
}

export async function push(deps: BrainDeps, decision: Decision): Promise<Pushed> {
  const response = await deps.gate.pushDecision(decision);
  if (!response.ok) return { ok: false, transport: `${response.error.kind}: ${response.error.message}` };
  switch (response.value.outcome) {
    case 'APPLIED':
      return { ok: true, gateState: response.value.state };
    case 'STALE_SHA':
      return { ok: false, reason: 'STALE_HEAD' };
    case 'WRONG_STATE':
      return { ok: false, reason: 'WRONG_STATE' };
  }
}

export async function handleSignoff(deps: BrainDeps, body: string): Promise<WebTriggerResponseShape> {
  const decoded = decodeJson(signoffRequestSchema, body);
  if (!decoded.ok) return apiError('MALFORMED_PAYLOAD', decoded.error.message);
  const { key, spaceKey, actor } = decoded.value;
  if (!workspaceMatches(deps, key.workspaceUuid)) return apiError('UNAUTHENTICATED', 'request is not for this workspace');
  const keyed = { v: CONTRACT_VERSION, key };
  const outcome = await recordSignoff(deps, key, spaceKey, actor.accountId);
  switch (outcome.kind) {
    case 'RECORDED':
      return jsonResponse(200, { ...keyed, outcome: 'RECORDED', gateState: outcome.gateState } satisfies SignoffResponse);
    case 'REJECTED':
      return jsonResponse(200, { ...keyed, outcome: 'REJECTED', reason: outcome.reason } satisfies SignoffResponse);
    case 'FAILED':
      return apiError('GATE_PUSH_FAILED', outcome.message);
  }
}

// --- override requests ------------------------------------------------------

/** Pure: the Jira issue that carries an override request. Says requested, never accepted. */
export function buildRiskIssue(
  { verdict, pullRequest }: Subject,
  request: AcceptRiskRequest,
  requestedAs: 'PR_AUTHOR' | 'SERVICE_LEAD',
  target: { readonly projectKey: string; readonly issueType: string },
  overrideStatus: string,
): JiraCreateIssueRequest {
  const role = requestedAs === 'PR_AUTHOR' ? 'pull request author' : `lead of ${verdict.service.spaceKey}`;
  // An older Gate does not say what is outstanding: claim only what is known.
  const { outstandingSpaces } = request;
  const listed = verdict.signoffRequirements.filter((requirement) => outstandingSpaces?.includes(requirement.spaceKey) ?? true);
  return {
    fields: {
      project: { key: target.projectKey },
      issuetype: { name: target.issueType },
      summary: `Risk override requested: ${verdict.service.id} PR #${request.key.prId} without every downstream sign-off`.slice(0, 250),
      duedate: request.dueDate,
      assignee: { id: request.actor.accountId },
      labels: ['ripple-accepted-risk', riskTicketLabel(request.key)],
      description: adfDocument([
        adfParagraph(adfText('Ripple blast-radius gate: a risk override was requested by '), adfText(request.actor.displayName, true), adfText(` (${role}).`)),
        adfParagraph(adfText('This is a request, not an acceptance. The gate stays closed until a risk officer moves this issue to '), adfText(overrideStatus || '(no status configured)', true), adfText('.')),
        adfHeading('Justification'),
        adfParagraph(adfText(request.justification)),
        adfHeading('Pull request'),
        adfParagraph(adfLink(pullRequest.title, pullRequest.url), adfText(` — commit ${request.key.headSha}`)),
        adfHeading(outstandingSpaces === undefined ? 'Downstream spaces that require sign-off' : 'Downstream spaces that had not signed off'),
        adfBullets(
          listed.map((requirement) => [
            adfText(`${requirement.spaceKey} — ${requirement.spaceName}`, true),
            adfText(`: ${requirement.ownership.teams.map((team) => team.displayName).join(', ') || requirement.ownership.lead?.displayName || 'no owner resolved'}`),
          ]),
        ),
      ]),
    },
  };
}

async function ticketFor(
  deps: BrainDeps,
  target: Subject,
  request: AcceptRiskRequest,
  requestedAs: 'PR_AUTHOR' | 'SERVICE_LEAD',
): Promise<Result<{ ticket: RiskTicket; created: boolean; record: RiskExceptionRecord }, TicketError>> {
  // One request per commit: first the local record, then Jira itself in case that write was lost.
  const label = logLabel(request.key);
  const known = await deps.store.getException(request.key);
  if (known !== null) {
    console.log(`risk ticket for ${label}: ${known.ticket.issueKey} already requested; not creating another`);
    // Repairs the index if the write after the ticket was lost: without it no officer could act.
    await deps.store.putRisk(known.ticket.issueKey, known);
    return ok({ ticket: known.ticket, created: false, record: known });
  }
  const project = await deps.tickets.target();
  if (!project.ok) {
    console.error(`risk ticket for ${label}: ${project.error.message}`);
    return project;
  }
  const idempotencyLabel = riskTicketLabel(request.key);
  const existing = await deps.tickets.findByLabel(idempotencyLabel);
  if (!existing.ok) {
    console.error(`risk ticket for ${label}: Jira search failed: ${existing.error.message}`);
    return existing;
  }
  const settings = await deps.store.getSettings();
  let ticket = existing.value;
  const created = ticket === null;
  if (ticket === null) {
    const issue = buildRiskIssue(target, request, requestedAs, project.value, settings.overrideStatus);
    let made = await deps.tickets.create(issue);
    if (!made.ok && made.error.kind === 'INVALID') {
      // The usual cause is a requester who cannot be assigned here; the record matters more.
      console.warn(`risk ticket for ${label}: ${made.error.message}; retrying unassigned`);
      const { assignee: _unassigned, ...fields } = issue.fields;
      made = await deps.tickets.create({ fields });
    }
    if (!made.ok) {
      console.error(`risk ticket for ${label}: create in ${project.value.projectKey} (${project.value.issueType}) failed: ${made.error.message}`);
      return made;
    }
    ticket = made.value;
    console.log(`risk ticket for ${label}: created ${ticket.issueKey} in ${project.value.projectKey} (${project.value.issueType}), due ${request.dueDate}`);
  } else {
    console.log(`risk ticket for ${label}: found ${ticket.issueKey} by label ${idempotencyLabel}; reusing it`);
  }
  const record: RiskExceptionRecord = {
    v: CONTRACT_VERSION,
    key: request.key,
    requester: request.actor,
    justification: request.justification,
    dueDate: request.dueDate as IsoDate,
    ticket,
    createdAt: isoNow(deps.now()),
  };
  await deps.store.putException(record);
  await deps.store.putRisk(ticket.issueKey, record);
  return ok({ ticket, created, record });
}

/**
 * Files an override REQUEST. Same eligibility as before, but nothing reaches Gate: the gate only
 * opens when a risk officer approves the ticket (override.ts).
 */
export async function handleAcceptRisk(deps: BrainDeps, body: string): Promise<WebTriggerResponseShape> {
  const decoded = decodeJson(acceptRiskRequestSchema, body);
  if (!decoded.ok) return apiError('MALFORMED_PAYLOAD', decoded.error.message);
  const request = decoded.value;
  if (!workspaceMatches(deps, request.key.workspaceUuid)) return apiError('UNAUTHENTICATED', 'request is not for this workspace');
  const keyed = { v: CONTRACT_VERSION, key: request.key };
  const reject = (reason: DecisionRejection) => jsonResponse(200, { ...keyed, outcome: 'REJECTED', reason } satisfies AcceptRiskResponse);

  const what = `override request by ${request.actor.accountId}`;
  const refuse = (reason: DecisionRejection) => {
    console.log(`${what} for ${logLabel(request.key)} refused: ${reason}`);
    return reject(reason);
  };
  const target = await subject(deps, request.key);
  if (target === null) return refuse('ANALYSIS_NOT_COMPLETE');
  if (target.verdict.signoffRequirements.length === 0) return refuse('WRONG_STATE');

  let requestedAs: 'PR_AUTHOR' | 'SERVICE_LEAD';
  if (request.actor.accountId === target.pullRequest.authorAccountId) {
    requestedAs = 'PR_AUTHOR';
  } else {
    const serviceSpace = await deps.spaces.getSpace(target.verdict.service.spaceKey);
    if (!serviceSpace.ok) return apiError('JIRA_FAILED', serviceSpace.error.message);
    if (serviceSpace.value?.lead?.accountId !== request.actor.accountId) return refuse('NOT_AUTHORIZED');
    requestedAs = 'SERVICE_LEAD';
  }
  console.log(`${what} for ${logLabel(request.key)} eligible as ${requestedAs}`);

  const ticket = await ticketFor(deps, target, request, requestedAs);
  if (!ticket.ok) return apiError('JIRA_FAILED', `${ticket.error.kind}: ${ticket.error.message}`);
  if (deps.signingKey !== null) {
    await audit(deps.store, deps.signingKey, 'OVERRIDE_REQUESTED', { issueKey: ticket.value.ticket.issueKey, requestedAs }, deps.now());
  }
  return jsonResponse(200, { ...keyed, outcome: 'RECORDED', ticket: ticket.value.ticket, created: ticket.value.created, gateState: 'SIGNOFF_REQUIRED' } satisfies AcceptRiskResponse);
}
