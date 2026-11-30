/**
 * Admin page logic: pairing and settings. Every entry point first asks whether the viewer holds
 * Jira ADMINISTER. The check is injected so the logic stays pure; forge/admin-resolver.ts supplies it.
 */
import { audit } from './audit.ts';
import { generateCode as issueCode, unpair as unpairGate } from './pairing.ts';
import type { BrainDeps } from './ports.ts';
import { parseSettings } from './settings.ts';
import type { AdminResult, AdminView } from './ui-contract.ts';

/** Asks Jira whether the viewer holds ADMINISTER. Throws if Jira cannot say. */
export type AdminCheck = () => Promise<boolean>;

const DENIED: AdminView = { status: 'FORBIDDEN', message: 'Only Jira administrators can manage Ripple.' };
const UNAVAILABLE = (message: string): AdminView => ({ status: 'UNAVAILABLE', message });

/** Runs `action` for an administrator; anything else gets `refused` with a view that says why. */
async function asAdmin<T>(isAdmin: AdminCheck, action: () => Promise<T>, refused: (view: AdminView) => T): Promise<T> {
  let admin: boolean;
  try {
    admin = await isAdmin();
  } catch (cause) {
    console.error(`admin check failed: ${cause instanceof Error ? cause.message : String(cause)}`);
    return refused(UNAVAILABLE('Ripple could not confirm your Jira permissions.'));
  }
  return admin ? action() : refused(DENIED);
}

async function viewFor(deps: BrainDeps): Promise<AdminView> {
  const record = await deps.store.getPairing();
  return {
    status: 'READY',
    pairing: { status: record?.status ?? 'UNPAIRED', workspaceUuid: record?.workspaceUuid ?? null, pairedAt: record?.pairedAt ?? null },
    settings: await deps.store.getSettings(),
  };
}

export async function adminView(deps: BrainDeps, isAdmin: AdminCheck): Promise<AdminView> {
  return asAdmin(isAdmin, () => viewFor(deps), (view) => view);
}

export type CodeResult = { readonly ok: true; readonly connection: string; readonly expiresAt: string } | { readonly ok: false; readonly message: string };

export async function createCode(deps: BrainDeps, isAdmin: AdminCheck, brainUrl: string): Promise<CodeResult> {
  return asAdmin<CodeResult>(
    isAdmin,
    async () => {
      const issued = await issueCode(deps, brainUrl);
      if (issued.ok) return { ok: true, connection: issued.value.connection, expiresAt: issued.value.expiresAt };
      return {
        ok: false,
        message: issued.error === 'ALREADY_PAIRED' ? 'Ripple is already paired. Unpair it before pairing again.' : 'This Brain URL is not a Forge web trigger, so pairing cannot start.',
      };
    },
    (view) => ({ ok: false, message: view.status === 'READY' ? 'Not permitted.' : view.message }),
  );
}

export async function unpairFromAdmin(deps: BrainDeps, isAdmin: AdminCheck, force: boolean): Promise<AdminResult> {
  return asAdmin<AdminResult>(
    isAdmin,
    async () => {
      const result = await unpairGate(deps, force);
      if (!result.ok) {
        const why = result.error === 'GATE_UNREACHABLE' ? 'Bitbucket could not be reached' : 'Bitbucket did not confirm the unpairing';
        return { ok: false, message: `${why}. Retry, or force the unpairing if Bitbucket is gone for good.`, view: await viewFor(deps) };
      }
      const message = result.value.gateConfirmed ? 'Unpaired from both sides.' : 'Unpaired here. Bitbucket was not reached; remove its pairing there too.';
      return { ok: true, message, view: await viewFor(deps) };
    },
    (view) => ({ ok: false, message: view.status === 'READY' ? 'Not permitted.' : view.message, view }),
  );
}

export async function saveSettingsFromAdmin(deps: BrainDeps, isAdmin: AdminCheck, payload: unknown): Promise<AdminResult> {
  return asAdmin<AdminResult>(
    isAdmin,
    async () => {
      const parsed = parseSettings(payload);
      if (!parsed.ok) return { ok: false, message: `Settings not saved: ${parsed.error}`, view: await viewFor(deps) };
      // Who may override is as sensitive as an override, so the change itself is on the record.
      const { riskOfficers, overrideStatus, riskProjectKey } = parsed.value;
      await audit(deps.store, deps.signingKey, 'SETTINGS_CHANGED', { riskOfficers: riskOfficers.join(','), overrideStatus, riskProjectKey }, deps.now());
      await deps.store.putSettings(parsed.value);
      return { ok: true, message: 'Settings saved.', view: await viewFor(deps) };
    },
    (view) => ({ ok: false, message: view.status === 'READY' ? 'Not permitted.' : view.message, view }),
  );
}
