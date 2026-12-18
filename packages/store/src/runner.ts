/**
 * Ledgerly Pay as a StoreRunner (Handoff 1): what Reprobase reproduces when a judge breaks the store.
 *
 * Customers are the same 200 seeded Ledgerly customers as the rest of the Demo Lab. A customer's
 * state is every Ledgerly setup condition, plus the checkout's own setting (offline payments), plus
 * one trigger per item on the trouble menu. `run` pays the customer's invoice through the simulated
 * checkout (store.ts) with the triggers that are on, so a probe that switches a trigger off really
 * skips that event, and one that resets a setting really changes checkout.
 */
import { stableJson } from '@ripple/contracts';
import type { Condition, ConditionId, CustomerState, CustomerSummary, JsonValue, Outcome, Scenario, SetupCondition, StoreRunner, TriggerOption } from '@ripple/capsule';
import { exportState, generatePopulation, healthyTenant, type RawTenant } from '@ripple/demo-saas';
import { checkoutDraw, OFFLINE_PAYMENTS, offlinePaymentsFor, tenantFromState } from './customers.ts';
import { FAULTS } from './faults.ts';
import { runSession } from './session.ts';
import { BUILD_VERSIONS, parseBuild } from './store.ts';
import { FAULT_IDS, type BugId, type FaultId } from './types.ts';

export const STORE_BUILDS: readonly string[] = [BUILD_VERSIONS.buggy, BUILD_VERSIONS.fixed];

export const PAY_SCENARIO: Scenario = {
  id: 'pay-invoice',
  title: 'Customer pays their Ledgerly invoice',
  steps: [{ op: 'pay_invoice', args: {} }],
};

export const triggerId = (fault: FaultId): ConditionId => `trigger:${fault}` as ConditionId;
const FAULT_BY_TRIGGER: ReadonlyMap<string, FaultId> = new Map(FAULT_IDS.map((f) => [triggerId(f), f]));

const NOT_HAPPENED: Readonly<Record<FaultId, string>> = {
  wifi_drop_at_payment: 'Wifi stayed up',
  currency_switch: 'Currency left as it was',
  expired_coupon: 'Valid coupon used',
  double_click_pay: 'Pay clicked once',
  slow_card_network: 'Card network answered quickly',
  vpn_ip_switch: 'IP address stayed the same',
};

export const STORE_TRIGGERS: readonly TriggerOption[] = FAULTS.map((f) => ({ id: triggerId(f.id), label: f.label }));

/** How each planted checkout bug fails, as the app would throw it. Frames are innermost first. */
const FAILURES: Readonly<Record<BugId, { readonly errorClass: string; readonly message: (charges: number) => string; readonly frames: readonly string[] }>> = {
  'PAY-1': { errorClass: 'DoubleChargeError', message: (n) => `Invoice charged ${n} times for one payment`, frames: ['sendPayment', 'flushOfflineQueue', 'onReconnect'] },
  'PAY-2': { errorClass: 'WrongTotalError', message: () => 'Amount charged does not match the invoice total after a currency switch', frames: ['recomputeTotals', 'onCurrencyChange', 'submitPayment'] },
  'PAY-3': { errorClass: 'StuckPaymentError', message: () => 'Card charged but the payment screen never left Processing', frames: ['onPaymentTimeout', 'flushOfflineQueue', 'onReconnect'] },
};

/** The planted bug a store failure is, by its error class; null for anything else. */
export function bugOfFailure(errorClass: string): BugId | null {
  const found = (Object.keys(FAILURES) as BugId[]).find((bug) => FAILURES[bug].errorClass === errorClass);
  return found ?? null;
}

interface CheckoutSetting {
  readonly id: string;
  readonly kind: 'flag' | 'setting' | 'integration';
  readonly values: readonly JsonValue[];
  readonly label: (value: JsonValue) => string;
}

const onOff = (name: string) => (value: JsonValue): string => `${name} ${value === true ? 'on' : 'off'}`;
const setTo = (name: string) => (value: JsonValue): string => `${name}: ${String(value)}`;

/**
 * Checkout's own settings. None of them is in any planted bug: they are what Reproduce has to rule
 * out. Some sit right next to a bug on purpose (card retries, payment timeout), so ruling them out
 * means something. The first value is the default, which a healthy customer has.
 */
export const CHECKOUT_SETTINGS: readonly CheckoutSetting[] = [
  { id: 'flag:checkout_v2', kind: 'flag', values: [false, true], label: onOff('New checkout page') },
  { id: 'flag:save_cards', kind: 'flag', values: [false, true], label: onOff('Saved cards') },
  { id: 'flag:apple_pay', kind: 'flag', values: [false, true], label: onOff('Apple Pay') },
  { id: 'flag:partial_payments', kind: 'flag', values: [false, true], label: onOff('Partial payments') },
  { id: 'flag:auto_receipt_email', kind: 'flag', values: [true, false], label: onOff('Email a receipt') },
  { id: 'setting:card_3ds', kind: 'setting', values: ['when_required', 'always'], label: setTo('3-D Secure') },
  { id: 'setting:card_retry_attempts', kind: 'setting', values: [1, 2, 3], label: setTo('Card retries') },
  { id: 'setting:payment_timeout_s', kind: 'setting', values: [8, 15, 30], label: (v) => `Payment timeout: ${String(v)} s` },
  { id: 'setting:coupon_stacking', kind: 'setting', values: ['one', 'many'], label: setTo('Coupons per invoice') },
  { id: 'setting:surcharge_percent', kind: 'setting', values: [0, 1.5, 2.9], label: (v) => `Card surcharge: ${String(v)} %` },
  { id: 'setting:checkout_theme', kind: 'setting', values: ['light', 'dark', 'brand'], label: setTo('Checkout theme') },
  { id: 'setting:fx_provider', kind: 'setting', values: ['ecb', 'openfx', 'bank'], label: setTo('FX rate provider') },
  { id: 'integration:payment_gateway', kind: 'integration', values: ['stripe', 'adyen', 'braintree'], label: setTo('Card gateway') },
  { id: 'integration:fraud_screening', kind: 'integration', values: ['none', 'sift', 'riskified'], label: (v) => (v === 'none' ? 'No fraud screening' : `Fraud screening: ${String(v)}`) },
];

