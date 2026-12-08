/**
 * Admin page logic for Reprobase: the mode switch (Demo Lab or Live) and CLI tokens. As in
 * admin.ts, every entry point first asks whether the viewer holds Jira ADMINISTER; the check is
 * injected so this stays pure. The Live secret is written to secret storage and never read back.
 */
import { decodeValue, errorMessage, type AccountId } from '@ripple/contracts';
import { z } from 'zod';
import type { AdminCheck } from './admin.ts';
import { audit } from './audit.ts';
import { issueCapsuleToken, listCapsuleTokens, revokeCapsuleToken, type CapsuleTokenRecord, type CapsuleTokenStore } from './capsule-tokens.ts';
import type { BrainDeps } from './ports.ts';
import { parseModeChange, type ReprobaseConfigStore } from './reprobase-config.ts';
import type { AuditDetail } from './types.ts';
import type { ReprobaseAdminResolverApi, ReprobaseAdminResult, ReprobaseAdminView } from './ui-contract.ts';

export interface ReprobaseAdminDeps {
  readonly config: ReprobaseConfigStore;
  readonly tokens: CapsuleTokenStore;
  readonly brain: Pick<BrainDeps, 'store' | 'signingKey' | 'now'>;
  /** The capsule API's public URL. Asked for only once the viewer is known to be an admin. */
  readonly endpoint: () => Promise<string>;
}

type Issued = ReprobaseAdminResolverApi['issueCliToken']['result'];
type Refusal = Extract<ReprobaseAdminView, { readonly message: string }>;

async function asAdmin<T>(isAdmin: AdminCheck, action: () => Promise<T>, refused: (view: Refusal) => T): Promise<T> {
  let admin: boolean;
  try {
    admin = await isAdmin();
  } catch (cause) {
    console.error(`admin check failed: ${errorMessage(cause)}`);
    return refused({ status: 'UNAVAILABLE', message: 'Reprobase could not confirm your Jira permissions.' });
  }
  return admin ? action() : refused({ status: 'FORBIDDEN', message: 'Only Jira administrators can manage Reprobase.' });
}

async function viewFor(deps: ReprobaseAdminDeps): Promise<ReprobaseAdminView> {
  const [config, secretSet, endpoint, tokens] = await Promise.all([deps.config.getConfig(), deps.config.hasSecret(), deps.endpoint(), listCapsuleTokens(deps.tokens, deps.brain.now())]);
  return { status: 'READY', mode: config.mode, exportUrl: config.exportUrl, secretSet, endpoint, tokens };
}

/** After a change: the change stands, so failing to list must not hide its result. */
async function viewAfter(deps: ReprobaseAdminDeps): Promise<ReprobaseAdminView> {
  try {
    return await viewFor(deps);
  } catch (cause) {
    console.error(`reprobase admin could not be listed: ${errorMessage(cause)}`);
    return { status: 'UNAVAILABLE', message: 'Reprobase could not read its settings.' };
  }
}

const refusedResult = (view: Refusal): ReprobaseAdminResult => ({ ok: false, message: view.message, view });
const tokenDetail = ({ id, label, issuedBy, scopes }: CapsuleTokenRecord): AuditDetail => ({ id, label, issuedBy, scopes: scopes.join(',') });

export async function reprobaseAdmin(deps: ReprobaseAdminDeps, isAdmin: AdminCheck): Promise<ReprobaseAdminView> {
  return asAdmin<ReprobaseAdminView>(isAdmin, () => viewFor(deps), (view) => view);
}

export async function saveMode(deps: ReprobaseAdminDeps, isAdmin: AdminCheck, changedBy: AccountId | null, payload: unknown): Promise<ReprobaseAdminResult> {
  return asAdmin<ReprobaseAdminResult>(
    isAdmin,
    async () => {
      const change = parseModeChange(payload, await deps.config.hasSecret());
      if (!change.ok) return { ok: false, message: `Not saved: ${change.error}.`, view: await viewAfter(deps) };
      const { config, secret } = change.value;
      if (secret !== null) await deps.config.putSecret(secret);
      await deps.config.putConfig(config);
      let message = config.mode === 'LIVE' ? 'Live mode is on. The capsule panel now reads your state export.' : 'Demo Lab mode is on.';
      try {
        await audit(deps.brain.store, deps.brain.signingKey, 'REPROBASE_MODE_CHANGED', { mode: config.mode, exportUrl: config.exportUrl, secretChanged: secret !== null, changedBy }, deps.brain.now());
      } catch (cause) {
        console.error(`reprobase mode change could not be audited: ${errorMessage(cause)}`);
        message = `${message} Ripple could not record the change in the audit log.`;
      }
      return { ok: true, message, view: await viewAfter(deps) };
    },
    refusedResult,
  );
}

/** `issuedBy` comes from the Forge invocation only. */
export async function issueCliToken(deps: ReprobaseAdminDeps, isAdmin: AdminCheck, issuedBy: AccountId | null, payload: unknown): Promise<Issued> {
  return asAdmin<Issued>(
    isAdmin,
    async () => {
      const failed = async (message: string): Promise<Issued> => ({ ok: false, message, token: null, view: await viewAfter(deps) });
      if (issuedBy === null) return failed('Reprobase could not identify you in this Jira session.');
      const issued = await issueCapsuleToken(deps.tokens, deps.brain.now(), issuedBy, payload);
      if (!issued.ok) return failed(issued.error);
      const { record, token } = issued.value;
      try {
        await audit(deps.brain.store, deps.brain.signingKey, 'CAPSULE_TOKEN_ISSUED', tokenDetail(record), deps.brain.now());
      } catch (cause) {
        // A credential that is not on the record must not be usable.
        console.error(`capsule token ${record.id} could not be audited: ${errorMessage(cause)}`);
        await revokeCapsuleToken(deps.tokens, deps.brain.now(), record.id);
        return failed('Token not created: Ripple could not record it in the audit log.');
      }
      return { ok: true, message: 'Token created. Copy it now: it is not shown again.', token, view: await viewAfter(deps) };
    },
    (view) => ({ ok: false, message: view.message, token: null, view }),
  );
}

const revocation = z.object({ id: z.string() });

export async function revokeCliToken(deps: ReprobaseAdminDeps, isAdmin: AdminCheck, revokedBy: AccountId | null, payload: unknown): Promise<ReprobaseAdminResult> {
  return asAdmin<ReprobaseAdminResult>(
    isAdmin,
    async () => {
      const decoded = decodeValue(revocation, payload);
      const revoked = decoded.ok ? await revokeCapsuleToken(deps.tokens, deps.brain.now(), decoded.value.id) : null;
      if (revoked === null) return { ok: false, message: 'There is no such token.', view: await viewAfter(deps) };
      let message = 'Token revoked.';
      try {
        if (revoked.changed) await audit(deps.brain.store, deps.brain.signingKey, 'CAPSULE_TOKEN_REVOKED', { ...tokenDetail(revoked.record), revokedBy }, deps.brain.now());
      } catch (cause) {
        console.error(`revocation of capsule token ${revoked.record.id} could not be audited: ${errorMessage(cause)}`);
        message = 'Token revoked, but Ripple could not record it in the audit log.';
      }
      return { ok: true, message, view: await viewAfter(deps) };
    },
    refusedResult,
  );
}
