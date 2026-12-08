/**
 * Ledgerly's application code: the part that has the bugs.
 *
 * A tenant is materialised from a customer state: its conditions become configuration, and its
 * records are decoded and copied, so a scenario can change them freely. Switching a `data:` fact
 * off restores the records it describes (the users it is about become ordinary active users), which
 * is what lets Reprobase rule a data fact in or out like any setting.
 *
 * Bug 1 lives in `legacyChainApprovers`, bug 2 in `entityScopeV2`, bug 3 in `repeatApproval`: see
 * the comments there. Triggers (a double click, an expired session) are read from the state too, and
 * are simulated: the scenario replays them, nothing real happens.
 */
import type { CustomerState, JsonValue } from '@ripple/capsule';
import {
  APPROVAL_QUORUM,
  APPROVE_DOUBLE_CLICK,
  APPROVE_FROM_MOBILE,
  AUDITOR_ROLE,
  BULK_EXPORT_V2,
  ENTITY_COUNT,
  LEGACY_APPROVAL_CHAIN,
  MANUALLY_DEACTIVATED_APPROVER,
  PARALLEL_APPROVALS,
  SCIM_DEPROVISIONED_APPROVER,
  SESSION_EXPIRED,
  SSO_ENFORCED,
  SSO_IDP,
} from './catalog.ts';
import { recordsSchema, type ChainRecord, type EntityRecord, type InvoiceRecord, type UserRecord } from './records.ts';

export const BUILDS = ['1.4', '1.5'] as const;
export type Build = (typeof BUILDS)[number];
export const isBuild = (raw: string): raw is Build => (BUILDS as readonly string[]).includes(raw);

/** Errors Ledgerly raises on purpose. A scenario that hits one has still failed. */
export class LedgerlyError extends Error {
  constructor(code: string, message: string) {
    super(message);
    this.name = code;
    // Start the stack at the function that raised the error, not at this constructor, so the
    // failure signature's top frame names the code that failed.
    Error.captureStackTrace(this, LedgerlyError);
  }
}

interface Config {
  readonly ssoEnforced: boolean;
  readonly legacyApprovalChain: boolean;
  readonly parallelApprovals: boolean;
  /** In parallel mode: `two` approves an invoice once any two approvers have. */
  readonly approvalQuorum: 'all' | 'two';
  readonly approvalThresholdMinor: number;
  readonly approvalReminders: boolean;
  readonly reminderCadenceDays: number;
  readonly escalationHours: number;
  readonly bulkExportV2: boolean;
  readonly exportRequiresAdmin: boolean;
}

export interface ExportResult {
  readonly actorId: string;
  readonly invoiceIds: readonly string[];
}

/** Events the scenario replays. All simulated. */
export interface Triggers {
  readonly approveDoubleClick: boolean;
  readonly sessionExpired: boolean;
  readonly fromMobile: boolean;
}

