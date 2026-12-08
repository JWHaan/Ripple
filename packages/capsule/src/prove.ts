/**
 * Proof that each minimal condition is needed, and that the failure is not a flake.
 *
 *   necessity matrix  for each condition, the minimal set without it (and without anything in the set
 *                     that requires it, so the probe stays consistent) must not fail the same way
 *   flake check       the minimal state fails the same way on every one of `flakeRuns` runs
 */
import { applyChanges, requiresClosure, type ConditionChange } from './diff.ts';
import { sameSignature, signatureOf, type FailureSignature } from './signature.ts';
import type { ConditionId, CustomerState, Scenario, StateAdapter } from './state.ts';

export type ProbeOutcome = 'passes' | 'fails_same' | 'fails_other';

export interface NecessityRow {
  readonly id: ConditionId;
  /** Removed for this probe: the condition and anything in the minimal set that requires it. */
  readonly removed: readonly ConditionId[];
  readonly outcome: ProbeOutcome;
}

export interface Proof {
  readonly matrix: readonly NecessityRow[];
  readonly flake: { readonly runs: number; readonly failures: number };
  /** Every row stopped the failure and every flake run reproduced it. */
  readonly holds: boolean;
}

export interface ProveInput {
  readonly failing: CustomerState;
  readonly baseline: CustomerState;
  readonly delta: readonly ConditionChange[];
  readonly minimal: readonly ConditionChange[];
  readonly scenario: Scenario;
  readonly build: string;
  readonly adapter: StateAdapter;
  readonly signature: FailureSignature;
  readonly flakeRuns?: number;
}

export const DEFAULT_FLAKE_RUNS = 3;

export async function outcomeOf(adapter: StateAdapter, state: CustomerState, scenario: Scenario, build: string, signature: FailureSignature): Promise<ProbeOutcome> {
  const result = await adapter.run(state, scenario, build);
  if (result.ok) return 'passes';
  return sameSignature(signatureOf(result.failure), signature) ? 'fails_same' : 'fails_other';
}

export async function prove(input: ProveInput): Promise<Proof> {
  const { failing, baseline, delta, minimal, scenario, build, adapter, signature } = input;
  const run = (changes: readonly ConditionChange[]): Promise<ProbeOutcome> => outcomeOf(adapter, applyChanges(failing, baseline, changes), scenario, build, signature);

  const matrix: NecessityRow[] = [];
  for (const change of minimal) {
    const removed = minimal.filter((other) => requiresClosure([other], delta).some((required) => required.id === change.id));
    const kept = minimal.filter((other) => !removed.includes(other));
    matrix.push({ id: change.id, removed: removed.map((other) => other.id), outcome: await run(kept) });
  }

  const runs = input.flakeRuns ?? DEFAULT_FLAKE_RUNS;
  let failures = 0;
  for (let attempt = 0; attempt < runs; attempt++) {
    if ((await run(minimal)) === 'fails_same') failures += 1;
  }

  return {
    matrix,
    flake: { runs, failures },
    holds: failures === runs && matrix.every((row) => row.outcome !== 'fails_same'),
  };
}
