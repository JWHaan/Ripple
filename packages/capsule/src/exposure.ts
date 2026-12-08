/**
 * Exposure: how many other tenants are in the same position. A tenant is exposed when its current
 * state has every minimal condition with the failing customer's value (and lacks any condition the
 * failing customer lacks). Only counts leave this module.
 *
 * Compare like with like: redact the population with the same policy as the capsule, so pii and
 * secret values compare as their fake and removed forms.
 */
import { stableJson } from '@ripple/contracts';
import type { ConditionChange } from './diff.ts';
import type { CustomerState } from './state.ts';

export interface Exposure {
  readonly matched: number;
  readonly scanned: number;
}

export function isExposed(state: CustomerState, minimal: readonly ConditionChange[]): boolean {
  const values = new Map(state.conditions.map((condition) => [condition.id, stableJson(condition.value)]));
  return minimal.every((change) => (change.to === null ? !values.has(change.id) : values.get(change.id) === stableJson(change.to.value)));
}

/** `exclude` is the failing tenant's id (in the population's own form), which never counts itself. */
export function exposure(minimal: readonly ConditionChange[], population: Iterable<CustomerState>, exclude: string): Exposure {
  let matched = 0;
  let scanned = 0;
  for (const state of population) {
    if (state.tenant === exclude) continue;
    scanned += 1;
    if (isExposed(state, minimal)) matched += 1;
  }
  return { matched, scanned };
}
