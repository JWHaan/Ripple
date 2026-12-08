import assert from 'node:assert/strict';
import { test } from 'node:test';
import { capsuleIntact, reproduce, rerun, statusOf, type Capsule, type PhaseEvent, type Rerun } from './capsule.ts';
import { exposure } from './exposure.ts';
import type { RedactionPolicy } from './redact.ts';
import type { Condition, CustomerState, Outcome, StateAdapter } from './state.ts';
import { cid, flag } from './testing.ts';

const policy: RedactionPolicy = { key: 'k'.repeat(64), recordFields: {} };
const scenario = { id: 's', title: 'toy', steps: [{ op: 'go', args: {} }] };

function state(tenant: string, conditions: readonly Condition[]): CustomerState {
  return { tenant, plan: 'growth', conditions, records: {} };
}
const on = (s: CustomerState, id: string): boolean => s.conditions.find((condition) => condition.id === id)?.value === true;

/** Build "1" fails when a and b are on (b requires c); build "2" is fixed. */
const adapter: StateAdapter = {
  builds: ['1', '2'],
  run(s, _scenario, build): Outcome {
    if (build === '1' && on(s, 'flag:a') && on(s, 'flag:b')) return { ok: false, failure: { errorClass: 'TypeError', message: 'x', frames: ['bug'] } };
    return { ok: true };
  },
};

const names = ['a', 'b', 'c', 'd', 'e', 'f'];
const failing = state('cust-1', names.map((name) => flag(name, true, name === 'b' ? ['flag:c'] : undefined)));
const baseline = state('cust-2', names.map((name) => flag(name, false)));

async function capsule(events?: PhaseEvent[]): Promise<Capsule> {
  const result = await reproduce({
    issueKey: 'SUP-1',
    failing,
    baseline,
    population: [failing, state('cust-3', names.map((name) => flag(name, true, name === 'b' ? ['flag:c'] : undefined))), baseline],
    scenario,
    build: '1',
    adapter,
    redaction: policy,
    now: () => new Date('2026-12-10T00:00:00Z'),
    ...(events === undefined ? {} : { onPhase: (event: PhaseEvent) => events.push(event) }),
  });
  assert.equal(result.status, 'capsule');
  if (result.status !== 'capsule') throw new Error('no capsule');
  return result.capsule;
}

test('reproduce builds a capsule: minimal conditions with their requirement, a proof that holds, exposure', async () => {
  const events: PhaseEvent[] = [];
  const c = await capsule(events);
  assert.deepEqual(c.conditions.map((condition) => condition.id), ['flag:a', 'flag:b', 'flag:c']);
  assert.deepEqual(c.conditions.find((condition) => condition.id === 'flag:b')?.requires, ['flag:c']);
  assert.deepEqual(c.conditions.find((condition) => condition.id === 'flag:a')?.baseline, { value: false, label: 'a false' });
  assert.equal(c.proof.holds, true);
  assert.deepEqual(c.proof.flake, { runs: 3, failures: 3 });
  // Removing c also removes b, which requires it.
  assert.deepEqual(c.proof.matrix.map((row) => [row.id, row.removed, row.outcome]), [
    ['flag:a', ['flag:a'], 'passes'],
    ['flag:b', ['flag:b'], 'passes'],
    ['flag:c', ['flag:b', 'flag:c'], 'passes'],
  ]);
  assert.deepEqual(c.exposure, { matched: 1, scanned: 2 }, 'cust-3 matches; the failing tenant does not count itself');
  assert.deepEqual(c.stats, { differences: 6, ruledOut: 3, probes: c.stats.probes });
  assert.match(c.tenant, /^tn_/);
  assert.equal(c.status, 'failing');
  assert.equal(capsuleIntact(c), true);
  assert.deepEqual([...new Set(events.map((event) => event.phase))], ['capture', 'strip', 'confirm', 'shrink', 'prove', 'exposure', 'done']);
});

test('a capsule whose evidence is edited no longer verifies', async () => {
  const c = await capsule();
  assert.equal(capsuleIntact({ ...c, conditions: c.conditions.slice(1) }), false);
  assert.equal(capsuleIntact({ ...c, proof: { ...c.proof, holds: false } }), false);
  assert.equal(capsuleIntact({ ...c, id: 'cap_0000000000000000' }), false);
  assert.equal(capsuleIntact({ ...c, status: 'fixed', reruns: [] }), true, 'history is outside the hash');
});

test('reruns move a capsule from failing to fixed to regressed', async () => {
  let c = await capsule();
  c = await rerun(c, adapter, '1');
  assert.equal(c.status, 'failing');
  c = await rerun(c, adapter, '2', { commit: 'a'.repeat(40) });
  assert.equal(c.status, 'fixed');
  assert.equal(c.reruns.at(-1)?.commit, 'a'.repeat(40));
  c = await rerun(c, adapter, '1');
  assert.equal(c.status, 'regressed');
  assert.deepEqual(c.reruns.map((r) => r.outcome), ['fails_same', 'passes', 'fails_same']);
  assert.equal(capsuleIntact(c), true);
  const at = '2026-12-10T00:00:00.000Z';
  const r = (outcome: Rerun['outcome']): Rerun => ({ build: '1', commit: null, outcome, at });
  assert.equal(statusOf([]), 'failing');
  assert.equal(statusOf([r('fails_other')]), 'failing');
  assert.equal(statusOf([r('passes'), r('fails_other')]), 'regressed');
  assert.equal(statusOf([r('passes'), r('fails_same'), r('passes')]), 'fixed');
});

test('the honest failure states: not reproducible, baseline fails, redaction sensitive, plan mismatch', async () => {
  const base = { issueKey: 'SUP-2', scenario, build: '1', adapter, redaction: policy };
  assert.equal((await reproduce({ ...base, failing: baseline, baseline })).status, 'not_reproducible');
  assert.equal((await reproduce({ ...base, failing, baseline: failing })).status, 'baseline_fails');
  assert.equal((await reproduce({ ...base, failing, baseline: { ...baseline, plan: 'starter' } })).status, 'plan_mismatch');

  // A bug that depends on the real value of personal data cannot be shown with fake data.
  const email = (value: string): Condition => ({ id: cid('setting:contact'), kind: 'setting', value, label: 'Contact set', sensitivity: 'pii' });
  const byDomain: StateAdapter = {
    builds: ['1'],
    run: (s): Outcome => (String(s.conditions.find((c) => c.id === 'setting:contact')?.value).endsWith('@acme.com') ? { ok: false, failure: { errorClass: 'E', message: 'm', frames: [] } } : { ok: true }),
  };
  const sensitive = await reproduce({ ...base, adapter: byDomain, failing: state('x', [email('ap@acme.com')]), baseline: state('y', [email('ap@other.org')]) });
  assert.equal(sensitive.status, 'redaction_sensitive');
});

test('exposure counts exact matches, absences included, and never the failing tenant', () => {
  const minimal = [
    { id: cid('flag:a'), from: flag('a', false), to: flag('a', true) },
    { id: cid('flag:gone'), from: flag('gone', true), to: null },
  ];
  const population = [
    state('t1', [flag('a', true)]),
    state('t2', [flag('a', true), flag('gone', true)]),
    state('t3', [flag('a', false)]),
    state('self', [flag('a', true)]),
  ];
  assert.deepEqual(exposure(minimal, population, 'self'), { matched: 1, scanned: 3 });
});
