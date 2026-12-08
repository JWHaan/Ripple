/**
 * The condition delta between a failing customer and a healthy baseline on the same plan, and how
 * a subset of that delta is applied to make a probe state.
 *
 * A probe state is the baseline's conditions with some of the failing customer's differences
 * switched on, over the failing customer's records. Records are never mixed: a data fact is a
 * `data_shape` condition, and the adapter decides what switching it off means for the records.
 */
import { stableJson } from '@ripple/contracts';
import type { Condition, ConditionId, CustomerState } from './state.ts';

/** One difference. `from` is the baseline's condition, `to` the failing customer's; null is absent. */
export interface ConditionChange {
  readonly id: ConditionId;
  readonly from: Condition | null;
  readonly to: Condition | null;
}

const sameValue = (a: Condition, b: Condition): boolean => stableJson(a.value) === stableJson(b.value);

/** Every condition whose value differs, or that only one side has. Sorted by id. */
export function conditionDelta(failing: CustomerState, baseline: CustomerState): ConditionChange[] {
  const before = new Map(baseline.conditions.map((condition) => [condition.id, condition]));
  const after = new Map(failing.conditions.map((condition) => [condition.id, condition]));
  const ids = [...new Set([...before.keys(), ...after.keys()])].sort();
  const changes: ConditionChange[] = [];
  for (const id of ids) {
    const from = before.get(id) ?? null;
    const to = after.get(id) ?? null;
    if (from !== null && to !== null && sameValue(from, to)) continue;
    changes.push({ id, from, to });
  }
  return changes;
}

/**
 * Adds every change that an included change requires, transitively. Only requirements that are
 * themselves in the delta are added: one that is not differs in neither state, so it already holds.
 * The result keeps the delta's order.
 */
export function requiresClosure(subset: readonly ConditionChange[], delta: readonly ConditionChange[]): ConditionChange[] {
  const byId = new Map(delta.map((change) => [change.id, change]));
  const included = new Set<ConditionId>();
  const pending = subset.map((change) => change.id);
  while (pending.length > 0) {
    const id = pending.pop() as ConditionId;
    if (included.has(id)) continue;
    included.add(id);
    for (const required of byId.get(id)?.to?.requires ?? []) {
      if (byId.has(required) && !included.has(required)) pending.push(required);
    }
  }
  return delta.filter((change) => included.has(change.id));
}

/** True when every requirement of the subset that is in the delta is also in the subset. */
export function isClosed(subset: readonly ConditionChange[], delta: readonly ConditionChange[]): boolean {
  return requiresClosure(subset, delta).length === subset.length;
}

/** The baseline's conditions with `changes` switched to the failing customer's side, over its records. */
export function applyChanges(failing: CustomerState, baseline: CustomerState, changes: readonly ConditionChange[]): CustomerState {
  const conditions = new Map(baseline.conditions.map((condition) => [condition.id, condition]));
  for (const change of changes) {
    if (change.to === null) conditions.delete(change.id);
    else conditions.set(change.id, change.to);
  }
  return {
    tenant: failing.tenant,
    plan: failing.plan,
    conditions: [...conditions.values()].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)),
    records: failing.records,
  };
}

/** True for a trigger event (a double click, a dropped connection) rather than stored setup. */
export function isTrigger(change: ConditionChange): boolean {
  return (change.to ?? change.from)?.kind === 'trigger';
}
