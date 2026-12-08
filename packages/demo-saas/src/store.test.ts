import assert from 'node:assert/strict';
import { test } from 'node:test';
import { reproduce, reproduceFromStore, type CustomerState, type RedactionPolicy } from '@ripple/capsule';
import { exportState, ledgerlyAdapter, runScenario } from './adapter.ts';
import { APPROVAL_QUORUM, APPROVE_DOUBLE_CLICK, APPROVE_FROM_MOBILE, LEGACY_APPROVAL_CHAIN, PARALLEL_APPROVALS, SCIM_DEPROVISIONED_APPROVER, SESSION_EXPIRED, SSO_ENFORCED } from './catalog.ts';
import { RECORD_FIELDS } from './records.ts';
import { ledgerlyStore } from './store.ts';
import { BUG1_EXPOSURE, BUG3_EXPOSURE, BUG3_SCENARIO, escalation, generatePopulation } from './tenants.ts';

const policy: RedactionPolicy = { key: 'demo-lab-installation-key-0123456789abcdef', recordFields: RECORD_FIELDS };
const population = generatePopulation();
const store = ledgerlyStore(population);
const ALL_TRIGGERS = [APPROVE_DOUBLE_CLICK, SESSION_EXPIRED, APPROVE_FROM_MOBILE];

const value = (state: CustomerState, id: string): unknown => state.conditions.find((condition) => condition.id === id)?.value;
const hasBug1 = (state: CustomerState): boolean => [SSO_ENFORCED, LEGACY_APPROVAL_CHAIN, SCIM_DEPROVISIONED_APPROVER].every((id) => value(state, id) === true);
const hasBug3 = (state: CustomerState): boolean => value(state, PARALLEL_APPROVALS) === true && value(state, APPROVAL_QUORUM) === 'two';

function snapshot(customer: string, triggers: readonly string[]): CustomerState {
  const state = store.snapshot(customer, triggers);
  if (state === null || state instanceof Promise) throw new Error(`no snapshot for ${customer}`);
  return state;
}

test('bug 3: a double click approves alone with parallel approvals and a two-approver quorum, on 1.4 only', () => {
  const esc = escalation('bug3', 1);
  const failing = exportState(esc.failing);
  const on14 = runScenario(failing, BUG3_SCENARIO, '1.4');
  assert.equal(on14.ok, false);
  if (on14.ok) return;
  assert.equal(on14.failure.errorClass, 'ExpectationFailed');
  assert.match(on14.failure.message, /is approved, expected pending/);
  assert.equal(runScenario(failing, BUG3_SCENARIO, '1.5').ok, true);
  // The same customer without the double click is fine: the hidden setup alone is not enough.
  assert.equal(runScenario(exportState({ ...esc.failing, triggers: [] }), BUG3_SCENARIO, '1.4').ok, true);
  assert.equal(runScenario(exportState(esc.baseline), BUG3_SCENARIO, '1.4').ok, true);
});

test('bug 3: every escalation shrinks to the two setup conditions plus the trigger, and exposure ignores the trigger', async () => {
  const states = population.map(exportState);
  for (const seed of [1, 2, 3, 4, 5]) {
    const esc = escalation('bug3', seed);
    assert.deepEqual(esc.planted, [APPROVE_DOUBLE_CLICK, PARALLEL_APPROVALS, APPROVAL_QUORUM].sort());
    const result = await reproduce({ issueKey: `SUP-${seed}`, failing: exportState(esc.failing), baseline: exportState(esc.baseline), population: states, scenario: esc.scenario, build: esc.build, adapter: ledgerlyAdapter, redaction: policy });
    assert.equal(result.status, 'capsule', `seed ${seed}`);
    if (result.status !== 'capsule') continue;
    assert.deepEqual(result.capsule.conditions.map((condition) => condition.id).sort(), esc.planted, `seed ${seed}`);
    assert.equal(result.capsule.conditions.find((condition) => condition.id === APPROVE_DOUBLE_CLICK)?.kind, 'trigger');
    assert.deepEqual(result.capsule.exposure, { matched: BUG3_EXPOSURE, scanned: population.length });
  }
});

