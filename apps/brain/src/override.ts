/**
 * Risk override, the step a risk officer takes. Brain watches Jira issue updates: a ticket that
 * Brain opened for an override request, moved to the configured override status by a configured
 * officer, releases the gate (RISK_ACCEPTED, attested). Anything else is refused and audited.
 *
 * The author, co-authors, the requester and anyone an AI agent petitioned for can never be the
 * officer, and nothing here reads an LLM. An empty override status or officer list means nobody can override.
 */
import {
  canonicalText,
  attest,
  decodeValue,
  factsOf,
  isoNow,
  parseAccountId,
  parseJiraIssueKey,
  type Decision,
  type RosterMember,
} from '@ripple/contracts';
import { z } from 'zod';
import { audit } from './audit.ts';
import { push } from './decisions.ts';
import { officerRefusal, requestedOverride, type OfficerRefusal } from './eligibility.ts';
import { petitionedMeanwhile, sponsors } from './mcp/petition.ts';
import type { BrainDeps } from './ports.ts';

/**
 * Jira names the new value `toString`, which every JavaScript object inherits as a method, so it
 * is read only when the event really carries it.
 */
const changeItem = z.preprocess((raw) => {
  if (typeof raw !== 'object' || raw === null) return raw;
  const own = (name: string): unknown => (Object.hasOwn(raw, name) ? Reflect.get(raw, name) : undefined);
  return { field: own('field'), fieldId: own('fieldId'), to: own('toString') };
}, z.object({ field: z.string().nullish(), fieldId: z.string().nullish(), to: z.string().nullish() }));
const issueUpdated = z.object({
  issue: z.object({ key: z.string() }),
  /** Jira sends `{items: [...]}`; an event with no changes may send an empty array instead. */
  changelog: z.union([z.object({ items: z.array(changeItem) }), z.array(changeItem)]).nullish(),
  atlassianId: z.string().nullish(),
});

export type OverrideRefusal =
  | 'SETTINGS_EMPTY'
  | 'WRONG_STATUS'
  | 'NOT_OFFICER'
  | 'ANALYSIS_NOT_COMPLETE'
  | 'AUTHOR_UNKNOWN'
  | 'OFFICER_UNVERIFIABLE'
  | OfficerRefusal
  | 'NO_JUSTIFICATION';

/** Handles one `avi:jira:updated:issue` event. Never throws: every outcome is logged or audited. */
export async function handleIssueUpdated(deps: BrainDeps, event: unknown): Promise<void> {
  const decoded = decodeValue(issueUpdated, event);
  if (!decoded.ok) {
    console.warn(`issue update ignored: ${decoded.error.message}`);
    return;
  }
  const issueKey = parseJiraIssueKey(decoded.value.issue.key);
  if (issueKey === null) return;
  const record = await deps.store.getRisk(issueKey);
  if (record === null) return; // not an override request: nothing to say

  const changes = Array.isArray(decoded.value.changelog) ? decoded.value.changelog : (decoded.value.changelog?.items ?? []);
  const statusChanges = changes.filter((change) => change.field === 'status' && (change.fieldId ?? 'status') === 'status');
  if (statusChanges.length === 0) return; // an edit, not a transition

  if (deps.signingKey === null || deps.pairing !== 'ACTIVE') {
    console.warn(`override for ${issueKey} ignored: Ripple is not paired`);
    return;
  }
  const settings = await deps.store.getSettings();
  const refuse = async (reason: OverrideRefusal) => {
    console.log(`override ${issueKey} refused: ${reason}`);
    await audit(deps.store, deps.signingKey, 'OVERRIDE_REFUSED', { issueKey, reason }, deps.now());
  };

  if (settings.overrideStatus === '' || settings.riskOfficers.length === 0) return refuse('SETTINGS_EMPTY');
  if (!statusChanges.some((change) => change.to === settings.overrideStatus)) return refuse('WRONG_STATUS');

  const officerId = parseAccountId(decoded.value.atlassianId ?? '');
  if (officerId === null || !settings.riskOfficers.includes(officerId)) return refuse('NOT_OFFICER');

  const analysis = await deps.store.getAnalysis(record.key);
  if (analysis === null || analysis.state !== 'COMPLETE' || analysis.verdict.status !== 'COMPLETE') return refuse('ANALYSIS_NOT_COMPLETE');
  const { pullRequest } = analysis;

  // With no known author, nothing shows that the officer is somebody else.
  if (pullRequest.authorAccountId === null) return refuse('AUTHOR_UNKNOWN');
  // The name comes from Jira's own history of the ticket: co-authors are partly known only by name.
  const name = await deps.tickets.actorName(issueKey, officerId);
  if (!name.ok || name.value === null) return refuse('OFFICER_UNVERIFIABLE');
  const requested = await requestedOverride(deps.store, record.key, officerId, record);
  const refusal = officerRefusal(pullRequest, officerId, name.value, requested, await sponsors(deps.store, record.key));
  if (refusal !== null) return refuse(refusal);
  if (canonicalText(record.justification) === '') return refuse('NO_JUSTIFICATION');

  if (await petitionedMeanwhile(deps, record.key, officerId)) return refuse('OFFICER_IS_PETITIONER');

  const body = {
    type: 'RISK_ACCEPTED' as const,
    key: record.key,
    acceptedBy: { accountId: officerId, displayName: name.value } satisfies RosterMember,
    acceptedAs: 'RISK_OFFICER' as const,
    // Canonical before it is signed, also for a record stored before canonical form was enforced.
    justification: canonicalText(record.justification),
    dueDate: record.dueDate,
    ticket: record.ticket,
    decidedAt: isoNow(deps.now()),
  };
  const decision: Decision = { ...body, attestation: attest(factsOf(body), deps.signingKey) };
  const pushed = await push(deps, decision);
  if (pushed.ok) {
    console.log(`override ${issueKey} accepted by ${officerId} for PR ${record.key.prId} @ ${record.key.headSha}; gate now ${pushed.gateState}`);
    await audit(deps.store, deps.signingKey, 'OVERRIDE_ACCEPTED', { issueKey, acceptedBy: officerId }, deps.now());
    return;
  }
  const reason = 'reason' in pushed ? pushed.reason : pushed.transport;
  await audit(deps.store, deps.signingKey, 'OVERRIDE_REFUSED', { issueKey, reason }, deps.now());
  console.log(`override ${issueKey} not applied by Gate: ${reason}`);
}
