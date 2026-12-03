/**
 * Wires the real Forge adapters. Pairing state is read from Forge secrets on every invocation, so
 * an unpaired or re-paired installation is never served with a stale key. Nothing comes from env.
 */
import { Queue } from '@forge/events';
import { err, errorMessage, ok, type AccountId, type Result } from '@ripple/contracts';
import { phaseOf } from '../pairing.ts';
import type { BrainDeps, JobQueue } from '../ports.ts';
import { ANALYSIS_QUEUE } from '../types.ts';
import { issueComments } from './comments.ts';
import { gateClient } from './gate-client.ts';
import { jiraSpaces } from './jira-spaces.ts';
import { narrativeModel } from './llm.ts';
import { consentTasks, riskTickets } from './risk-tickets.ts';
import { store } from './store.ts';
import { teamGraph } from './team-graph.ts';

export type ConfigError = { readonly kind: 'STORAGE_UNAVAILABLE'; readonly message: string };

const LLM_MODEL_ENV = 'RIPPLE_LLM_MODEL';

const queue: JobQueue = {
  async enqueue(key): Promise<Result<void, string>> {
    try {
      await new Queue({ key: ANALYSIS_QUEUE }).push({ body: { key } });
      return ok(undefined);
    } catch (cause) {
      return err(errorMessage(cause));
    }
  },
};

/** `ari:cloud:jira::site/{cloudId}` -> `{cloudId}`. The site comes from the invocation only. */
export function cloudIdFromContext(context: unknown): string | null {
  const installContext =
    typeof context === 'object' && context !== null && 'installContext' in context ? context.installContext : undefined;
  const match = typeof installContext === 'string' ? /::site\/([0-9a-f-]+)$/i.exec(installContext) : null;
  return match?.[1] ?? null;
}

/**
 * @param actAs the person impersonated for Teamwork Graph reads: the pull request author in the
 *              consumer, the person an agent acts for in the agent tools. Web triggers that serve
 *              Gate pass null and never touch the graph.
 */
export async function loadBrainDeps(context: unknown, actAs: AccountId | null): Promise<Result<BrainDeps, ConfigError>> {
  try {
    // Read on every call: a pairing that was just confirmed or removed must apply at once.
    const record = await store.getPairing();
    const cloudId = cloudIdFromContext(context);
    return ok({
      store,
      queue,
      spaces: jiraSpaces,
      graph: teamGraph(actAs, cloudId),
      graphAs: (actor) => teamGraph(actor, cloudId),
      // Optional model id only; the default is the first active model. Not a per-site setting.
      model: narrativeModel(process.env[LLM_MODEL_ENV]),
      gate: gateClient(record),
      tickets: riskTickets(store),
      consentTasks,
      comments: issueComments,
      pairing: phaseOf(record),
      verifyKeys: record === null ? [] : [record.key],
      signingKey: record?.key ?? null,
      workspaceUuid: record?.workspaceUuid ?? null,
      now: () => new Date(),
    });
  } catch (cause) {
    return err({ kind: 'STORAGE_UNAVAILABLE', message: errorMessage(cause) });
  }
}
