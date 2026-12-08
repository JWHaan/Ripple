/**
 * Ledgerly as a StoreRunner: the reference implementation of Handoff 1, until the store lands.
 *
 * Customers are the seeded population. The one scenario is "approve a large invoice, which then
 * waits for the others": bug 1 fails it from hidden setup alone, bug 3 needs hidden setup plus the
 * "Approve clicked twice" trigger. Bug 2 lives in another scenario and stays a seeded escalation.
 */
import { stableJson } from '@ripple/contracts';
import type { CustomerState, CustomerSummary, SetupCondition, StoreRunner, TriggerOption } from '@ripple/capsule';
import { exportState, runScenario, type RawTenant } from './adapter.ts';
import { TRIGGER_IDS, TRIGGERS } from './catalog.ts';
import { BUILDS } from './ledgerly.ts';
import { BUG3_SCENARIO, generatePopulation, healthyTenant } from './tenants.ts';

const PLANS: ReadonlySet<string> = new Set<RawTenant['plan']>(['starter', 'growth', 'enterprise']);
const isPlan = (plan: string): plan is RawTenant['plan'] => PLANS.has(plan);

export const LEDGERLY_TRIGGERS: readonly TriggerOption[] = TRIGGERS.map((def) => ({ id: def.id as TriggerOption['id'], label: def.label(true) }));

export function ledgerlyStore(population: readonly RawTenant[] = generatePopulation()): StoreRunner {
  const byId = new Map(population.map((tenant) => [tenant.id, tenant]));
  // Stored setup only, so a trigger can never count toward exposure.
  let setups: ReadonlyMap<string, ReadonlyMap<string, string>> | null = null;
  const setupOf = (): ReadonlyMap<string, ReadonlyMap<string, string>> => {
    setups ??= new Map(population.map((tenant) => [tenant.id, new Map(exportState({ ...tenant, triggers: [] }).conditions.map((condition) => [condition.id as string, stableJson(condition.value)]))]));
    return setups;
  };

  return {
    builds: BUILDS,
    scenario: BUG3_SCENARIO,
    triggers: LEDGERLY_TRIGGERS,
    customers: (): CustomerSummary[] => population.map((tenant) => ({ id: tenant.id, label: tenant.name, plan: tenant.plan })),
    snapshot: (customer: string, triggers: readonly string[]): CustomerState | null => {
      const tenant = byId.get(customer);
      if (tenant === undefined || triggers.some((id) => !TRIGGER_IDS.has(id))) return null;
      return exportState({ ...tenant, triggers });
    },
    baseline: (plan: string): CustomerState | null => (isPlan(plan) ? exportState(healthyTenant(plan)) : null),
    run: (state, build) => runScenario(state, BUG3_SCENARIO, build),
    countExposed: (conditions: readonly SetupCondition[], except: string): number => {
      let matched = 0;
      for (const [id, setup] of setupOf()) {
        if (id !== except && conditions.every((condition) => setup.get(condition.id) === stableJson(condition.value))) matched += 1;
      }
      return matched;
    },
  };
}
