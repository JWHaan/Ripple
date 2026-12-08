/**
 * Wires the MCP endpoint to Forge. Brain's own dependencies are loaded only after a token was
 * accepted and only for a tool call, acting as the person the token was issued by.
 */
import { err, type McpToolError, type WebTriggerRequestShape, type WebTriggerResponseShape, type WorkspaceUuid } from '@ripple/contracts';
import { capsuleToolRunner, tokenCapsuleAccess } from '../mcp/capsule-tools.ts';
import { handleMcp } from '../mcp/protocol.ts';
import { authenticateToken, claimCall } from '../mcp/tokens.ts';
import { toolRunner } from '../mcp/tools.ts';
import { loadCapsuleDeps } from './capsule-store.ts';
import { loadBrainDeps } from './deps.ts';
import { store } from './store.ts';
import { tokenStore } from './token-store.ts';

const now = (): Date => new Date();
const UNREADABLE: McpToolError = { code: 'UPSTREAM_UNAVAILABLE', message: 'Ripple could not read its configuration. Try again.', retryable: true };
const NOT_PAIRED: McpToolError = { code: 'NOT_PAIRED', message: 'Ripple is not paired with a Bitbucket workspace.', retryable: false };

export async function mcpApi(request: WebTriggerRequestShape, context: unknown): Promise<WebTriggerResponseShape> {
  let pairedWith: WorkspaceUuid | null = null;
  return handleMcp(
    {
      async authenticate(bearer) {
        const pairing = await store.getPairing();
        pairedWith = pairing?.status === 'ACTIVE' ? pairing.workspaceUuid : null;
        return authenticateToken(tokenStore, { now, workspaceUuid: pairedWith }, bearer);
      },
      allowCall: (tokenId) => claimCall(tokenStore, tokenId, now()),
      async run(principal, name, args) {
        const deps = await loadBrainDeps(context, principal.onBehalfOf);
        if (!deps.ok) return err(UNREADABLE);
        // Loading reads the pairing again: the token was accepted for one workspace, not for a new one.
        if (deps.value.workspaceUuid !== pairedWith) return err(NOT_PAIRED);
        return toolRunner(deps.value)(principal, name, args);
      },
      // The token itself was checked against the pairing; capsules need nothing more of it.
      async runCapsule(principal, name, args) {
        return capsuleToolRunner(await loadCapsuleDeps())(tokenCapsuleAccess(principal), name, args);
      },
      log: (line) => console.log(line),
    },
    request,
  );
}
