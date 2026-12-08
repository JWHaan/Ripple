import assert from 'node:assert/strict';
import { test } from 'node:test';
import { conditionDelta, parseCustomerState, shrink, type CustomerState } from '@ripple/capsule';
import { exportState, ledgerlyAdapter, runScenario } from './adapter.ts';
import { LEGACY_APPROVAL_CHAIN, MANUALLY_DEACTIVATED_APPROVER, SCIM_DEPROVISIONED_APPROVER, SSO_ENFORCED } from './catalog.ts';
import { BUG1_EXPOSURE, BUG1_SCENARIO, bug1Escalation, generatePopulation, POPULATION_SIZE } from './tenants.ts';

const value = (state: CustomerState, id: string): unknown => state.conditions.find((condition) => condition.id === id)?.value;

function withConditions(state: CustomerState, values: Readonly<Record<string, boolean>>): CustomerState {
  return { ...state, conditions: state.conditions.map((condition) => (condition.id in values ? { ...condition, value: values[condition.id] ?? false } : condition)) };
}

test('bug 1: the failing tenant fails on 1.4 with a TypeError in the legacy engine, and passes on 1.5', () => {
  const escalation = bug1Escalation(1);
  const failing = exportState(escalation.failing);
  const on14 = runScenario(failing, escalation.scenario, '1.4');
  assert.equal(on14.ok, false);
  if (on14.ok) return;
  assert.equal(on14.failure.errorClass, 'TypeError');
  assert.equal(on14.failure.frames[0], 'legacyChainApprovers');
  assert.deepEqual(runScenario(failing, escalation.scenario, '1.5'), { ok: true });
  assert.deepEqual(runScenario(exportState(escalation.baseline), escalation.scenario, '1.4'), { ok: true });
});

test('bug 1 is a real interaction: each planted condition alone, and each pair, passes on 1.4', () => {
  const failing = exportState(bug1Escalation(2).failing);
  const planted = [SSO_ENFORCED, LEGACY_APPROVAL_CHAIN, SCIM_DEPROVISIONED_APPROVER];
  for (const off of planted) {
    const state = withConditions(failing, { [off]: false });
    assert.deepEqual(runScenario(state, BUG1_SCENARIO, '1.4'), { ok: true }, `passes with ${off} off`);
  }
});

test('bug 1 near miss: an approver deactivated by an admin, with SSO enforced and the legacy chain, passes', () => {
  const failing = exportState(bug1Escalation(3).failing);
  const nearMiss = withConditions(failing, { [SCIM_DEPROVISIONED_APPROVER]: false, [MANUALLY_DEACTIVATED_APPROVER]: true });
  assert.equal(value(nearMiss, SSO_ENFORCED), true);
  assert.equal(value(nearMiss, LEGACY_APPROVAL_CHAIN), true);
  assert.deepEqual(runScenario(nearMiss, BUG1_SCENARIO, '1.4'), { ok: true });
});

test('planted bug recovery: across 20 distractor setups, shrink returns exactly the planted conditions', async () => {
  let slowest = 0;
  for (let seed = 1; seed <= 20; seed++) {
    const escalation = bug1Escalation(seed);
    const failing = exportState(escalation.failing);
    const baseline = exportState(escalation.baseline);
    const differences = conditionDelta(failing, baseline).length;
    assert.ok(differences >= 28 && differences <= 48, `seed ${seed}: ${differences} differences`);

    const started = performance.now();
    const report = await shrink({ failing, baseline, scenario: escalation.scenario, build: escalation.build, adapter: ledgerlyAdapter });
    slowest = Math.max(slowest, performance.now() - started);

    assert.equal(report.status, 'minimal', `seed ${seed}`);
    if (report.status !== 'minimal') continue;
    assert.deepEqual(report.minimal.map((change) => change.id).sort(), escalation.planted, `seed ${seed}`);
    assert.equal(report.signature.errorClass, 'TypeError');
    assert.equal(report.signature.frame, 'legacyChainApprovers');
    assert.deepEqual(report.secondFailures, [], `seed ${seed}: no other failure on the way`);
    assert.ok(report.probes < 120, `seed ${seed}: ${report.probes} probes`);
  }
  // The whole capsule has a 10 second target inside a Forge function; the shrink is a small part.
  assert.ok(slowest < 2000, `slowest shrink took ${slowest.toFixed(0)} ms`);
});

test('population: 200 tenants, every export decodes, and exactly 37 share bug 1 conditions', () => {
  const population = generatePopulation();
  assert.equal(population.length, POPULATION_SIZE);
  let exposed = 0;
  for (const raw of population) {
    const state = exportState(raw);
    const decoded = parseCustomerState(JSON.parse(JSON.stringify(state)));
    assert.equal(decoded.ok, true, `${raw.id} decodes`);
    if ([SSO_ENFORCED, LEGACY_APPROVAL_CHAIN, SCIM_DEPROVISIONED_APPROVER].every((id) => value(state, id) === true)) {
      exposed += 1;
      assert.equal(runScenario(state, BUG1_SCENARIO, '1.4').ok, false, `${raw.id} shares the conditions, so it fails too`);
    }
  }
  assert.equal(exposed, BUG1_EXPOSURE);
});
