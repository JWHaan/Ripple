/**
 * Settings page resolver: shows and changes this workspace's pairing with Jira. The workspace is
 * taken only from the Forge invocation context; if it cannot be established, nothing happens.
 */
import ResolverExport from '@forge/resolver';
import { fetch, webTrigger } from '@forge/api';
import { errorMessage, type WorkspaceUuid } from '@ripple/contracts';
import { z } from 'zod';
import { workspaceOfInvocation } from '../context.ts';
import { brainHostOf, newNonce, pairGate } from '../pairing.ts';
import type { PairingRecord } from '../types.ts';
import type { PairingView } from '../ui-contract.ts';
import { pairingStore } from './store.ts';

type ResolverClass = typeof ResolverExport;
/** Same CommonJS interop as panel-resolver.ts: the class sits one level down under `default`. */
const Resolver: ResolverClass = (ResolverExport as unknown as { readonly default?: ResolverClass }).default ?? ResolverExport;

const unavailable = (message: string): PairingView => ({ status: 'UNAVAILABLE', message });

const payloadSchema = z.object({ connection: z.string().trim().min(1).max(600) });

function viewOf(record: PairingRecord | null, workspaceUuid: WorkspaceUuid): PairingView {
  if (record === null) return { status: 'UNPAIRED' };
  if (record.workspaceUuid !== workspaceUuid) return unavailable('This Ripple installation is paired with a different workspace.');
  if (record.status === 'PENDING') return { status: 'PENDING', workspaceUuid: record.workspaceUuid };
  return {
    status: 'ACTIVE',
    workspaceUuid: record.workspaceUuid,
    brainHost: brainHostOf(record.brainUrl),
    pairedAt: record.pairedAt ?? '',
  };
}

const NO_WORKSPACE = 'Ripple could not identify this workspace from Bitbucket, so it will not change the pairing.';

const resolver = new Resolver()
  .define<unknown, PairingView>('getPairing', async ({ context }) => {
    const workspaceUuid = workspaceOfInvocation(context);
    if (workspaceUuid === null) return unavailable(NO_WORKSPACE);
    try {
      return viewOf(await pairingStore.read(), workspaceUuid);
    } catch (cause) {
      console.error('settings getPairing failed', errorMessage(cause));
      return unavailable('Ripple could not read its pairing right now.');
    }
  })
  .define<unknown, { readonly ok: boolean; readonly message: string; readonly view: PairingView }>('pair', async ({ context, payload }) => {
    const workspaceUuid = workspaceOfInvocation(context);
    const fail = (message: string, view: PairingView) => ({ ok: false, message, view });
    if (workspaceUuid === null) return fail(NO_WORKSPACE, unavailable(NO_WORKSPACE));
    const parsed = payloadSchema.safeParse(payload);
    if (!parsed.success) return fail('Paste the connection string from Ripple\'s Jira settings.', viewOf(null, workspaceUuid));
    try {
      const result = await pairGate(
        { store: pairingStore, post: (url, init) => fetch(url, init), now: () => new Date(), nonce: newNonce },
        parsed.data.connection,
        workspaceUuid,
        // Only asked for once the connection string has parsed: a bad string makes no call at all.
        () => webTrigger.getUrl('gate-api'),
      );
      if (!result.ok) {
        console.log(`settings pair refused: ${result.error.kind}`);
        return fail(result.error.message, viewOf(await pairingStore.read(), workspaceUuid));
      }
      console.log(`settings pair confirmed for workspace ${workspaceUuid}`);
      return { ok: true, message: `Paired with ${brainHostOf(result.value.brainUrl)}.`, view: viewOf(result.value, workspaceUuid) };
    } catch (cause) {
      console.error('settings pair failed', errorMessage(cause));
      return fail('Ripple hit an internal error pairing. Try again shortly.', unavailable('Ripple hit an internal error pairing.'));
    }
  });

export const settingsResolver = resolver.getDefinitions();
