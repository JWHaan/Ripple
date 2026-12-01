/**
 * Admin page logic for agent tokens: list, issue, revoke. As in admin.ts, every entry point first
 * asks whether the viewer holds Jira ADMINISTER, and the check is injected so this stays pure.
 */
import { decodeValue, errorMessage, type AccountId } from '@ripple/contracts';
import { z } from 'zod';
import type { AdminCheck } from './admin.ts';
import { audit } from './audit.ts';
import { issueToken, listTokens, revokeToken } from './mcp/tokens.ts';
import type { AgentTokenStore, BrainDeps } from './ports.ts';
import type { AuditDetail, AgentTokenRecord } from './types.ts';
import type { AgentAccessResolverApi, AgentAccessView } from './ui-contract.ts';

export interface AgentAccessDeps {
  readonly tokens: AgentTokenStore;
  readonly brain: Pick<BrainDeps, 'store' | 'signingKey' | 'pairing' | 'workspaceUuid' | 'now'>;
  /** The MCP endpoint's public URL. Asked for only once the viewer is known to be an admin. */
  readonly endpoint: () => Promise<string>;
}

type Issued = AgentAccessResolverApi['issueAgentToken']['result'];
type Revoked = AgentAccessResolverApi['revokeAgentToken']['result'];
type Refusal = Extract<AgentAccessView, { readonly message: string }>;

/** Runs `action` for an administrator; anything else gets `refused` with a view that says why. */
async function asAdmin<T>(isAdmin: AdminCheck, action: () => Promise<T>, refused: (view: Refusal) => T): Promise<T> {
  let admin: boolean;
  try {
    admin = await isAdmin();
  } catch (cause) {
    console.error(`admin check failed: ${errorMessage(cause)}`);
    return refused({ status: 'UNAVAILABLE', message: 'Ripple could not confirm your Jira permissions.' });
  }
  return admin ? action() : refused({ status: 'FORBIDDEN', message: 'Only Jira administrators can manage Ripple.' });
}

async function viewFor(deps: AgentAccessDeps): Promise<AgentAccessView> {
  const [endpoint, tokens] = await Promise.all([deps.endpoint(), listTokens(deps.tokens, deps.brain.now())]);
  return { status: 'READY', endpoint, tokens };
}

/** For after a change: the change stands, so failing to show the list must not hide its result. */
async function viewAfter(deps: AgentAccessDeps): Promise<AgentAccessView> {
  try {
    return await viewFor(deps);
  } catch (cause) {
    console.error(`agent access could not be listed: ${errorMessage(cause)}`);
    return { status: 'UNAVAILABLE', message: 'Ripple could not list the tokens.' };
  }
}

/** Named one by one: neither the secret nor its hash may ever reach the log. */
const auditDetail = ({ id, label, issuedBy, repositories }: AgentTokenRecord): AuditDetail => ({ id, label, issuedBy, repositories: repositories.join(',') });

export async function agentAccess(deps: AgentAccessDeps, isAdmin: AdminCheck): Promise<AgentAccessView> {
  return asAdmin<AgentAccessView>(isAdmin, () => viewFor(deps), (view) => view);
}

/** `issuedBy` comes from the Forge invocation only: every call with this token acts for that person. */
export async function issueAgentToken(deps: AgentAccessDeps, isAdmin: AdminCheck, issuedBy: AccountId | null, payload: unknown): Promise<Issued> {
  return asAdmin<Issued>(
    isAdmin,
    async () => {
      const { brain, tokens } = deps;
      const failed = async (message: string): Promise<Issued> => ({ ok: false, message, token: null, view: await viewAfter(deps) });
      if (issuedBy === null) return failed('Ripple could not identify you in this Jira session.');
      const workspaceUuid = brain.pairing === 'ACTIVE' ? brain.workspaceUuid : null;
      const issued = await issueToken(tokens, { now: brain.now, workspaceUuid }, issuedBy, payload);
      if (!issued.ok) return failed(issued.error);
      const { record, token } = issued.value;
      try {
        await audit(brain.store, brain.signingKey, 'AGENT_TOKEN_ISSUED', auditDetail(record), brain.now());
      } catch (cause) {
        // A credential that is not on the record must not be usable.
        console.error(`agent token ${record.id} could not be audited: ${errorMessage(cause)}`);
        await revokeToken(tokens, brain.now(), record.id);
        return failed('Token not created: Ripple could not record it in the audit log.');
      }
      return { ok: true, message: 'Token created. Copy it now: it is not shown again.', token, view: await viewAfter(deps) };
    },
    (view) => ({ ok: false, message: view.message, token: null, view }),
  );
}

const revocation = z.object({ id: z.string() });

/** `revokedBy` comes from the Forge invocation only; it goes on the record, since every admin may revoke. */
export async function revokeAgentToken(deps: AgentAccessDeps, isAdmin: AdminCheck, revokedBy: AccountId | null, payload: unknown): Promise<Revoked> {
  return asAdmin<Revoked>(
    isAdmin,
    async () => {
      const { brain, tokens } = deps;
      const decoded = decodeValue(revocation, payload);
      const revoked = decoded.ok ? await revokeToken(tokens, brain.now(), decoded.value.id) : null;
      if (revoked === null) return { ok: false, message: 'There is no such token.', view: await viewAfter(deps) };
      let message = 'Token revoked.';
      try {
        // After the write: whatever happens to the log, the token is already dead.
        if (revoked.changed) await audit(brain.store, brain.signingKey, 'AGENT_TOKEN_REVOKED', { ...auditDetail(revoked.record), revokedBy }, brain.now());
      } catch (cause) {
        console.error(`revocation of agent token ${revoked.record.id} could not be audited: ${errorMessage(cause)}`);
        message = 'Token revoked, but Ripple could not record it in the audit log.';
      }
      return { ok: true, message, view: await viewAfter(deps) };
    },
    (view) => ({ ok: false, message: view.message, view }),
  );
}
