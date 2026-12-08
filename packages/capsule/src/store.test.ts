import assert from 'node:assert/strict';
import { test } from 'node:test';
import { reproduceFromStore, setupConditions, adapterOf, type SetupCondition, type StoreRunner } from './store.ts';
import type { PhaseEvent } from './capsule.ts';
import { conditionDelta } from './diff.ts';
import type { Condition, CustomerState, Outcome } from './state.ts';
import { cid, flag } from './testing.ts';

const policy = { key: 'store-test-installation-key-0123456789abcdef', recordFields: {} };

function trigger(name: string, value: boolean): Condition {
  return { id: cid(`trigger:${name}`), kind: 'trigger', value, label: value ? `${name} happened` : `no ${name}`, sensitivity: 'public' };
}

/** A fake store with one hardcoded bug: yen pricing plus a double click on Pay. */
function fakeStore(): StoreRunner & { readonly asked: SetupCondition[][] } {
  const asked: SetupCondition[][] = [];
  const setup = (yen: boolean, noise: number): Condition[] => [
    flag('yen_pricing', yen),
    flag('gift_wrap', noise % 2 === 0),
    flag('dark_mode', noise % 3 === 0),
    { id: cid('setting:owner_email'), kind: 'setting', value: `owner${noise}@shop.test`, label: 'Owner email set', sensitivity: 'pii' },
  ];
  const customers = new Map<string, Condition[]>([
    ['c_1', setup(true, 1)],
    ['c_2', setup(true, 2)],
    ['c_3', setup(false, 3)],
    ['c_4', setup(true, 4)],
  ]);
  const state = (tenant: string, conditions: readonly Condition[], picked: readonly string[]): CustomerState => ({
    tenant,
    plan: 'basic',
    conditions: [...conditions, trigger('double_click_pay', picked.includes('trigger:double_click_pay')), trigger('slow_network', picked.includes('trigger:slow_network'))],
    records: {},
  });
  const value = (s: CustomerState, id: string): unknown => s.conditions.find((condition) => condition.id === id)?.value;
  return {
    asked,
    builds: ['1.4', '1.5'],
    scenario: { id: 'checkout', title: 'Place an order', steps: [{ op: 'pay', args: {} }] },
    triggers: [
      { id: cid('trigger:double_click_pay'), label: 'Pay clicked twice' },
      { id: cid('trigger:slow_network'), label: 'Slow card network' },
    ],
    customers: () => [...customers.keys()].map((id) => ({ id, label: id, plan: 'basic' })),
    snapshot: (customer, triggers) => {
      const conditions = customers.get(customer);
      return conditions === undefined ? null : state(customer, conditions, triggers);
    },
    baseline: (plan) => (plan === 'basic' ? state('healthy', setup(false, 5), []) : null),
    run: (s, build): Outcome =>
      build === '1.4' && value(s, 'flag:yen_pricing') === true && value(s, 'trigger:double_click_pay') === true
        ? { ok: false, failure: { errorClass: 'TypeError', message: 'charged twice', frames: ['pay'] } }
        : { ok: true },
    countExposed: (conditions, except) => {
      asked.push([...conditions]);
      return [...customers].filter(([id, list]) => id !== except && conditions.every((condition) => list.some((c) => c.id === condition.id && c.value === condition.value))).length;
    },
  };
}

test('adapterOf runs the store on the state and build it is given', async () => {
  const store = fakeStore();
  const failing = store.snapshot('c_1', ['trigger:double_click_pay']);
  assert.ok(failing !== null && !(failing instanceof Promise));
  const adapter = adapterOf(store);
  assert.deepEqual(adapter.builds, ['1.4', '1.5']);
  assert.equal((await adapter.run(failing, store.scenario, '1.4')).ok, false);
  assert.equal((await adapter.run(failing, store.scenario, '1.5')).ok, true);
});

test('setupConditions leaves out triggers, personal and secret values, and conditions only the baseline has', () => {
  const failing: CustomerState = { tenant: 'a', plan: 'p', records: {}, conditions: [flag('yen_pricing', true), trigger('double_click_pay', true), { id: cid('setting:owner_email'), kind: 'setting', value: 'x@y.test', label: 'Owner email set', sensitivity: 'pii' }] };
  const baseline: CustomerState = { tenant: 'b', plan: 'p', records: {}, conditions: [flag('yen_pricing', false), trigger('double_click_pay', false), flag('legacy', true)] };
  assert.deepEqual(setupConditions(conditionDelta(failing, baseline)), [{ id: 'flag:yen_pricing', value: true }]);
});

test('a store bug needing setup plus a trigger shrinks to both, and exposure counts the setup only', async () => {
  const store = fakeStore();
  const result = await reproduceFromStore(store, { issueKey: 'SUP-1', customer: 'c_1', triggers: ['trigger:double_click_pay', 'trigger:slow_network'], build: '1.4', redaction: policy });
  assert.equal(result.status, 'capsule');
  if (result.status !== 'capsule') return;
  const capsule = result.capsule;
  assert.deepEqual(capsule.conditions.map((condition) => [condition.id, condition.kind]), [
    ['flag:yen_pricing', 'flag'],
    ['trigger:double_click_pay', 'trigger'],
  ]);
  assert.deepEqual(capsule.scenario, store.scenario);
  // c_2 and c_4 also price in yen. Nobody else "shares" a double click: they can only do one.
  assert.deepEqual(capsule.exposure, { matched: 2, scanned: 3 });
  assert.deepEqual(store.asked, [[{ id: 'flag:yen_pricing', value: true }]]);
  assert.ok(!JSON.stringify(capsule).includes('owner1@shop.test'));
});

test('reproduceFromStore refuses an unknown customer and passes a run without the trigger', async () => {
  const store = fakeStore();
  assert.deepEqual(await reproduceFromStore(store, { issueKey: 'SUP-2', customer: 'c_9', triggers: [], build: '1.4', redaction: policy }), { status: 'unknown_customer', probes: 0 });
  const quiet = await reproduceFromStore(store, { issueKey: 'SUP-3', customer: 'c_1', triggers: [], build: '1.4', redaction: policy });
  assert.equal(quiet.status, 'not_reproducible');
});

test('phase events carry the live shrink: differences, then a smaller failing set, ending at the minimal one', async () => {
  const store = fakeStore();
  const events: PhaseEvent[] = [];
  const result = await reproduceFromStore(store, { issueKey: 'SUP-4', customer: 'c_1', triggers: ['trigger:double_click_pay', 'trigger:slow_network'], build: '1.4', redaction: policy, onPhase: (event) => events.push(event) });
  assert.equal(result.status, 'capsule');
  if (result.status !== 'capsule') return;
  assert.ok(events.filter((event) => event.phase === 'capture' || event.phase === 'confirm').every((event) => event.differences === undefined));
  const shrinking = events.filter((event) => event.phase === 'shrink');
  assert.ok(shrinking.length > 1);
  assert.ok(shrinking.every((event) => event.differences === result.capsule.stats.differences));
  const remaining = shrinking.map((event) => event.remaining ?? Infinity);
  assert.equal(remaining[0], result.capsule.stats.differences);
  assert.ok(remaining.every((size, index) => index === 0 || size <= (remaining[index - 1] ?? Infinity)));
  assert.equal(events.find((event) => event.phase === 'prove')?.remaining, result.capsule.conditions.length);
});
