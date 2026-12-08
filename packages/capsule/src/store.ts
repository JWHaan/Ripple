/**
 * StoreRunner: Handoff 1, what a store implements so Reprobase can reproduce its failures.
 *
 * It is a thin layer over StateAdapter for an app with one scenario (placing an order) whose
 * failures depend on a customer's hidden setup plus the triggers a judge picks. Triggers are
 * ordinary conditions of kind `trigger`, so the shrink can return a mix of setup and triggers
 * without knowing which is which. See docs/state-format.md.
 */
import type { ConditionChange } from './diff.ts';
import { isTrigger } from './diff.ts';
import type { Exposure } from './exposure.ts';
import { reproduce, type PhaseEvent, type ReproduceResult } from './capsule.ts';
import type { RedactionPolicy } from './redact.ts';
import type { ConditionId, CustomerState, JsonValue, Outcome, Scenario, StateAdapter } from './state.ts';

type Maybe<T> = T | Promise<T>;

export interface CustomerSummary {
  readonly id: string;
  /** What the customer picker shows. */
  readonly label: string;
  readonly plan: string;
}

export interface TriggerOption {
  /** A `trigger:` condition id that snapshot can switch on. */
  readonly id: ConditionId;
  /** Plain words for the menu and the chip, e.g. "Pay clicked twice". */
  readonly label: string;
}

/** One hidden-setup condition with the failing customer's value, as countExposed receives it. */
export interface SetupCondition {
  readonly id: ConditionId;
  readonly value: JsonValue;
}

export interface StoreRunner {
  readonly builds: readonly string[];
  /** What run() does, as data. It is stored in the capsule so a reader knows what failed. */
  readonly scenario: Scenario;
  /** The trigger menu. Every trigger is simulated and deterministic. */
  readonly triggers: readonly TriggerOption[];
  customers(): Maybe<readonly CustomerSummary[]>;
  /**
   * The customer's raw state: every setup condition, plus every trigger (true when picked, else
   * false). Must be deterministic: Reprobase stores only the customer id and the trigger ids and
   * calls this again when someone presses Reproduce. Null for an unknown customer or trigger.
   */
  snapshot(customer: string, triggers: readonly string[]): Maybe<CustomerState | null>;
  /** A healthy store on the same plan, every trigger false. Null for an unknown plan. */
  baseline(plan: string): Maybe<CustomerState | null>;
  /** Runs the scenario against a state on a build. A failure is the bug. */
  run(state: CustomerState, build: string): Maybe<Outcome>;
  /**
   * How many other customers (never `except`) have every one of these setup conditions with
   * these values. Triggers, secret and personal conditions are never passed.
   */
  countExposed(conditions: readonly SetupCondition[], except: string): Maybe<number>;
}

/** The store as the engine's StateAdapter. The engine's scenario is always `store.scenario`. */
export function adapterOf(store: StoreRunner): StateAdapter {
  return { builds: store.builds, run: (state, _scenario, build) => store.run(state, build) };
}

/**
 * What countExposed is asked about: the minimal conditions that are stored setup, with values that
 * may be shown. A condition only the baseline has is left out, as are secret and personal values,
 * which have been replaced by the time a capsule exists. The count is then an upper bound.
 */
export function setupConditions(minimal: readonly ConditionChange[]): SetupCondition[] {
  return minimal.flatMap((change) => {
    const to = change.to;
    if (to === null || isTrigger(change) || to.sensitivity === 'secret' || to.sensitivity === 'pii') return [];
    return [{ id: change.id, value: to.value }];
  });
}

/** The capsule's exposure, counted by the store. `except` is the failing customer's raw id. */
export function storeExposure(store: StoreRunner, except: string): (minimal: readonly ConditionChange[]) => Promise<Exposure> {
  return async (minimal) => {
    const [matched, customers] = await Promise.all([store.countExposed(setupConditions(minimal), except), store.customers()]);
    return { matched, scanned: Math.max(0, customers.length - 1) };
  };
}

export interface StoreReproduceInput {
  readonly issueKey: string;
  readonly customer: string;
  readonly triggers: readonly string[];
  readonly build: string;
  readonly redaction: RedactionPolicy;
  readonly maxProbes?: number;
  readonly now?: () => Date;
  readonly onPhase?: (event: PhaseEvent) => void;
}

export type StoreReproduceResult = ReproduceResult | { readonly status: 'unknown_customer'; readonly probes: 0 };

/** Press Reproduce on a customer and their triggers: snapshot, baseline, then the usual pipeline. */
export async function reproduceFromStore(store: StoreRunner, input: StoreReproduceInput): Promise<StoreReproduceResult> {
  const failing = await store.snapshot(input.customer, input.triggers);
  if (failing === null) return { status: 'unknown_customer', probes: 0 };
  const baseline = await store.baseline(failing.plan);
  if (baseline === null) return { status: 'plan_mismatch', probes: 0 };
  return reproduce({
    issueKey: input.issueKey,
    failing,
    baseline,
    scenario: store.scenario,
    build: input.build,
    adapter: adapterOf(store),
    redaction: input.redaction,
    exposure: storeExposure(store, input.customer),
    ...(input.maxProbes === undefined ? {} : { maxProbes: input.maxProbes }),
    ...(input.now === undefined ? {} : { now: input.now }),
    ...(input.onPhase === undefined ? {} : { onPhase: input.onPhase }),
  });
}
