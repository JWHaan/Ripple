/**
 * `@forge/resolver` adapter for the Ripple admin page. Every method first checks that the viewer
 * holds Jira ADMINISTER (inside admin.ts and agent-access.ts, via the check built here). The viewer
 * comes from the Forge invocation, never from the payload.
 */
import api, { route, webTrigger } from '@forge/api';
import ResolverExport from '@forge/resolver';
import { decodeValue, errorMessage, parseAccountId, type AccountId } from '@ripple/contracts';
import { z } from 'zod';
import { adminView, createCode, saveSettingsFromAdmin, unpairFromAdmin } from '../admin.ts';
import { agentAccess, issueAgentToken, revokeAgentToken, type AgentAccessDeps } from '../agent-access.ts';
import { MCP_PATH } from '../mcp/protocol.ts';
import type { BrainDeps } from '../ports.ts';
import { issueCliToken, reprobaseAdmin, revokeCliToken, saveMode, type ReprobaseAdminDeps } from '../reprobase-admin.ts';
import type { AdminResolverApi, AdminView, AgentAccessResolverApi, AgentAccessView, ReprobaseAdminResolverApi, ReprobaseAdminView } from '../ui-contract.ts';
import { loadBrainDeps } from './deps.ts';
import { capsuleTokenStore, reprobaseConfigStore } from './reprobase-store.ts';
import { tokenStore } from './token-store.ts';

type ResolverClass = typeof ResolverExport;
/**
 * `@forge/resolver` is CommonJS with `exports.default = Resolver`. This package is ESM, and
 * Node's (and esbuild's) interop hands a default import of CommonJS the whole
 * `module.exports`, so the class sits one level down. Typed for both shapes.
 */
const Resolver: ResolverClass = (ResolverExport as unknown as { readonly default?: ResolverClass }).default ?? ResolverExport;

/** The module key of Brain's own web trigger (manifest: webtrigger key `brain-api`). */
const BRAIN_WEBTRIGGER_KEY = 'brain-api';
/** The module key of the agent endpoint (manifest: webtrigger key `mcp-api`). */
const MCP_WEBTRIGGER_KEY = 'mcp-api';
/** The module key of the Reprobase capsule API (manifest: webtrigger key `reprobase-api`). */
const REPROBASE_WEBTRIGGER_KEY = 'reprobase-api';

const permissions = z.object({ permissions: z.object({ ADMINISTER: z.object({ havePermission: z.boolean() }) }) });

/** Jira's answer to "may this viewer administer apps?", asked as the viewer. Throws when unknown. */
async function isAdministrator(): Promise<boolean> {
  const response = await api.asUser().requestJira(route`/rest/api/3/mypermissions?permissions=ADMINISTER`);
  if (!response.ok) throw new Error(`mypermissions: HTTP ${response.status}`);
  const decoded = decodeValue(permissions, await response.json());
  if (!decoded.ok) throw new Error(`mypermissions: ${decoded.error.message}`);
  return decoded.value.permissions.ADMINISTER.havePermission;
}

const unavailable = (message: string): AdminView => ({ status: 'UNAVAILABLE', message });
const agentsUnavailable = (message: string): AgentAccessView => ({ status: 'UNAVAILABLE', message });

const agentDeps = (brain: BrainDeps): AgentAccessDeps => ({
  tokens: tokenStore,
  brain,
  endpoint: async () => `${(await webTrigger.getUrl(MCP_WEBTRIGGER_KEY)).replace(/\/+$/, '')}${MCP_PATH}`,
});

const reprobaseUnavailable = (message: string): ReprobaseAdminView => ({ status: 'UNAVAILABLE', message });

const reprobaseDeps = (brain: BrainDeps): ReprobaseAdminDeps => ({
  config: reprobaseConfigStore,
  tokens: capsuleTokenStore,
  brain,
  endpoint: async () => `${(await webTrigger.getUrl(REPROBASE_WEBTRIGGER_KEY)).replace(/\/+$/, '')}/v1`,
});

const invocation = z.object({ accountId: z.string() });

/** The person a token will act for. Forge vouches for the context; the payload is never consulted. */
function viewerOf(context: unknown): AccountId | null {
  const decoded = decodeValue(invocation, context);
  return decoded.ok ? parseAccountId(decoded.value.accountId) : null;
}