function storeConditions(tenantId: string | null, triggers: ReadonlySet<string>): Condition[] {
  const offline = tenantId !== null && offlinePaymentsFor(tenantId);
  const setup: Condition = { id: OFFLINE_PAYMENTS as ConditionId, kind: 'flag', value: offline, label: `Offline payments queue ${offline ? 'on' : 'off'}`, sensitivity: 'internal' };
  const settings = CHECKOUT_SETTINGS.map((def): Condition => {
    const value = (tenantId === null ? def.values[0] : def.values[checkoutDraw(tenantId, def.id, def.values.length)]) ?? null;
    return { id: def.id as ConditionId, kind: def.kind, value, label: def.label(value), sensitivity: 'internal' };
  });
  const menu = FAULTS.map((f): Condition => {
    const on = triggers.has(triggerId(f.id));
    return { id: triggerId(f.id), kind: 'trigger', value: on, label: on ? f.label : NOT_HAPPENED[f.id], sensitivity: 'public' };
  });
  return [setup, ...settings, ...menu];
}

/** Ledgerly's setup (its own approval triggers left out: checkout has none of them) plus checkout's. */
function stateOf(tenant: RawTenant, offlineFor: string | null, triggers: ReadonlySet<string>): CustomerState {
  const ledgerly = exportState({ ...tenant, triggers: [] });
  return { ...ledgerly, conditions: [...ledgerly.conditions.filter((c) => c.kind !== 'trigger'), ...storeConditions(offlineFor, triggers)] };
}

/** Runs checkout for a state on a build. A planted bug is a failure; anything else is a pass. */
export function payInvoice(state: CustomerState, build: string): Outcome {
  const parsed = parseBuild(build);
  if (parsed === null) return { ok: false, failure: { errorClass: 'UnknownBuild', message: `No Ledgerly build ${build}`, frames: [] } };
  const on = state.conditions.filter((c) => c.kind === 'trigger' && c.value === true);
  // A trouble this runner does not know must fail, not be skipped: replaying without it could pass a
  // capsule on a build that still has the bug, and let a wrong fix through as passing.
  const unknown = on.filter((c) => !FAULT_BY_TRIGGER.has(c.id)).map((c) => c.id);
  if (unknown.length > 0) return { ok: false, failure: { errorClass: 'UnknownTrigger', message: `This runner cannot replay ${unknown.join(', ')}; update reprobase`, frames: [] } };
  const faults = on.map((c) => FAULT_BY_TRIGGER.get(c.id)).filter((f): f is FaultId => f !== undefined);
  // The outcome never depends on the seed (store.test.ts), so any fixed seed will do.
  const outcome = runSession({ tenant: tenantFromState(state), faults, seed: 4127, build: parsed.variant, patched: parsed.patched }).outcome;
  const bug = outcome.bugs[0];
  if (bug === undefined) return { ok: true };
  const failure = FAILURES[bug];
  return { ok: false, failure: { errorClass: failure.errorClass, message: failure.message(outcome.observed.charges.length), frames: [...failure.frames] } };
}

export function ledgerlyPayStore(population: readonly RawTenant[] = generatePopulation()): StoreRunner {
  const byId = new Map(population.map((tenant) => [tenant.id, tenant]));
  let setups: ReadonlyMap<string, ReadonlyMap<string, string>> | null = null;
  // Stored setup only, so a trigger can never count toward exposure.
  const setupOf = (): ReadonlyMap<string, ReadonlyMap<string, string>> => {
    setups ??= new Map(population.map((tenant) => [tenant.id, new Map(stateOf(tenant, tenant.id, new Set()).conditions.filter((c) => c.kind !== 'trigger').map((c) => [c.id as string, stableJson(c.value)]))]));
    return setups;
  };
  const plans = new Set<string>(['starter', 'growth', 'enterprise']);
  return {
    builds: STORE_BUILDS,
    scenario: PAY_SCENARIO,
    triggers: STORE_TRIGGERS,
    customers: (): CustomerSummary[] => population.map((tenant) => ({ id: tenant.id, label: tenant.name, plan: tenant.plan })),
    snapshot: (customer: string, triggers: readonly string[]): CustomerState | null => {
      const tenant = byId.get(customer);
      if (tenant === undefined || triggers.some((id) => !FAULT_BY_TRIGGER.has(id))) return null;
      return stateOf(tenant, tenant.id, new Set(triggers));
    },
    baseline: (plan: string): CustomerState | null => (plans.has(plan) ? stateOf(healthyTenant(plan as RawTenant['plan']), null, new Set()) : null),
    run: (state, build) => payInvoice(state, build),
    countExposed: (conditions: readonly SetupCondition[], except: string): number => {
      let matched = 0;
      for (const [id, setup] of setupOf()) {
        if (id !== except && conditions.every((condition) => setup.get(condition.id) === stableJson(condition.value as JsonValue))) matched += 1;
      }
      return matched;
    },
  };
}

/** Checkout's view of one seeded customer, with its display name: what the Break the store page shows. */
export function storeCustomer(tenant: RawTenant) {
  return tenantFromState(stateOf(tenant, tenant.id, new Set()), tenant.name);
}
