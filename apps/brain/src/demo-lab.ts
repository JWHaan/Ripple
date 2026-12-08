/**
 * Demo Lab mode: the customers come from Ledgerly, the seeded demo SaaS. Each linkable customer is
 * one escalation (a failing tenant and a healthy tenant on the same plan); exposure is counted over
 * the seeded population of 200.
 */
import type { CustomerState } from '@ripple/capsule';
import { escalation, exportState, generatePopulation, ledgerlyAdapter, RECORD_FIELDS, type BugId, type Escalation } from '@ripple/demo-saas';
import type { CapsuleCase, CapsuleSource } from './capsules.ts';
import type { CapsuleTenantOption } from './ui-contract.ts';

interface DemoCase {
  readonly id: string;
  readonly bug: BugId;
  readonly seed: number;
}

export const DEMO_CASES: readonly DemoCase[] = [
  { id: 'ledgerly-bug1-1', bug: 'bug1', seed: 1 },
  { id: 'ledgerly-bug1-2', bug: 'bug1', seed: 2 },
  { id: 'ledgerly-bug2-1', bug: 'bug2', seed: 1 },
  { id: 'ledgerly-bug2-2', bug: 'bug2', seed: 2 },
];

function option(demo: DemoCase, esc: Escalation): CapsuleTenantOption {
  return { id: demo.id, label: `${esc.failing.name} (${esc.failing.plan})`, summary: esc.title };
}

let options: readonly CapsuleTenantOption[] | null = null;
let population: readonly CustomerState[] | null = null;
function seededPopulation(): readonly CustomerState[] {
  population ??= generatePopulation().map(exportState);
  return population;
}

export const demoLabSource: CapsuleSource = {
  adapter: ledgerlyAdapter,
  recordFields: RECORD_FIELDS,
  tenants: () => (options ??= DEMO_CASES.map((demo) => option(demo, escalation(demo.bug, demo.seed)))),
  load(tenantId: string): CapsuleCase | null {
    const demo = DEMO_CASES.find((entry) => entry.id === tenantId);
    if (demo === undefined) return null;
    const esc = escalation(demo.bug, demo.seed);
    return { failing: exportState(esc.failing), baseline: exportState(esc.baseline), population: seededPopulation, scenario: esc.scenario, build: esc.build };
  },
};