const resolver = new Resolver()
  .define<unknown, AdminResolverApi['getAdmin']['result']>('getAdmin', async () => {
    const deps = await loadBrainDeps(null, null);
    if (!deps.ok) return unavailable('Ripple could not read its configuration.');
    try {
      return await adminView(deps.value, isAdministrator);
    } catch (cause) {
      console.error('admin getAdmin failed', errorMessage(cause));
      return unavailable('Ripple hit an internal error.');
    }
  })
  .define<unknown, AdminResolverApi['generateCode']['result']>('generateCode', async () => {
    const deps = await loadBrainDeps(null, null);
    if (!deps.ok) return { ok: false, message: 'Ripple could not read its configuration.' };
    try {
      const brainUrl = await webTrigger.getUrl(BRAIN_WEBTRIGGER_KEY);
      return await createCode(deps.value, isAdministrator, brainUrl);
    } catch (cause) {
      console.error('admin generateCode failed', errorMessage(cause));
      return { ok: false, message: 'Ripple hit an internal error creating the code.' };
    }
  })
  .define<AdminResolverApi['unpair']['payload'], AdminResolverApi['unpair']['result']>('unpair', async ({ payload }) => {
    const deps = await loadBrainDeps(null, null);
    if (!deps.ok) return { ok: false, message: 'Ripple could not read its configuration.', view: unavailable('Ripple could not read its configuration.') };
    try {
      return await unpairFromAdmin(deps.value, isAdministrator, payload.force === true);
    } catch (cause) {
      console.error('admin unpair failed', errorMessage(cause));
      return { ok: false, message: 'Ripple hit an internal error unpairing.', view: unavailable('Ripple hit an internal error.') };
    }
  })
  .define<AdminResolverApi['saveSettings']['payload'], AdminResolverApi['saveSettings']['result']>('saveSettings', async ({ payload }) => {
    const deps = await loadBrainDeps(null, null);
    if (!deps.ok) return { ok: false, message: 'Ripple could not read its configuration.', view: unavailable('Ripple could not read its configuration.') };
    try {
      return await saveSettingsFromAdmin(deps.value, isAdministrator, payload);
    } catch (cause) {
      console.error('admin saveSettings failed', errorMessage(cause));
      return { ok: false, message: 'Ripple hit an internal error saving settings.', view: unavailable('Ripple hit an internal error.') };
    }
  })
  .define<unknown, AgentAccessResolverApi['getAgentAccess']['result']>('getAgentAccess', async () => {
    const deps = await loadBrainDeps(null, null);
    if (!deps.ok) return agentsUnavailable('Ripple could not read its configuration.');
    try {
      return await agentAccess(agentDeps(deps.value), isAdministrator);
    } catch (cause) {
      console.error('admin getAgentAccess failed', errorMessage(cause));
      return agentsUnavailable('Ripple hit an internal error.');
    }
  })
  .define<unknown, AgentAccessResolverApi['issueAgentToken']['result']>('issueAgentToken', async ({ context, payload }) => {
    const deps = await loadBrainDeps(null, null);
    if (!deps.ok) return { ok: false, message: 'Ripple could not read its configuration.', token: null, view: agentsUnavailable('Ripple could not read its configuration.') };
    try {
      return await issueAgentToken(agentDeps(deps.value), isAdministrator, viewerOf(context), payload);
    } catch (cause) {
      console.error('admin issueAgentToken failed', errorMessage(cause));
      return { ok: false, message: 'Ripple hit an internal error creating the token.', token: null, view: agentsUnavailable('Ripple hit an internal error.') };
    }
  })
  .define<unknown, AgentAccessResolverApi['revokeAgentToken']['result']>('revokeAgentToken', async ({ context, payload }) => {
    const deps = await loadBrainDeps(null, null);
    if (!deps.ok) return { ok: false, message: 'Ripple could not read its configuration.', view: agentsUnavailable('Ripple could not read its configuration.') };
    try {
      return await revokeAgentToken(agentDeps(deps.value), isAdministrator, viewerOf(context), payload);
    } catch (cause) {
      console.error('admin revokeAgentToken failed', errorMessage(cause));
      return { ok: false, message: 'Ripple hit an internal error revoking the token.', view: agentsUnavailable('Ripple hit an internal error.') };
    }
  });

const reprobaseResolver = resolver
  .define<unknown, ReprobaseAdminResolverApi['getReprobase']['result']>('getReprobase', async () => {
    const deps = await loadBrainDeps(null, null);
    if (!deps.ok) return reprobaseUnavailable('Ripple could not read its configuration.');
    try {
      return await reprobaseAdmin(reprobaseDeps(deps.value), isAdministrator);
    } catch (cause) {
      console.error('admin getReprobase failed', errorMessage(cause));
      return reprobaseUnavailable('Reprobase hit an internal error.');
    }
  })
  .define<unknown, ReprobaseAdminResolverApi['saveMode']['result']>('saveMode', async ({ context, payload }) => {
    const deps = await loadBrainDeps(null, null);
    if (!deps.ok) return { ok: false, message: 'Ripple could not read its configuration.', view: reprobaseUnavailable('Ripple could not read its configuration.') };
    try {
      return await saveMode(reprobaseDeps(deps.value), isAdministrator, viewerOf(context), payload);
    } catch (cause) {
      console.error('admin saveMode failed', errorMessage(cause));
      return { ok: false, message: 'Reprobase hit an internal error saving the mode.', view: reprobaseUnavailable('Reprobase hit an internal error.') };
    }
  })
  .define<unknown, ReprobaseAdminResolverApi['issueCliToken']['result']>('issueCliToken', async ({ context, payload }) => {
    const deps = await loadBrainDeps(null, null);
    if (!deps.ok) return { ok: false, message: 'Ripple could not read its configuration.', token: null, view: reprobaseUnavailable('Ripple could not read its configuration.') };
    try {
      return await issueCliToken(reprobaseDeps(deps.value), isAdministrator, viewerOf(context), payload);
    } catch (cause) {
      console.error('admin issueCliToken failed', errorMessage(cause));
      return { ok: false, message: 'Reprobase hit an internal error creating the token.', token: null, view: reprobaseUnavailable('Reprobase hit an internal error.') };
    }
  })
  .define<unknown, ReprobaseAdminResolverApi['revokeCliToken']['result']>('revokeCliToken', async ({ context, payload }) => {
    const deps = await loadBrainDeps(null, null);
    if (!deps.ok) return { ok: false, message: 'Ripple could not read its configuration.', view: reprobaseUnavailable('Ripple could not read its configuration.') };
    try {
      return await revokeCliToken(reprobaseDeps(deps.value), isAdministrator, viewerOf(context), payload);
    } catch (cause) {
      console.error('admin revokeCliToken failed', errorMessage(cause));
      return { ok: false, message: 'Reprobase hit an internal error revoking the token.', view: reprobaseUnavailable('Reprobase hit an internal error.') };
    }
  });

export const adminResolver = reprobaseResolver.getDefinitions();
