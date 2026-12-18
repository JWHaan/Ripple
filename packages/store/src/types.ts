/**
 * The session contract Track A (the store) hands to Track B (escalation, shrink, capsule).
 *
 * A recording is the full event log of one checkout session. Input events (ui, config, fault)
 * are what the customer, their account settings and the world did. Derived events (net, state)
 * are what the store did in response: `replay` recomputes them from the inputs, so a shrinker
 * deletes inputs only and never edits derived events.
 */
export const SESSION_SCHEMA = 'reprobase.session/1';

export const FAULT_IDS = ['wifi_drop_at_payment', 'currency_switch', 'expired_coupon', 'double_click_pay', 'slow_card_network', 'vpn_ip_switch'] as const;
export type FaultId = (typeof FAULT_IDS)[number];

export const BUG_IDS = ['PAY-1', 'PAY-2', 'PAY-3'] as const;
export type BugId = (typeof BUG_IDS)[number];

export const BUILD_VARIANTS = ['buggy', 'fixed'] as const;
export type BuildVariant = (typeof BUILD_VARIANTS)[number];

export const INPUT_KINDS = ['ui', 'config', 'fault'] as const;
export const DERIVED_KINDS = ['net', 'state'] as const;
export type InputKind = (typeof INPUT_KINDS)[number];
export type DerivedKind = (typeof DERIVED_KINDS)[number];
export type EventKind = InputKind | DerivedKind;

export type EventValue = string | number | boolean;

export interface CapturedEvent {
  /** Stable within a session ("e07" for inputs, "d07.1" for derived). A shrinker removes by id. */
  readonly id: string;
  /** Position in the full log, from 0. */
  readonly seq: number;
  /** Virtual clock offset from session start. Never wall time. */
  readonly atMs: number;
  readonly kind: EventKind;
  /** What happened, e.g. "click", "POST /payments", "flag". */
  readonly name: string;
  /** What it happened to, e.g. "button#pay". */
  readonly target?: string;
  /** Already redacted: personal values read "[removed]". */
  readonly data: Readonly<Record<string, EventValue>>;
  /** Set on events a fault injected. */
  readonly causedBy?: FaultId;
  /** True for net and state events, which replay recomputes. */
  readonly derived: boolean;
}

/** An input event as replay consumes it: what a shrinker keeps or deletes. */
export type InputEvent = CapturedEvent & { readonly kind: InputKind; readonly derived: false };

export interface BuildRef {
  readonly variant: BuildVariant;
  readonly version: string;
}

export interface Observations {
  /** Amounts charged to the card, in minor units of the charge currency, in order. */
  readonly charges: readonly number[];
  readonly chargeCurrency: string;
  /** What the invoice should have cost in that currency, in minor units. */
  readonly expectedAmount: number;
  /** What the customer's screen shows at the end. */
  readonly screen: 'idle' | 'processing' | 'paid' | 'offline_error' | 'declined';
}

export interface Outcome {
  readonly status: 'ok' | 'bug';
  /** Every planted bug the session hit, primary first. */
  readonly bugs: readonly BugId[];
  readonly symptom: string;
  /** The oracle check that failed or passed, in words a reviewer can read. */
  readonly assertion: string;
  readonly observed: Observations;
}

export interface SessionRecording {
  readonly schema: typeof SESSION_SCHEMA;
  readonly sessionId: string;
  /** Pseudonymous tenant id, e.g. "t_1a2b". Never a company name in the recording. */
  readonly tenantId: string;
  readonly seed: number;
  readonly build: BuildRef;
  /** Faults the person picked. The events they injected carry causedBy. */
  readonly faults: readonly FaultId[];
  readonly events: readonly CapturedEvent[];
  readonly outcome: Outcome;
  readonly redaction: { readonly rulesetVersion: string; readonly fieldsRemoved: number };
}

export function isInput(event: CapturedEvent): event is InputEvent {
  return !event.derived;
}
