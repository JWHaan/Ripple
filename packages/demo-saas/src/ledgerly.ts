/**
 * Ledgerly's application code: the part that has the bugs.
 *
 * A tenant is materialised from a customer state: its conditions become configuration, and its
 * records are decoded and copied, so a scenario can change them freely. Switching a `data:` fact
 * off restores the records it describes (the users it is about become ordinary active users), which
 * is what lets Reprobase rule a data fact in or out like any setting.
 *
 * Bug 1 lives in `legacyChainApprovers`: see the comment there.
 */
import type { CustomerState, JsonValue } from '@ripple/capsule';
import { LEGACY_APPROVAL_CHAIN, MANUALLY_DEACTIVATED_APPROVER, SCIM_DEPROVISIONED_APPROVER, SSO_ENFORCED, SSO_IDP } from './catalog.ts';
import { recordsSchema, type ChainRecord, type EntityRecord, type InvoiceRecord, type UserRecord } from './records.ts';

export const BUILDS = ['1.4', '1.5'] as const;
export type Build = (typeof BUILDS)[number];
export const isBuild = (raw: string): raw is Build => (BUILDS as readonly string[]).includes(raw);

/** Errors Ledgerly raises on purpose. A scenario that hits one has still failed. */
export class LedgerlyError extends Error {
  constructor(code: string, message: string) {
    super(message);
    this.name = code;
  }
}

interface Config {
  readonly ssoEnforced: boolean;
  readonly legacyApprovalChain: boolean;
  readonly parallelApprovals: boolean;
  readonly approvalThresholdMinor: number;
  readonly approvalReminders: boolean;
  readonly reminderCadenceDays: number;
  readonly escalationHours: number;
}

export interface Tenant {
  readonly config: Config;
  readonly users: UserRecord[];
  readonly chains: ChainRecord[];
  readonly invoices: InvoiceRecord[];
  readonly entities: EntityRecord[];
  /** Users as the identity provider sees them: SCIM deprovisioning removes a user from it. */
  readonly ssoDirectory: ReadonlyMap<string, UserRecord>;
  /** Ledgerly's own user table: nobody is ever deleted from it, only deactivated. */
  readonly localDirectory: ReadonlyMap<string, UserRecord>;
  readonly events: string[];
}

function reader(state: CustomerState) {
  const values = new Map<string, JsonValue>(state.conditions.map((condition) => [condition.id, condition.value]));
  return {
    bool: (id: string): boolean => values.get(id) === true,
    num: (id: string, fallback: number): number => {
      const value = values.get(id);
      return typeof value === 'number' ? value : fallback;
    },
    str: (id: string, fallback: string): string => {
      const value = values.get(id);
      return typeof value === 'string' ? value : fallback;
    },
  };
}

export function materialize(state: CustomerState): Tenant {
  const read = reader(state);
  const config: Config = {
    ssoEnforced: read.bool(SSO_ENFORCED),
    legacyApprovalChain: read.bool(LEGACY_APPROVAL_CHAIN),
    parallelApprovals: read.bool('flag:parallel_approvals'),
    approvalThresholdMinor: read.num('setting:approval_threshold_minor', 100000),
    approvalReminders: read.bool('flag:approval_reminders'),
    reminderCadenceDays: read.num('setting:reminder_cadence_days', 2),
    escalationHours: read.num('setting:approval_escalation_hours', 48),
  };
  if (config.ssoEnforced && read.str(SSO_IDP, 'none') === 'none') {
    throw new LedgerlyError('ConfigError', 'SSO is enforced but no identity provider is connected');
  }

  const records = recordsSchema.parse(state.records);
  const members = new Set(records.approval_chains.flatMap((chain) => chain.approvers));
  const keepScim = read.bool(SCIM_DEPROVISIONED_APPROVER);
  const keepManual = read.bool(MANUALLY_DEACTIVATED_APPROVER);
  const users = records.users.map((user): UserRecord => {
    const neutralised = members.has(user.id) && ((user.deprovisionedBy === 'scim' && !keepScim) || (user.deprovisionedBy === 'manual' && !keepManual));
    return neutralised ? { ...user, status: 'active', deprovisionedBy: null } : user;
  });

  return {
    config,
    users,
    chains: records.approval_chains,
    invoices: records.invoices,
    entities: records.entities,
    ssoDirectory: new Map(users.filter((user) => user.deprovisionedBy !== 'scim').map((user) => [user.id, user])),
    localDirectory: new Map(users.map((user) => [user.id, user])),
    events: [],
  };
}

