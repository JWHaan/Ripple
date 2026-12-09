/**
 * Ledgerly Pay's customers: the same 200 seeded Ledgerly customers the rest of the Demo Lab uses,
 * seen from the checkout. What checkout needs (currency, seats, two flags, the invoice) is read
 * from the customer's exported state, so a probe that switches a condition really changes checkout.
 */
/** The part of a Reprobase CustomerState checkout reads. Structural, so the page bundle needs no engine code. */
interface StateLike {
  readonly tenant: string;
  readonly plan: string;
  readonly conditions: readonly { readonly id: string; readonly value: unknown }[];
}

export const OFFLINE_PAYMENTS = 'flag:offline_payments';
export const MULTI_CURRENCY = 'flag:multi_currency';
export const DEFAULT_CURRENCY = 'setting:default_currency';
export const SEATS = 'plan:seats';

export const PLANS = ['starter', 'growth', 'enterprise'] as const;
export type Plan = (typeof PLANS)[number];

/** Account settings that change how checkout behaves. */
export interface TenantFlags {
  /** Queue payments made while offline and send them on reconnect. */
  readonly offline_queue: boolean;
  /** Show a currency picker at checkout. */
  readonly multi_currency: boolean;
}
export const FLAG_NAMES = ['offline_queue', 'multi_currency'] as const satisfies readonly (keyof TenantFlags)[];
export type FlagName = (typeof FLAG_NAMES)[number];

export interface InvoiceLine {
  readonly label: string;
  readonly usdCents: number;
}

/** A customer as checkout sees them. */
export interface Tenant {
  readonly id: string;
  /** Display name, for the Demo Lab page only. Never written into a recording. */
  readonly name: string;
  readonly plan: string;
  readonly currency: string;
  readonly seats: number;
  readonly flags: TenantFlags;
  readonly invoice: { readonly number: string; readonly lines: readonly InvoiceLine[] };
}

const SEAT_PRICE_USD_CENTS: Readonly<Record<string, number>> = { starter: 6_000, growth: 9_600, enterprise: 18_000 };
const SUPPORT_USD_CENTS: Readonly<Record<string, number>> = { starter: 0, growth: 36_000, enterprise: 600_000 };
const SUPPORTED = new Set(['USD', 'EUR', 'GBP', 'SGD', 'JPY', 'CAD', 'AUD', 'NOK', 'INR', 'BRL']);

function hash(text: string): number {
  let h = 2166136261;
  for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 16777619);
  return h >>> 0;
}

export function invoiceFor(id: string, plan: string, seats: number): Tenant['invoice'] {
  const title = plan.charAt(0).toUpperCase() + plan.slice(1);
  const lines: InvoiceLine[] = [{ label: `${title} plan, ${seats} seat${seats === 1 ? '' : 's'}, annual`, usdCents: (SEAT_PRICE_USD_CENTS[plan] ?? 9_600) * seats }];
  const support = SUPPORT_USD_CENTS[plan] ?? 0;
  if (support > 0) lines.push({ label: 'Priority support', usdCents: support });
  return { number: `INV-${20_000 + (hash(id) % 9_000)}`, lines };
}

export function invoiceTotalUsdCents(t: Tenant): number {
  return t.invoice.lines.reduce((sum, l) => sum + l.usdCents, 0);
}

function value(state: StateLike, id: string): unknown {
  return state.conditions.find((c) => c.id === id)?.value;
}

/** Checkout's view of a customer state. `name` is for the page; the state never carries one. */
export function tenantFromState(state: StateLike, name = 'Ledgerly customer'): Tenant {
  const currency = String(value(state, DEFAULT_CURRENCY) ?? 'USD');
  const seats = Number(value(state, SEATS) ?? 25);
  return {
    id: state.tenant,
    name,
    plan: state.plan,
    currency: SUPPORTED.has(currency) ? currency : 'USD',
    seats: Number.isFinite(seats) && seats > 0 ? seats : 25,
    flags: { offline_queue: value(state, OFFLINE_PAYMENTS) === true, multi_currency: value(state, MULTI_CURRENCY) === true },
    invoice: invoiceFor(state.tenant, state.plan, Number.isFinite(seats) && seats > 0 ? seats : 25),
  };
}

/** Whether a seeded customer turned offline payments on. Stored setup, decided once per customer id. */
export function offlinePaymentsFor(customerId: string): boolean {
  return hash(`offline:${customerId}`) % 100 < 45;
}

/** A seeded customer's value for one checkout setting: index into its values, default about half the time. */
export function checkoutDraw(customerId: string, settingId: string, count: number): number {
  const roll = hash(`${settingId}:${customerId}`) % 100;
  return roll < 45 || count < 2 ? 0 : 1 + (roll % (count - 1));
}
