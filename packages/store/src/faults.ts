/** The trouble menu on the Demo Lab page, and what each mix is expected to do to a customer. */
import type { Tenant } from './customers.ts';
import type { BugId, FaultId } from './types.ts';

export interface FaultInfo {
  readonly id: FaultId;
  readonly label: string;
  readonly short: string;
  readonly hint: string;
}

export const FAULTS: readonly FaultInfo[] = [
  { id: 'wifi_drop_at_payment', label: 'Wifi drops at payment', short: 'Wifi drop', hint: 'Offline for 2.4 s, starting just before Pay' },
  { id: 'currency_switch', label: 'Switch currency mid-checkout', short: 'Currency switch', hint: 'Customer changes the currency after the coupon' },
  { id: 'expired_coupon', label: 'Use an expired coupon', short: 'Expired coupon', hint: 'FALL24 instead of WINTER25' },
  { id: 'double_click_pay', label: 'Double-click Pay', short: 'Double-click', hint: 'Second click 180 ms after the first' },
  { id: 'slow_card_network', label: 'Slow card network', short: 'Slow card network', hint: 'Card processor answers in 9 s' },
];

export interface BugInfo {
  readonly id: BugId;
  readonly title: string;
  readonly faults: readonly FaultId[];
  /** The account setting the bug needs. Customers without it are not exposed. */
  readonly flag: 'offline_queue' | 'multi_currency';
}

export const BUGS: readonly BugInfo[] = [
  { id: 'PAY-1', title: 'Charged twice', faults: ['wifi_drop_at_payment', 'double_click_pay'], flag: 'offline_queue' },
  { id: 'PAY-2', title: 'Wrong total', faults: ['expired_coupon', 'currency_switch'], flag: 'multi_currency' },
  { id: 'PAY-3', title: 'Stuck on Processing', faults: ['wifi_drop_at_payment', 'slow_card_network'], flag: 'offline_queue' },
];

export function bugInfo(id: BugId): BugInfo {
  const found = BUGS.find((b) => b.id === id);
  if (found === undefined) throw new Error(`unknown bug ${id}`);
  return found;
}

/**
 * What the buggy build will do with this mix for this customer, without running it, primary bug
 * first (the same order as the oracle), with any shipped fixes (`patched`) taken out. The page uses it for the "this mix will trigger" hint;
 * tests hold it equal to what replay does for every customer and every mix.
 */
export function predict(tenant: Tenant, faults: readonly FaultId[], patched: readonly BugId[] = []): readonly BugId[] {
  const has = (f: FaultId): boolean => faults.includes(f);
  const queued = tenant.flags.offline_queue && has('wifi_drop_at_payment');
  const charged = !has('wifi_drop_at_payment') || tenant.flags.offline_queue;
  const bugs: BugId[] = [];
  // With a slow network the second queued send hits the payment lock: one charge, not two.
  if (queued && has('double_click_pay') && !has('slow_card_network')) bugs.push('PAY-1');
  if (charged && tenant.flags.multi_currency && has('expired_coupon') && has('currency_switch')) bugs.push('PAY-2');
  if (queued && has('slow_card_network')) bugs.push('PAY-3');
  // A shipped fix takes its bug away and changes nothing else (store.test.ts holds this).
  return bugs.filter((bug) => !patched.includes(bug));
}

/** Why a mix that would break someone else does not break this customer, for the result card. */
export function sparedBecause(tenant: Tenant, faults: readonly FaultId[]): string | undefined {
  for (const bug of BUGS) {
    if (!bug.faults.every((f) => faults.includes(f))) continue;
    if (!tenant.flags[bug.flag]) return bug.flag === 'offline_queue' ? 'This customer has offline payments turned off, so nothing was queued.' : 'This customer has a single currency, so there was no currency picker to switch.';
  }
  return undefined;
}
