/**
 * Shrink: from "this customer fails and that one does not" to the few conditions that cause it.
 *
 *   1. The failing state must fail on the build; its signature is the one to keep.
 *   2. The baseline's conditions over the failing customer's records must pass.
 *   3. ddmin over the condition delta. A probe fails only with the same signature, and every
 *      probe switches on what its changes require (requiresClosure).
 *   4. ddmin again over the closure of that result, accepting only closed subsets. Pass 1 can keep
 *      a condition only for what it drags in; pass 2 keeps the requirement itself instead. The result
 *      is the smallest closed set of changes from which removing any one passes or breaks a
 *      requirement.
 *
 * All runs share one probe budget. No raw state is kept in the report beyond the changes.
 */
import { ddmin, DEFAULT_MAX_PROBES } from './ddmin.ts';
import { applyChanges, conditionDelta, isClosed, requiresClosure, type ConditionChange } from './diff.ts';
import { sameSignature, signatureOf, type FailureSignature } from './signature.ts';
import type { CustomerState, Failure, Scenario, StateAdapter } from './state.ts';

export interface ShrinkProbe {
  readonly phase: 'confirm' | 'shrink';
  readonly probes: number;
  /** Conditions switched to the failing side; for the first confirm run, every condition. */
  readonly size: number;
  readonly fails: boolean;
}

export interface ShrinkInput {
  readonly failing: CustomerState;
  readonly baseline: CustomerState;
  readonly scenario: Scenario;
  readonly build: string;
  readonly adapter: StateAdapter;
  readonly maxProbes?: number;
  readonly onProbe?: (probe: ShrinkProbe) => void;
}

export type ShrinkReport =
  | { readonly status: 'plan_mismatch'; readonly probes: 0 }
  | { readonly status: 'not_reproducible'; readonly probes: number }
  | { readonly status: 'baseline_fails'; readonly signature: FailureSignature; readonly probes: number }
  | {
      readonly status: 'minimal' | 'exhausted';
      readonly signature: FailureSignature;
      readonly failure: Failure;
      readonly delta: readonly ConditionChange[];
      readonly minimal: readonly ConditionChange[];
      readonly probes: number;
      /** Other ways the scenario failed on some probe, one entry per distinct signature. */
      readonly secondFailures: readonly FailureSignature[];
    };

export async function shrink(input: ShrinkInput): Promise<ShrinkReport> {
  const { failing, baseline, scenario, build, adapter } = input;
  if (failing.plan !== baseline.plan) return { status: 'plan_mismatch', probes: 0 };
  const budget = input.maxProbes ?? DEFAULT_MAX_PROBES;
  let probes = 0;

  const run = async (changes: readonly ConditionChange[] | 'all'): Promise<Failure | null> => {
    probes += 1;
    const state = changes === 'all' ? failing : applyChanges(failing, baseline, changes);
    const outcome = await adapter.run(state, scenario, build);
    return outcome.ok ? null : outcome.failure;
  };
  const report = (phase: ShrinkProbe['phase'], size: number, fails: boolean): void => input.onProbe?.({ phase, probes, size, fails });

  const failure = await run('all');
  report('confirm', failing.conditions.length, failure !== null);
  if (failure === null) return { status: 'not_reproducible', probes };
  const signature = signatureOf(failure);

  const healthy = await run([]);
  report('confirm', 0, healthy !== null);
  if (healthy !== null) return { status: 'baseline_fails', signature: signatureOf(healthy), probes };

  const delta = conditionDelta(failing, baseline);
  const others = new Map<string, FailureSignature>();
  const failsTheSameWay = async (changes: readonly ConditionChange[]): Promise<boolean> => {
    const result = await run(changes);
    if (result === null) return false;
    const seen = signatureOf(result);
    if (sameSignature(seen, signature)) return true;
    others.set(seen.hash, seen);
    return false;
  };

  // A probe runs the subset with everything it requires, so that is the size reported.
  const first = await ddmin(delta, (subset) => failsTheSameWay(requiresClosure(subset, delta)), {
    maxProbes: Math.max(budget - probes, 0),
    onProbe: (probe) => report('shrink', requiresClosure(probe.subset, delta).length, probe.fails),
  });
  const closed = requiresClosure(first.minimal, delta);
  const second = await ddmin(closed, (subset) => isClosed(subset, delta) && failsTheSameWay(subset), {
    maxProbes: Math.max(budget - probes, 0),
    onProbe: (probe) => report('shrink', probe.size, probe.fails),
  });

  return {
    status: first.exhausted || second.exhausted ? 'exhausted' : 'minimal',
    signature,
    failure,
    delta,
    minimal: second.minimal,
    probes,
    secondFailures: [...others.values()],
  };
}
