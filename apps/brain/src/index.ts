/**
 * Ripple Brain — Forge entry points. Each export is referenced by `handler: index.<name>`
 * in manifest.yml. All logic lives in the modules these delegate to.
 */
import {
  analysisKeySchema,
  apiError,
  decodeValue,
  type Verdict,
  type WebTriggerRequestShape,
  type WebTriggerResponseShape,
} from '@ripple/contracts';
import { z } from 'zod';
import { loadBrainDeps } from './forge/deps.ts';
import { store } from './forge/store.ts';
import { handleIssueUpdated } from './override.ts';
import { handleBrainRequest } from './router.ts';
import { runAnalysisJob } from './worker.ts';

export { adminResolver } from './forge/admin-resolver.ts';
export { consentResolver } from './forge/consent-resolver.ts';
export { getBlockingPoliciesAction, petitionConsentAction, simulateImpactAction } from './forge/mcp-actions.ts';
export { mcpApi } from './forge/mcp-api.ts';

export async function brainApi(request: WebTriggerRequestShape, context: unknown): Promise<WebTriggerResponseShape> {
  const deps = await loadBrainDeps(context, null);
  if (!deps.ok) {
    console.error(`ripple brain could not load its state: ${deps.error.message}`);
    return apiError('INTERNAL', 'brain is not configured');
  }
  return handleBrainRequest(deps.value, request);
}

const jobSchema = z.object({ body: z.object({ key: analysisKeySchema }) });

export async function runAnalysis(event: unknown, context: unknown): Promise<void> {
  const job = decodeValue(jobSchema, event);
  if (!job.ok) {
    console.error(`ripple brain dropped a malformed analysis job: ${job.error.message}`);
    return;
  }
  const { key } = job.value.body;
  const record = await store.getAnalysis(key);
  const author = record !== null && record.state !== 'COMPLETE' ? record.request.pullRequest.authorAccountId : null;

  const deps = await loadBrainDeps(context, author);
  if (!deps.ok) {
    console.error(`ripple brain could not load its state: ${deps.error.message}`);
    return;
  }
  const outcome = await runAnalysisJob(deps.value, key);
  console.log(
    outcome.kind === 'DONE'
      ? `analysis ${outcome.verdict.status} for PR ${key.prId} @ ${key.headSha} (pushed: ${outcome.pushed})`
      : `analysis skipped: ${outcome.reason}`,
  );
  if (outcome.kind === 'DONE') for (const line of describeVerdict(outcome.verdict)) console.log(`  ${line}`);
}

/** Jira `avi:jira:updated:issue`: a risk officer moving an override request releases the gate. */
export async function onIssueUpdated(event: unknown, context: unknown): Promise<void> {
  const deps = await loadBrainDeps(context, null);
  if (!deps.ok) {
    console.error(`ripple brain could not load its state: ${deps.error.message}`);
    return;
  }
  await handleIssueUpdated(deps.value, event);
}

/** One line per downstream space: how ownership resolved and who may sign. Names only, no ids. */
function describeVerdict(verdict: Verdict): string[] {
  if (verdict.status === 'FAILED') return [`failed ${verdict.error.code}: ${verdict.error.message}`];
  const spaces = verdict.signoffRequirements.map((requirement) => {
    const owners = requirement.ownership.teams.map((team) => team.displayName).join(', ') || requirement.ownership.lead?.displayName || 'none';
    const roster =
      requirement.roster.status === 'VERIFIED'
        ? `VERIFIED roster of ${requirement.roster.members.length}: ${requirement.roster.members.map((member) => member.displayName).join(', ')}`
        : `DEGRADED roster (${requirement.roster.reason})`;
    return `${requirement.spaceKey}: owners ${owners} via ${requirement.ownership.source}; ${roster}`;
  });
  const narrative = verdict.narrative.status === 'GROUNDED' ? `narrative GROUNDED (${verdict.narrative.breakingLikelihood})` : `narrative UNAVAILABLE (${verdict.narrative.reason})`;
  return spaces.length === 0 ? ['no downstream sign-off required', narrative] : [...spaces, narrative];
}
