import assert from 'node:assert/strict';
import { test } from 'node:test';
import { exportState } from './adapter.ts';
import { buildCase, builderConditions, conditionName, normaliseOverrides, runBuilder, surpriseOverrides } from './builder.ts';
import { escalation } from './tenants.ts';

const strip = (tenantId: string, state: ReturnType<typeof exportState>) => ({ ...state, tenant: tenantId });

for (const bug of ['bug1', 'bug2'] as const) {
  test(`${bug}: the builder with Surprise me's changes is exactly the escalation's failing customer`, () => {
    for (const seed of [1, 7, 42]) {
      const esc = escalation(bug, seed);
      const built = buildCase({ bug, seed, overrides: surpriseOverrides(bug, seed) }, 't');
      assert.deepEqual(strip('x', exportState(built.failing)), strip('x', exportState(esc.failing)), `seed ${seed}`);
      assert.deepEqual(strip('x', exportState(built.baseline)), strip('x', exportState(esc.baseline)), `seed ${seed}`);
    }
  });
}

test('with no changes the builder customer is the healthy baseline and passes', () => {
  for (const bug of ['bug1', 'bug2'] as const) {
    assert.deepEqual(runBuilder({ bug, seed: 5, overrides: new Map() }, '1.4'), { ok: true });
    assert.ok(builderConditions({ bug, seed: 5, overrides: new Map() }).every((condition) => condition.value === condition.baseline));
  }
});

test('surprise changes fail on 1.4 and pass on 1.5', () => {
  for (const bug of ['bug1', 'bug2'] as const) {
    const overrides = surpriseOverrides(bug, 99);
    assert.equal(runBuilder({ bug, seed: 99, overrides }, '1.4').ok, false);
    assert.equal(runBuilder({ bug, seed: 99, overrides }, '1.5').ok, true);
  }
});

test('normaliseOverrides keeps only real, in-range changes from the baseline', () => {
  const kept = normaliseOverrides('bug1', 3, new Map([['flag:missing', 1], ['setting:locale', -1], ['setting:locale', 99], ['plan:seats', 1.5], ['setting:sso_enforced', 1]]));
  assert.deepEqual([...kept], [['setting:sso_enforced', 1]]);
});

test('condition names read as words', () => {
  assert.equal(conditionName('flag:legacy_approval_chain'), 'Legacy approval chain');
  assert.equal(conditionName('data:entities.count'), 'Entities count');
});
