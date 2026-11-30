/**
 * Ripple Gate — Forge entry points. Each export is referenced by `handler: index.<name>`
 * in manifest.yml. All logic lives in the modules these delegate to.
 *
 * Every entry point first establishes the pairing from KVS. With no pairing, the merge check
 * fails and the web trigger answers NOT_PAIRED; nothing is ever read from the environment.
 */
import { apiError, errorMessage, type WebTriggerRequestShape, type WebTriggerResponseShape } from '@ripple/contracts';
import { loadGate } from './forge/deps.ts';
import { panelResolver as panelResolverDefinitions } from './forge/panel-resolver.ts';
import { settingsResolver as settingsResolverDefinitions } from './forge/settings-resolver.ts';
import { evaluateMergeCheck, toMergeCheckResponse, unpairedOutcome, type MergeCheckOutcome } from './merge-check.ts';
import { handlePullRequestEvent } from './pr-hook.ts';
import { handleGateRequest } from './router.ts';
import type { MergeCheckEvent, MergeCheckResponse, PullRequestEvent } from './types.ts';

export async function onPullRequestEvent(event: PullRequestEvent): Promise<void> {
  console.log(`pr event ${event.eventType} pr=${event.pullrequest?.id} repo=${event.repository?.uuid}`);
  let loaded;
  try {
    loaded = await loadGate();
  } catch (cause) {
    console.error(`ripple gate could not load its pairing: ${errorMessage(cause)}`);
    return;
  }
  if (loaded.kind === 'UNPAIRED') {
    console.log('ripple gate is not paired; pull request event ignored');
    return;
  }
  const result = await handlePullRequestEvent(loaded.deps, event);
  if (!result.ok) console.error('ripple gate ignored a malformed pull request event');
  else if (result.value.kind === 'BITBUCKET_UNAVAILABLE') console.error(`ripple gate: ${result.value.error.message}`);
  else if (result.value.kind === 'NOT_PAIRED' || result.value.kind === 'WRONG_WORKSPACE') console.log(`ripple gate ignored the event: ${result.value.message}`);
}

export async function runMergeCheck(event: MergeCheckEvent): Promise<MergeCheckResponse> {
  let outcome: MergeCheckOutcome;
  try {
    const loaded = await loadGate();
    // Fail closed: an unpaired gate must not wave merges through.
    outcome = loaded.kind === 'UNPAIRED' ? unpairedOutcome() : await evaluateMergeCheck(loaded.deps, event);
  } catch (cause) {
    outcome = { status: 'FAILED', state: null, message: `Ripple could not establish its state: ${errorMessage(cause)}` };
  }
  console.log(`merge check ${event.trigger?.type} pr=${event.pullrequest?.id} -> ${outcome.status} (${outcome.state ?? 'no record'}): ${outcome.message}`);
  return toMergeCheckResponse(outcome);
}

export async function gateApi(request: WebTriggerRequestShape): Promise<WebTriggerResponseShape> {
  let loaded;
  try {
    loaded = await loadGate();
  } catch {
    return apiError('INTERNAL', 'gate could not load its pairing');
  }
  if (loaded.kind === 'UNPAIRED') return apiError('NOT_PAIRED', 'this gate is not paired with Jira');
  return handleGateRequest(loaded.deps, request);
}

/** PR overview panel resolver (Custom UI in src/frontend). */
export const panelResolver = panelResolverDefinitions;
/** Settings page resolver (Custom UI in src/settings-ui): shows and changes the Jira pairing. */
export const settingsResolver = settingsResolverDefinitions;
