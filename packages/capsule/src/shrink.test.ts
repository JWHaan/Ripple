import assert from 'node:assert/strict';
import { test } from 'node:test';
import { applyChanges, conditionDelta, isClosed, requiresClosure } from './diff.ts';
import { shrink } from './shrink.ts';
import type { Condition, CustomerState, Outcome, Scenario, StateAdapter } from './state.ts';
import { flag, randomInt, sample, seededRandom } from './testing.ts';

const scenario: Scenario = { id: 's1', title: 'toy', steps: [{ op: 'go', args: {} }] };

function state(conditions: readonly Condition[]): CustomerState {
  return { tenant: 't1', plan: 'growth', conditions, records: { things: [{ id: 'x1' }] } };
}

const on = (s: CustomerState, id: string): boolean => s.conditions.find((condition) => condition.id === id)?.value === true;

/** Fails with one TypeError when every planted flag is on; with another error when `noise` is on alone. */
function toyAdapter(planted: readonly string[], noise?: string): StateAdapter {
  return {
    builds: ['1'],
    run(s): Outcome {
      if (planted.every((id) => on(s, id))) return { ok: false, failure: { errorClass: 'TypeError', message: `boom at item_${s.conditions.length}`, frames: ['toyBug'] } };
      if (noise !== undefined && on(s, noise)) return { ok: false, failure: { errorClass: 'RangeError', message: 'other', frames: ['toyNoise'] } };
      return { ok: true };
    },
  };
}

test('conditionDelta lists value changes, additions and removals, sorted, and skips equal values', () => {
  const baseline = state([flag('a', false), flag('b', { x: 1, y: [1, 2] }), flag('gone', true)]);
  const failing = state([flag('a', true), flag('b', { y: [1, 2], x: 1 }), flag('new', 3)]);
  const delta = conditionDelta(failing, baseline);
  assert.deepEqual(delta.map((change) => [change.id, change.from?.value ?? null, change.to?.value ?? null]), [
    ['flag:a', false, true],
    ['flag:gone', true, null],
    ['flag:new', null, 3],
  ]);
  const applied = applyChanges(failing, baseline, delta.filter((change) => change.id !== 'flag:a'));
  assert.deepEqual(applied.conditions.map((condition) => [condition.id, condition.value]), [['flag:a', false], ['flag:b', { x: 1, y: [1, 2] }], ['flag:new', 3]]);
  assert.equal(applied.records, failing.records, 'records always come from the failing customer');
});

test('requiresClosure follows requirements transitively, but only within the delta', () => {
  const baseline = state([flag('a', false), flag('b', false), flag('c', false), flag('same', true)]);
  const failing = state([flag('a', true, ['flag:b', 'flag:same']), flag('b', true, ['flag:c']), flag('c', true), flag('same', true)]);
  const delta = conditionDelta(failing, baseline);
  const a = delta.filter((change) => change.id === 'flag:a');
  assert.deepEqual(requiresClosure(a, delta).map((change) => change.id), ['flag:a', 'flag:b', 'flag:c']);
  assert.equal(isClosed(a, delta), false);
  assert.equal(isClosed(requiresClosure(a, delta), delta), true);
});

test('shrink property: planted conditions are recovered exactly with their requirements, across random setups', async () => {
  const random = seededRandom(42);
  for (let round = 0; round < 60; round++) {
    const size = randomInt(random, 5, 45);
    const names = Array.from({ length: size }, (_, index) => `c${index}`);
    // Requirements point only to earlier conditions, so there are no cycles.
    const requires = new Map<string, string[]>();
    for (let index = 1; index < size; index++) {
      if (random() < 0.15) requires.set(`c${index}`, [`c${randomInt(random, 0, index - 1)}`]);
    }
    const planted = sample(random, names, randomInt(random, 1, 3)).map((name) => `flag:${name}`);
    const baseline = state(names.map((name) => flag(name, false)));
    const failing = state(names.map((name) => flag(name, true, requires.get(name)?.map((other) => `flag:${other}`))));

    const report = await shrink({ failing, baseline, scenario, build: '1', adapter: toyAdapter(planted) });

    const expected = new Set<string>();
    const pending = [...planted];
    while (pending.length > 0) {
      const id = pending.pop() as string;
      if (expected.has(id)) continue;
      expected.add(id);
      for (const other of requires.get(id.slice('flag:'.length)) ?? []) pending.push(`flag:${other}`);
    }
    assert.equal(report.status, 'minimal', `round ${round}`);
    if (report.status !== 'minimal') continue;
    assert.deepEqual(report.minimal.map((change) => change.id).sort(), [...expected].sort(), `round ${round}: planted ${planted.join(',')}`);
    assert.equal(report.delta.length, size);
  }
});

test('shrink keeps the original signature: a probe that fails differently is a pass and a second failure', async () => {
  const names = Array.from({ length: 12 }, (_, index) => `c${index}`);
  const baseline = state(names.map((name) => flag(name, false)));
  const failing = state(names.map((name) => flag(name, true)));
  const report = await shrink({ failing, baseline, scenario, build: '1', adapter: toyAdapter(['flag:c2', 'flag:c9'], 'flag:c5') });
  assert.equal(report.status, 'minimal');
  if (report.status !== 'minimal') return;
  assert.deepEqual(report.minimal.map((change) => change.id), ['flag:c2', 'flag:c9']);
  assert.equal(report.signature.frame, 'toyBug');
  assert.deepEqual(report.secondFailures.map((signature) => signature.frame), ['toyNoise']);
});

test('shrink reports the honest failure states', async () => {
  const baseline = state([flag('a', false), flag('b', false)]);
  const failing = state([flag('a', true), flag('b', true)]);
  const adapter = toyAdapter(['flag:a', 'flag:b']);

  assert.equal((await shrink({ failing: baseline, baseline, scenario, build: '1', adapter })).status, 'not_reproducible');
  assert.equal((await shrink({ failing, baseline: { ...baseline, plan: 'starter' }, scenario, build: '1', adapter })).status, 'plan_mismatch');

  const brokenBaseline = state([flag('a', true), flag('b', true), flag('c', false)]);
  const failingToo = state([flag('a', true), flag('b', true), flag('c', true)]);
  assert.equal((await shrink({ failing: failingToo, baseline: brokenBaseline, scenario, build: '1', adapter })).status, 'baseline_fails');

  const names = Array.from({ length: 30 }, (_, index) => `c${index}`);
  const wide = await shrink({
    failing: state(names.map((name) => flag(name, true))),
    baseline: state(names.map((name) => flag(name, false))),
    scenario,
    build: '1',
    adapter: toyAdapter(['flag:c1', 'flag:c13', 'flag:c22', 'flag:c29']),
    maxProbes: 8,
  });
  assert.equal(wide.status, 'exhausted');
  assert.ok(wide.probes <= 8);
});