/** With SSO enforced, the identity provider is the source of truth for who exists. */
function directoryFor(tenant: Tenant): ReadonlyMap<string, UserRecord> {
  return tenant.config.ssoEnforced ? tenant.ssoDirectory : tenant.localDirectory;
}

function authenticate(tenant: Tenant, actorId: string): UserRecord {
  const user = directoryFor(tenant).get(actorId);
  if (user === undefined || user.status !== 'active') {
    throw new LedgerlyError('NotAuthenticated', `User ${actorId} cannot sign in`);
  }
  return user;
}

/**
 * The approvals engine from 2019, still on for tenants that never migrated.
 *
 * Bug 1: chains were validated when they were saved, so this code assumes every member can be
 * looked up. That holds in Ledgerly's own user table, which keeps deactivated users. It does not
 * hold when SSO is enforced, because the directory is then the identity provider's, and SCIM
 * deprovisioning removes the user from it entirely. The lookup returns undefined and reading
 * `.status` throws. A user deactivated by a Ledgerly admin stays in both directories, so that near
 * miss never fails. Build 1.5 skips members the directory does not know.
 */
function legacyChainApprovers(tenant: Tenant, chain: ChainRecord, build: Build): UserRecord[] {
  const directory = directoryFor(tenant);
  const members = chain.approvers.map((id) => directory.get(id));
  if (build === '1.4') return (members as UserRecord[]).filter((user) => user.status === 'active');
  return members.filter((user): user is UserRecord => user?.status === 'active');
}

/** The current approvals engine: resolves members defensively. */
function policyChainApprovers(tenant: Tenant, chain: ChainRecord): UserRecord[] {
  const directory = directoryFor(tenant);
  return chain.approvers.flatMap((id) => {
    const user = directory.get(id);
    return user !== undefined && user.status === 'active' ? [user] : [];
  });
}

function findInvoice(tenant: Tenant, invoiceId: string): InvoiceRecord {
  const invoice = tenant.invoices.find((candidate) => candidate.id === invoiceId);
  if (invoice === undefined) throw new LedgerlyError('NotFound', `Invoice ${invoiceId} not found`);
  return invoice;
}

export function approveInvoice(tenant: Tenant, build: Build, invoiceId: string, actorId: string): InvoiceRecord {
  const invoice = findInvoice(tenant, invoiceId);
  if (invoice.status !== 'pending') throw new LedgerlyError('InvalidState', `Invoice ${invoiceId} is ${invoice.status}, not pending`);
  const actor = authenticate(tenant, actorId);

  if (Math.abs(invoice.amountMinor) < tenant.config.approvalThresholdMinor) {
    invoice.status = 'approved';
    tenant.events.push(`auto_approved:${invoice.id}`);
    return invoice;
  }

  const chain = tenant.chains.find((candidate) => candidate.id === invoice.chainId);
  if (chain === undefined) throw new LedgerlyError('NotFound', `Approval chain ${invoice.chainId} not found`);
  const approvers = tenant.config.legacyApprovalChain ? legacyChainApprovers(tenant, chain, build) : policyChainApprovers(tenant, chain);
  if (approvers.length === 0) throw new LedgerlyError('NoApprovers', `Approval chain ${chain.id} has no active approvers`);

  const waiting = approvers.filter((user) => !invoice.approvals.includes(user.id));
  // The legacy engine has no parallel mode: its chains are always sequential.
  const mayApprove = tenant.config.parallelApprovals && !tenant.config.legacyApprovalChain ? waiting : waiting.slice(0, 1);
  if (!mayApprove.some((user) => user.id === actor.id)) {
    throw new LedgerlyError('NotNextApprover', `User ${actor.id} is not the next approver of ${invoice.id}`);
  }

  invoice.approvals.push(actor.id);
  if (waiting.length === 1) {
    invoice.status = 'approved';
    tenant.events.push(`approved:${invoice.id}`);
  } else {
    tenant.events.push(`approval_recorded:${invoice.id}:${actor.id}`);
    if (tenant.config.approvalReminders) tenant.events.push(`reminder_scheduled:${invoice.id}:${tenant.config.reminderCadenceDays}d`);
    tenant.events.push(`escalation_scheduled:${invoice.id}:${tenant.config.escalationHours}h`);
  }
  return invoice;
}