export interface Tenant {
  readonly config: Config;
  readonly triggers: Triggers;
  readonly users: UserRecord[];
  readonly chains: ChainRecord[];
  readonly invoices: InvoiceRecord[];
  readonly entities: EntityRecord[];
  /** Users as the identity provider sees them: SCIM deprovisioning removes a user from it. */
  readonly ssoDirectory: ReadonlyMap<string, UserRecord>;
  /** Ledgerly's own user table: nobody is ever deleted from it, only deactivated. */
  readonly localDirectory: ReadonlyMap<string, UserRecord>;
  readonly events: string[];
  readonly exports: ExportResult[];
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
    parallelApprovals: read.bool(PARALLEL_APPROVALS),
    approvalQuorum: read.str(APPROVAL_QUORUM, 'all') === 'two' ? 'two' : 'all',
    approvalThresholdMinor: read.num('setting:approval_threshold_minor', 100000),
    approvalReminders: read.bool('flag:approval_reminders'),
    reminderCadenceDays: read.num('setting:reminder_cadence_days', 2),
    escalationHours: read.num('setting:approval_escalation_hours', 48),
    bulkExportV2: read.bool(BULK_EXPORT_V2),
    exportRequiresAdmin: read.bool('permission:export_requires_admin'),
  };
  if (config.ssoEnforced && read.str(SSO_IDP, 'none') === 'none') {
    throw new LedgerlyError('ConfigError', 'SSO is enforced but no identity provider is connected');
  }

  const records = recordsSchema.parse(state.records);
  const members = new Set(records.approval_chains.flatMap((chain) => chain.approvers));
  const keepScim = read.bool(SCIM_DEPROVISIONED_APPROVER);
  const keepManual = read.bool(MANUALLY_DEACTIVATED_APPROVER);
  // A role that is not in use does not exist: its holders are ordinary clerks.
  const rolesInUse = { auditor: read.bool(AUDITOR_ROLE), controller: read.bool('role:controller') };
  const users = records.users.map((user): UserRecord => {
    const neutralised = members.has(user.id) && ((user.deprovisionedBy === 'scim' && !keepScim) || (user.deprovisionedBy === 'manual' && !keepManual));
    const restored: UserRecord = neutralised ? { ...user, status: 'active', deprovisionedBy: null } : user;
    const dropped = (restored.role === 'auditor' && !rolesInUse.auditor) || (restored.role === 'controller' && !rolesInUse.controller);
    return dropped ? { ...restored, role: 'clerk' } : restored;
  });
  // Fewer entities than the records hold: the tenant has only the first ones, and their invoices.
  const entities = records.entities.slice(0, Math.max(1, read.num(ENTITY_COUNT, records.entities.length)));
  const entityIds = new Set(entities.map((entity) => entity.id));

  return {
    config,
    triggers: { approveDoubleClick: read.bool(APPROVE_DOUBLE_CLICK), sessionExpired: read.bool(SESSION_EXPIRED), fromMobile: read.bool(APPROVE_FROM_MOBILE) },
    users,
    chains: records.approval_chains,
    invoices: records.invoices.filter((invoice) => entityIds.has(invoice.entityId)),
    entities,
    ssoDirectory: new Map(users.filter((user) => user.deprovisionedBy !== 'scim').map((user) => [user.id, user])),
    localDirectory: new Map(users.map((user) => [user.id, user])),
    events: [],
    exports: [],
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

/** The legacy engine has no parallel mode: its chains are always sequential. */
function parallelMode(tenant: Tenant): boolean {
  return tenant.config.parallelApprovals && !tenant.config.legacyApprovalChain;
}

function approversOf(tenant: Tenant, chain: ChainRecord, build: Build): UserRecord[] {
  return tenant.config.legacyApprovalChain ? legacyChainApprovers(tenant, chain, build) : policyChainApprovers(tenant, chain);
}

function chainOf(tenant: Tenant, invoice: InvoiceRecord): ChainRecord {
  const chain = tenant.chains.find((candidate) => candidate.id === invoice.chainId);
  if (chain === undefined) throw new LedgerlyError('NotFound', `Approval chain ${invoice.chainId} not found`);
  return chain;
}

/** Approvals that count toward the quorum. */
function approvalsCounted(tenant: Tenant, invoice: InvoiceRecord, approvers: readonly UserRecord[], build: Build): number {
  // Build 1.4 counts parallel approvals as entries, not people: see repeatApproval.
  if (build === '1.4' && parallelMode(tenant)) return invoice.approvals.length;
  return approvers.filter((user) => invoice.approvals.includes(user.id)).length;
}

function approvalsNeeded(tenant: Tenant, approvers: readonly UserRecord[]): number {
  return parallelMode(tenant) && tenant.config.approvalQuorum === 'two' ? Math.min(2, approvers.length) : approvers.length;
}

/** Records the actor's approval, then approves the invoice once enough approvers have. */
function recordApproval(tenant: Tenant, invoice: InvoiceRecord, approvers: readonly UserRecord[], actor: UserRecord, build: Build): void {
  invoice.approvals.push(actor.id);
  if (approvalsCounted(tenant, invoice, approvers, build) >= approvalsNeeded(tenant, approvers)) {
    invoice.status = 'approved';
    tenant.events.push(`approved:${invoice.id}`);
    return;
  }
  tenant.events.push(`approval_recorded:${invoice.id}:${actor.id}`);
  if (tenant.config.approvalReminders) tenant.events.push(`reminder_scheduled:${invoice.id}:${tenant.config.reminderCadenceDays}d`);
  tenant.events.push(`escalation_scheduled:${invoice.id}:${tenant.config.escalationHours}h`);
}

/**
 * A second approve request from the same person, before the first one's page has reloaded.
 *
 * Bug 3: the duplicate guard was written for sequential chains, where the second request finds
 * that the actor is no longer the next approver. In parallel mode build 1.4 records it again, and
 * counts approvals as entries rather than people, so with a two-approver quorum one person's double
 * click approves the invoice alone. With every approver required it only records a harmless extra
 * entry. Build 1.5 ignores a repeat from someone who has already approved.
 */
function repeatApproval(tenant: Tenant, build: Build, invoice: InvoiceRecord, actorId: string): InvoiceRecord {
  const actor = authenticate(tenant, actorId);
  if (invoice.status === 'pending' && !invoice.approvals.includes(actor.id)) return approveInvoice(tenant, build, invoice.id, actorId);
  if (build === '1.4' && parallelMode(tenant) && invoice.status === 'pending') {
    recordApproval(tenant, invoice, approversOf(tenant, chainOf(tenant, invoice), build), actor, build);
    return invoice;
  }
  tenant.events.push(`duplicate_ignored:${invoice.id}:${actor.id}`);
  return invoice;
}

export interface ApproveOptions {
  /** The same person's second request for the same approval (a double click). */
  readonly repeat?: boolean;
}

export function approveInvoice(tenant: Tenant, build: Build, invoiceId: string, actorId: string, options: ApproveOptions = {}): InvoiceRecord {
  const invoice = findInvoice(tenant, invoiceId);
  if (options.repeat === true) return repeatApproval(tenant, build, invoice, actorId);
  if (invoice.status !== 'pending') throw new LedgerlyError('InvalidState', `Invoice ${invoiceId} is ${invoice.status}, not pending`);
  const actor = authenticate(tenant, actorId);

  if (Math.abs(invoice.amountMinor) < tenant.config.approvalThresholdMinor) {
    invoice.status = 'approved';
    tenant.events.push(`auto_approved:${invoice.id}`);
    return invoice;
  }

  const chain = chainOf(tenant, invoice);
  const approvers = approversOf(tenant, chain, build);
  if (approvers.length === 0) throw new LedgerlyError('NoApprovers', `Approval chain ${chain.id} has no active approvers`);

  const waiting = approvers.filter((user) => !invoice.approvals.includes(user.id));
  const mayApprove = parallelMode(tenant) ? waiting : waiting.slice(0, 1);
  if (!mayApprove.some((user) => user.id === actor.id)) {
    throw new LedgerlyError('NotNextApprover', `User ${actor.id} is not the next approver of ${invoice.id}`);
  }

  recordApproval(tenant, invoice, approvers, actor, build);
  return invoice;
}

const MAY_EXPORT: ReadonlySet<UserRecord['role']> = new Set(['admin', 'controller', 'auditor']);

/** Export scope before bulk export v2: admins and controllers see every entity, others their own. */
function entityScopeV1(tenant: Tenant, actor: UserRecord): string[] {
  if (actor.role === 'admin' || actor.role === 'controller') return tenant.entities.map((entity) => entity.id);
  return [actor.entityId];
}

/**
 * Export scope in bulk export v2.
 *
 * Bug 2: v2 introduced `entityIds` for controllers who work across entities, and treats a user
 * without it as unrestricted, a fallback meant for admins. Auditors only ever have `entityId`, so
 * an auditor's export includes every entity's invoices. With one entity that is harmless, and
 * without the auditor role nobody below admin can export. Build 1.5 falls back to the home entity.
 */
function entityScopeV2(tenant: Tenant, actor: UserRecord, build: Build): string[] {
  const everything = tenant.entities.map((entity) => entity.id);
  if (actor.role === 'admin') return everything;
  if (build === '1.4') return actor.entityIds ?? everything;
  return actor.entityIds ?? [actor.entityId];
}

export function exportInvoices(tenant: Tenant, build: Build, actorId: string): ExportResult {
  const actor = authenticate(tenant, actorId);
  if (!MAY_EXPORT.has(actor.role) || (tenant.config.exportRequiresAdmin && actor.role !== 'admin')) {
    throw new LedgerlyError('NotPermitted', `User ${actor.id} may not export invoices`);
  }
  const scope = new Set(tenant.config.bulkExportV2 ? entityScopeV2(tenant, actor, build) : entityScopeV1(tenant, actor));
  const result: ExportResult = { actorId: actor.id, invoiceIds: tenant.invoices.filter((invoice) => scope.has(invoice.entityId)).map((invoice) => invoice.id) };
  tenant.exports.push(result);
  tenant.events.push(`exported:${actor.id}:${result.invoiceIds.length}`);
  return result;
}

/** Scenario check: the actor's last export holds only invoices of entities they may see. */
export function expectExportWithinEntity(tenant: Tenant, actorId: string): void {
  const actor = tenant.localDirectory.get(actorId);
  const last = [...tenant.exports].reverse().find((result) => result.actorId === actorId);
  if (actor === undefined || last === undefined) throw new LedgerlyError('ExpectationFailed', `No export by ${actorId}`);
  const allowed = new Set(actor.role === 'admin' ? tenant.entities.map((entity) => entity.id) : (actor.entityIds ?? entityScopeV1(tenant, actor)));
  const leaked = last.invoiceIds.filter((id) => !allowed.has(tenant.invoices.find((invoice) => invoice.id === id)?.entityId ?? ''));
  if (leaked.length > 0) {
    throw new LedgerlyError('ExpectationFailed', `Export for ${actorId} contains ${leaked.length} invoices from another legal entity`);
  }
}
