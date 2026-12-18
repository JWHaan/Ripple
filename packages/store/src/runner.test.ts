import assert from 'node:assert/strict';
import { test } from 'node:test';
import { conditionDelta, reproduceFromStore, type CustomerState, type RedactionPolicy } from '@ripple/capsule';
import { generatePopulation, RECORD_FIELDS } from '@ripple/demo-saas';
import { MULTI_CURRENCY, OFFLINE_PAYMENTS } from './customers.ts';
import { BUGS } from './faults.ts';
import { ledgerlyPayStore, payInvoice, PAY_SCENARIO, storeCustomer, STORE_TRIGGERS, triggerId } from './runner.ts';
import { FAULT_IDS, type BugId } from './types.ts';

const policy: RedactionPolicy = { key: 'demo-lab-installation-key-0123456789abcdef', recordFields: RECORD_FIELDS };
const population = generatePopulation();
const store = ledgerlyPayStore(population);
const customers = population.map(storeCustomer);

function snapshot(customer: string, triggers: readonly string[]): CustomerState {
  const state = store.snapshot(customer, triggers);
  if (state === null || state instanceof Promise) throw new Error(`no snapshot for ${customer}`);
  return state;
}

function exposedTo(bug: BugId): { readonly id: string; readonly flag: string } {
  const info = BUGS.find((b) => b.id === bug);
  assert.ok(info);
  const customer = customers.find((c) => c.flags[info.flag] && (info.flag === 'offline_queue' || c.flags.offline_queue));
  assert.ok(customer, `someone is exposed to ${bug}`);
  return { id: customer.id, flag: info.flag === 'offline_queue' ? OFFLINE_PAYMENTS : MULTI_CURRENCY };
}

test('the store lists the 200 Ledgerly customers, five simulated triggers and Ledgerly builds', () => {
  const listed = store.customers();
  assert.ok(Array.isArray(listed));
  assert.equal(listed.length, 200);
  assert.deepEqual(store.triggers.map((t) => t.id), FAULT_IDS.map(triggerId));
  assert.deepEqual(store.triggers, STORE_TRIGGERS);
  assert.deepEqual(store.builds, ['1.4', '1.5']);
  assert.deepEqual(store.scenario, PAY_SCENARIO);
});

test('snapshot is deterministic, carries every trigger once, and refuses strangers', () => {
  const first = snapshot('t_001', [triggerId('double_click_pay')]);
  assert.deepEqual(snapshot('t_001', [triggerId('double_click_pay')]), first);
  const triggers = first.conditions.filter((c) => c.kind === 'trigger');
  assert.deepEqual(triggers.map((c) => [c.id, c.value]), FAULT_IDS.map((f) => [triggerId(f), f === 'double_click_pay']));
  assert.equal(new Set(first.conditions.map((c) => c.id)).size, first.conditions.length, 'no duplicate condition ids');
  assert.equal(store.snapshot('t_999', []), null);
  assert.equal(store.snapshot('t_001', ['trigger:approve_double_click']), null, 'Ledgerly approval triggers are not checkout triggers');
  assert.equal(store.baseline('platinum'), null);
});

test('a healthy store passes on both builds even with every trigger on', () => {
  for (const plan of ['starter', 'growth', 'enterprise']) {
    const healthy = store.baseline(plan);
    if (healthy === null || healthy instanceof Promise) throw new Error(plan);
    const all = { ...healthy, conditions: healthy.conditions.map((c) => (c.kind === 'trigger' ? { ...c, value: true } : c)) };
    for (const build of ['1.4', '1.5']) assert.deepEqual(payInvoice(all, build), { ok: true }, `${plan} ${build}`);
  }
});

test('a trouble this runner does not know fails the run instead of being skipped', () => {
  const healthy = store.baseline('growth');
  if (healthy === null || healthy instanceof Promise) throw new Error('growth');
  const future = { ...healthy, conditions: [...healthy.conditions, { ...healthy.conditions.find((c) => c.kind === 'trigger')!, id: 'trigger:solar_flare' as never, value: true }] };
  for (const build of ['1.4', '1.5']) {
    const outcome = payInvoice(future, build);
    assert.equal(outcome.ok, false, build);
    if (!outcome.ok) assert.equal(outcome.failure.errorClass, 'UnknownTrigger');
  }
  const off = { ...future, conditions: future.conditions.map((c) => (c.id === 'trigger:solar_flare' ? { ...c, value: false } : c)) };
  assert.deepEqual(payInvoice(off, '1.4'), { ok: true }, 'an unknown trouble that is off changes nothing');
});

test('every planted checkout bug shrinks to one hidden setting plus its two triggers, proven and fixed on 1.5', async () => {
  const want: Record<BugId, (flag: string) => string[]> = {
    'PAY-1': (flag) => [flag, triggerId('double_click_pay'), triggerId('wifi_drop_at_payment')].sort(),
    'PAY-2': (flag) => [flag, triggerId('currency_switch'), triggerId('expired_coupon')].sort(),
    'PAY-3': (flag) => [flag, triggerId('slow_card_network'), triggerId('wifi_drop_at_payment')].sort(),
  };
  for (const bug of BUGS) {
    const { id, flag } = exposedTo(bug.id);
    const triggers = bug.faults.map(triggerId);
    const failing = snapshot(id, triggers);
    const outcome = payInvoice(failing, '1.4');
    assert.equal(outcome.ok, false, bug.id);
    assert.deepEqual(payInvoice(failing, '1.5'), { ok: true }, `${bug.id} is fixed on 1.5`);
    const baseline = store.baseline(failing.plan);
    if (baseline === null || baseline instanceof Promise) throw new Error('baseline');
    const differences = conditionDelta(failing, baseline).length;
    assert.ok(differences >= 15, `${bug.id}: ${differences} differences to rule out`);

    const result = await reproduceFromStore(store, { issueKey: `SUP-${bug.id}`, customer: id, triggers, build: '1.4', redaction: policy });
    assert.equal(result.status, 'capsule', bug.id);
    if (result.status !== 'capsule') continue;
    assert.deepEqual(result.capsule.conditions.map((c) => c.id).sort(), want[bug.id](flag), bug.id);
    const expectedExposure = customers.filter((c) => c.id !== id && (flag === OFFLINE_PAYMENTS ? c.flags.offline_queue : c.flags.multi_currency)).length;
    assert.deepEqual(result.capsule.exposure, { matched: expectedExposure, scanned: 199 }, bug.id);
  }
});

test('a customer without the hidden setting is not broken by the same triggers', () => {
  for (const bug of BUGS) {
    const spared = customers.find((c) => !c.flags[bug.flag]);
    assert.ok(spared);
    assert.deepEqual(payInvoice(snapshot(spared.id, bug.faults.map(triggerId)), '1.4'), { ok: true }, bug.id);
  }
});
