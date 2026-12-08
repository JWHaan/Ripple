/**
 * Rovo actions: the Forge side of mcp/rovo.ts. The caller comes from the second argument, which
 * Forge fills in; the first one is whatever the model sent.
 */
import api, { NeedsAuthenticationError, route } from '@forge/api';
import { decodeValue, err, errorMessage, ok, type CapsuleToolName, type JiraIssueKey, type McpToolName, type Result, type SpaceKey } from '@ripple/contracts';
import { z } from 'zod';
import { capsuleToolRunner } from '../mcp/capsule-tools.ts';
import { runRovoAction, runRovoCapsuleAction, type RovoCapsulePorts, type RovoPorts } from '../mcp/rovo.ts';
import { claimCall } from '../mcp/tokens.ts';
import { toolRunner } from '../mcp/tools.ts';
import { loadCapsuleDeps } from './capsule-store.ts';
import { loadBrainDeps } from './deps.ts';
import { tokenStore } from './token-store.ts';

const permissions = z.object({ permissions: z.object({ BROWSE_PROJECTS: z.object({ havePermission: z.boolean() }) }) });

/** Asked as the person chatting, with no account id: there is no other account this could answer for. */
async function mayBrowse(spaceKey: SpaceKey): Promise<Result<boolean, string>> {
  try {
    const response = await api.asUser().requestJira(route`/rest/api/3/mypermissions?projectKey=${spaceKey}&permissions=BROWSE_PROJECTS`);
    // Jira's answers for a space that does not exist, and for one this person cannot see.
    if ([401, 403, 404].includes(response.status)) return ok(false);
    if (!response.ok) return err(`mypermissions: HTTP ${response.status}`);
    const decoded = decodeValue(permissions, await response.json());
    return decoded.ok ? ok(decoded.value.permissions.BROWSE_PROJECTS.havePermission) : err(`mypermissions: ${decoded.error.message}`);
  } catch (cause) {
    return err(`mypermissions: ${errorMessage(cause)}`);
  }
}

const action =
  (name: McpToolName) =>
  async (payload: unknown, context: unknown): Promise<unknown> => {
    let consent: unknown = null;
    const ports: RovoPorts = {
      mayBrowse,
      async canAskJira() {
        try {
          return (await api.asUser().requestJira(route`/rest/api/3/mypermissions?permissions=BROWSE_PROJECTS`)).ok;
        } catch (cause) {
          if (cause instanceof NeedsAuthenticationError) consent = cause;
          return false;
        }
      },
      allowCall: (callerId) => claimCall(tokenStore, callerId, new Date()),
      async toolsFor(accountId) {
        const deps = await loadBrainDeps(context, accountId);
        return deps.ok ? ok(toolRunner(deps.value)) : err(deps.error.message);
      },
    };
    const answer = await runRovoAction(ports, name, payload, context);
    // Forge asks the person to let the app act for them when this reaches it. It depends on no repository.
    if (consent !== null) throw consent;
    return answer;
  };

export const getBlockingPoliciesAction = action('ripple_get_blocking_policies');
export const simulateImpactAction = action('ripple_simulate_impact');
export const petitionConsentAction = action('ripple_petition_consent');

/** Asked as the person chatting: Jira answers 404 for an issue that does not exist and for one they cannot see. */
async function mayReadIssue(issueKey: JiraIssueKey): Promise<Result<boolean, string>> {
  try {
    const response = await api.asUser().requestJira(route`/rest/api/3/issue/${issueKey}?fields=summary`);
    if ([401, 403, 404].includes(response.status)) return ok(false);
    return response.ok ? ok(true) : err(`issue: HTTP ${response.status}`);
  } catch (cause) {
    return err(`issue: ${errorMessage(cause)}`);
  }
}

const capsuleAction =
  (name: CapsuleToolName) =>
  async (payload: unknown, context: unknown): Promise<unknown> => {
    let consent: unknown = null;
    const ports: RovoCapsulePorts = {
      mayReadIssue,
      async canAskJira() {
        try {
          return (await api.asUser().requestJira(route`/rest/api/3/mypermissions?permissions=BROWSE_PROJECTS`)).ok;
        } catch (cause) {
          if (cause instanceof NeedsAuthenticationError) consent = cause;
          return false;
        }
      },
      allowCall: (callerId) => claimCall(tokenStore, callerId, new Date()),
      capsules: async () => capsuleToolRunner(await loadCapsuleDeps()),
    };
    const answer = await runRovoCapsuleAction(ports, name, payload, context);
    if (consent !== null) throw consent;
    return answer;
  };

export const getCapsuleAction = capsuleAction('reprobase_get_capsule');
export const listCapsulesAction = capsuleAction('reprobase_list_capsules');
export const rerunCapsuleAction = capsuleAction('reprobase_rerun_capsule');
