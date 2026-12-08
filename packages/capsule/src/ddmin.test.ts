import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ddmin, type DdminProbe } from './ddmin.ts';
import { randomInt, sample, seededRandom } from './testing.ts';

const includesAll = (subset: readonly number[], planted: readonly number[]): boolean => planted.every((item) => subset.includes(item));

test('ddmin property: a planted minimal subset is recovered exactly, and the result is 1-minimal', async () => {
  const random = seededRandom(20261208);
  for (let round = 0; round < 300; round++) {
    const size = randomInt(random, 1, 64);
    const items = Array.from({ length: size }, (_, index) => index);
    const planted = sample(random, items, randomInt(random, 1, Math.min(4, size))).sort((a, b) => a - b);
    const fails = (subset: readonly number[]): boolean => includesAll(subset, planted);

    const result = await ddmin(items, fails);

    assert.deepEqual([...result.minimal], planted, `round ${round}: ${size} items, planted ${planted.join(',')}`);
    assert.equal(result.exhausted, false);
    for (const item of result.minimal) {
      assert.equal(fails(result.minimal.filter((other) => other !== item)), false, `round ${round}: ${item} is not needed`);
    }
  }
});

test('ddmin property: with a non-monotone predicate the result still fails and is 1-minimal', async () => {
  // Fails when the planted items are present, unless a "masker" is present without its "antidote".
  // Dropping the antidote can turn a failing set into a passing one, so the space is not monotone.
  const random = seededRandom(7);
  for (let round = 0; round < 200; round++) {
    const size = randomInt(random, 4, 40);
    const items = Array.from({ length: size }, (_, index) => index);
    const [masker = 0, antidote = 1, ...rest] = sample(random, items, Math.min(size, 5));
    const planted = rest.slice(0, randomInt(random, 1, rest.length));
    const fails = (subset: readonly number[]): boolean =>
      includesAll(subset, planted) && (!subset.includes(masker) || subset.includes(antidote));

    const result = await ddmin(items, fails);

    assert.equal(fails(result.minimal), true);
    for (const item of result.minimal) assert.equal(fails(result.minimal.filter((other) => other !== item)), false);
  }
});

test('ddmin never probes the same subset twice and reports each probe', async () => {
  const items = Array.from({ length: 40 }, (_, index) => index);
  const seen = new Set<string>();
  const reported: DdminProbe[] = [];
  const result = await ddmin(
    items,
    (subset) => {
      const key = subset.join(',');
      assert.equal(seen.has(key), false, `probed twice: ${key}`);
      seen.add(key);
      return subset.includes(3) && subset.includes(31);
    },
    { onProbe: (probe) => reported.push(probe) },
  );
  assert.deepEqual([...result.minimal], [3, 31]);
  assert.equal(result.probes, seen.size);
  assert.equal(reported.filter((probe) => !probe.cached).length, seen.size);
  assert.ok(result.probes < 60, `took ${result.probes} probes`);
});

test('ddmin returns the best failing subset found when the budget runs out', async () => {
  const items = Array.from({ length: 64 }, (_, index) => index);
  const planted = [5, 17, 40, 63];
  const fails = (subset: readonly number[]): boolean => includesAll(subset, planted);
  // One planted item per quarter: the first reduction is a complement at granularity 8, after 18 probes.
  const result = await ddmin(items, fails, { maxProbes: 25 });
  assert.equal(result.exhausted, true);
  assert.equal(result.probes, 25);
  assert.equal(fails(result.minimal), true, 'what it returns still fails');
  assert.ok(result.minimal.length < items.length);
});

test('ddmin handles the trivial inputs', async () => {
  assert.deepEqual(await ddmin([], () => true), { minimal: [], probes: 0, exhausted: false });
  assert.deepEqual(await ddmin(['only'], () => true), { minimal: ['only'], probes: 0, exhausted: false });
  const two = await ddmin(['a', 'b'], (subset) => subset.includes('b'));
  assert.deepEqual([...two.minimal], ['b']);
});

test('ddmin accepts an async predicate', async () => {
  const items = Array.from({ length: 20 }, (_, index) => index);
  const result = await ddmin(items, async (subset) => {
    await Promise.resolve();
    return subset.includes(11);
  });
  assert.deepEqual([...result.minimal], [11]);
});
