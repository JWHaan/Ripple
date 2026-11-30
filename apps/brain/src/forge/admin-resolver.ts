/**
 * `@forge/resolver` adapter for the Ripple admin page. Every method first checks that the viewer
 * holds Jira ADMINISTER (inside admin.ts, via the check built here). The viewer comes from the
 * Forge invocation, never from the payload.
 */
import api, { route, webTrigger } from '@forge/api';
import ResolverExport from '@forge/resolver';
import { decodeValue, errorMessage } from '@ripple/contracts';
import { z } from 'zod';
import { adminView, createCode, saveSettingsFromAdmin, unpairFromAdmin } from '../admin.ts';
import type { AdminResolverApi, AdminView } from '../ui-contract.ts';
import { loadBrainDeps } from './deps.ts';

type ResolverClass = typeof ResolverExport;
/**
 * `@forge/resolver` is CommonJS with `exports.default = Resolver`. This package is ESM, and
 * Node's (and esbuild's) interop hands a default import of CommonJS the whole
 * `module.exports`, so the class sits one level down. Typed for both shapes.
 */
const Resolver: ResolverClass = (ResolverExport as unknown as { readonly default?: ResolverClass }).default ?? ResolverExport;

/** The module key of Brain's own web trigger (manifest: webtrigger key `brain-api`). */
const BRAIN_WEBTRIGGER_KEY = 'brain-api';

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
  });

export const adminResolver = resolver.getDefinitions();
