/**
 * Ledgerly's records: users, approval chains, invoices and legal entities. The schemas decode what
 * a state carries, so the app never trusts a record's shape. `deriveFacts` computes the `data:`
 * conditions from records, so an exported state cannot claim a fact its records do not show.
 */
import { z } from 'zod';
import type { JsonValue } from '@ripple/capsule';
import { MANUALLY_DEACTIVATED_APPROVER, SCIM_DEPROVISIONED_APPROVER } from './catalog.ts';

export const userRecord = z
  .object({
    id: z.string(),
    name: z.string(),
    email: z.string(),
    role: z.enum(['admin', 'approver', 'clerk', 'controller', 'auditor']),
    status: z.enum(['active', 'deactivated']),
    /** How a deactivated user was removed: by the identity provider over SCIM, or by a Ledgerly admin. */
    deprovisionedBy: z.enum(['scim', 'manual']).nullable(),
    /** Home legal entity. */
    entityId: z.string(),
    /** Set only for people who work across entities (controllers since bulk export v2). */
    entityIds: z.array(z.string()).optional(),
  })
  .strict();

export const chainRecord = z.object({ id: z.string(), name: z.string(), approvers: z.array(z.string()) }).strict();

export const invoiceRecord = z
  .object({
    id: z.string(),
    number: z.string(),
    kind: z.enum(['invoice', 'credit_note']),
    amountMinor: z.number().int(),
    currency: z.string(),
    status: z.enum(['draft', 'pending', 'approved', 'paid', 'void']),
    entityId: z.string(),
    chainId: z.string(),
    approvals: z.array(z.string()),
  })
  .strict();

export const entityRecord = z.object({ id: z.string(), name: z.string(), country: z.string() }).strict();

export type UserRecord = z.infer<typeof userRecord>;
export type ChainRecord = z.infer<typeof chainRecord>;
export type InvoiceRecord = z.infer<typeof invoiceRecord>;
export type EntityRecord = z.infer<typeof entityRecord>;

export interface LedgerlyRecords {
  readonly users: readonly UserRecord[];
  readonly approval_chains: readonly ChainRecord[];
  readonly invoices: readonly InvoiceRecord[];
  readonly entities: readonly EntityRecord[];
}

export const recordsSchema = z
  .object({
    users: z.array(userRecord),
    approval_chains: z.array(chainRecord),
    invoices: z.array(invoiceRecord),
    entities: z.array(entityRecord),
  })
  .strict();

/** Sensitive record fields, by collection, for the capsule redaction policy. */
export const RECORD_FIELDS: { readonly [collection: string]: { readonly [field: string]: 'secret' | 'pii' } } = {
  users: { name: 'pii', email: 'pii' },
};

function chainMembers(records: LedgerlyRecords): Set<string> {
  return new Set(records.approval_chains.flatMap((chain) => chain.approvers));
}

export function deriveFacts(records: LedgerlyRecords): ReadonlyMap<string, JsonValue> {
  const members = chainMembers(records);
  const inChain = records.users.filter((user) => members.has(user.id));
  return new Map<string, JsonValue>([
    [SCIM_DEPROVISIONED_APPROVER, inChain.some((user) => user.deprovisionedBy === 'scim')],
    [MANUALLY_DEACTIVATED_APPROVER, inChain.some((user) => user.deprovisionedBy === 'manual')],
    ['data:invoices.has_credit_notes', records.invoices.some((invoice) => invoice.kind === 'credit_note')],
    ['data:entities.count', records.entities.length],
  ]);
}

export function toJsonRecords(records: LedgerlyRecords): { readonly [collection: string]: readonly JsonValue[] } {
  // An optional field is left out rather than sent as undefined, which JSON cannot carry.
  const users = records.users.map(({ entityIds, ...user }) => (entityIds === undefined ? user : { ...user, entityIds }));
  return { users, approval_chains: records.approval_chains, invoices: records.invoices, entities: records.entities };
}