test('the reference store lists every customer and offers a simulated trigger menu', () => {
  const customers = store.customers();
  assert.ok(Array.isArray(customers));
  assert.equal(customers.length, 200);
  assert.deepEqual(store.triggers.map((option) => option.id), ALL_TRIGGERS);
  assert.deepEqual(store.builds, ['1.4', '1.5']);
  assert.deepEqual(store.scenario, BUG3_SCENARIO);
});

test('snapshot is deterministic, carries every trigger, and refuses unknown customers and triggers', () => {
  const first = snapshot('t_001', [APPROVE_DOUBLE_CLICK]);
  assert.deepEqual(snapshot('t_001', [APPROVE_DOUBLE_CLICK]), first);
  assert.deepEqual(first.conditions.filter((condition) => condition.kind === 'trigger').map((condition) => [condition.id, condition.value]), [
    [APPROVE_DOUBLE_CLICK, true],
    [SESSION_EXPIRED, false],
    [APPROVE_FROM_MOBILE, false],
  ]);
  assert.equal(store.snapshot('t_999', []), null);
  assert.equal(store.snapshot('t_001', ['trigger:wifi_drop']), null);
  assert.equal(store.baseline('platinum'), null);
});

test('a healthy store passes on both builds with every trigger, for every plan', () => {
  for (const plan of ['starter', 'growth', 'enterprise']) {
    const healthy = store.baseline(plan);
    if (healthy === null || healthy instanceof Promise) throw new Error(plan);
    assert.equal(healthy.conditions.every((condition) => condition.kind !== 'trigger' || condition.value === false), true);
    const triggered = { ...healthy, conditions: healthy.conditions.map((condition) => (condition.kind === 'trigger' ? { ...condition, value: true } : condition)) };
    for (const build of ['1.4', '1.5']) assert.equal(runScenario(triggered, BUG3_SCENARIO, build).ok, true, `${plan} ${build}`);
  }
});

test('on 1.4 only bug 1 customers fail without triggers; a double click adds bug 3 customers; 1.5 fixes both', () => {
  const ids = population.map((tenant) => tenant.id);
  const failingOn = (build: string, triggers: readonly string[]): string[] => ids.filter((id) => !runScenario(snapshot(id, triggers), BUG3_SCENARIO, build).ok);
  const quiet = failingOn('1.4', []);
  assert.equal(quiet.length, BUG1_EXPOSURE);
  assert.ok(quiet.every((id) => hasBug1(snapshot(id, []))));
  const doubled = failingOn('1.4', [APPROVE_DOUBLE_CLICK]);
  const expected = ids.filter((id) => {
    const state = snapshot(id, []);
    return hasBug1(state) || (hasBug3(state) && value(state, LEGACY_APPROVAL_CHAIN) !== true);
  });
  assert.deepEqual(doubled, expected);
  assert.ok(doubled.length > quiet.length);
  assert.equal(failingOn('1.4', [SESSION_EXPIRED, APPROVE_FROM_MOBILE]).length, BUG1_EXPOSURE);
  assert.deepEqual(failingOn('1.5', ALL_TRIGGERS), []);
});

test('reproducing a store customer: snapshot plus double click shrinks to 2 setup conditions and 1 trigger', async () => {
  const customer = population.find((tenant) => {
    const state = exportState(tenant);
    return hasBug3(state) && !hasBug1(state) && value(state, LEGACY_APPROVAL_CHAIN) !== true;
  });
  assert.ok(customer !== undefined);
  const result = await reproduceFromStore(store, { issueKey: 'SUP-77', customer: customer.id, triggers: [APPROVE_DOUBLE_CLICK, SESSION_EXPIRED], build: '1.4', redaction: policy });
  assert.equal(result.status, 'capsule');
  if (result.status !== 'capsule') return;
  const { capsule } = result;
  assert.deepEqual(capsule.conditions.map((condition) => condition.id).sort(), [APPROVE_DOUBLE_CLICK, PARALLEL_APPROVALS, APPROVAL_QUORUM].sort());
  assert.ok(capsule.stats.differences > capsule.conditions.length);
  // Everyone else with the same hidden setup, whatever they clicked.
  assert.deepEqual(capsule.exposure, { matched: BUG3_EXPOSURE - 1, scanned: population.length - 1 });
  assert.notEqual(capsule.tenant, customer.id);
});
