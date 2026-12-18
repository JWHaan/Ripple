import assert from 'node:assert/strict';
import { test } from 'node:test';
import { BUGS, FAULTS, predict } from './faults.ts';
import { generatePopulation } from '@ripple/demo-saas';
import type { Tenant } from './customers.ts';
import { storeCustomer } from './runner.ts';
import { EVENT_COUNT, inputsOf, replayInputs, runSession } from './session.ts';
import { parseBuild, patchedBuild } from './store.ts';
import { FAULT_IDS, type BugId, type FaultId, type InputEvent, type SessionRecording } from './types.ts';

const TENANTS: readonly Tenant[] = generatePopulation().map(storeCustomer);
const replayRecording = (rec: SessionRecording, inputs: readonly InputEvent[], build: 'buggy' | 'fixed' = rec.build.variant) => {
  const tenant = TENANTS.find((t) => t.id === rec.tenantId);
  assert.ok(tenant);
  return replayInputs(tenant, inputs, build);
};

const ALL_MIXES: FaultId[][] = Array.from({ length: 2 ** FAULT_IDS.length }, (_, mask) => FAULT_IDS.filter((_, i) => (mask >> i) & 1));

function tenantWith(offline: boolean, multi: boolean): Tenant {
  const t = TENANTS.find((x) => x.flags.offline_queue === offline && x.flags.multi_currency === multi);
  assert.ok(t, `a seeded tenant with offline_queue=${offline} multi_currency=${multi}`);
  return t;
}

test('every mix, every customer: the buggy build does exactly what predict says, and the fixed build never breaks', () => {
  for (const tenant of TENANTS) {
    for (const faults of ALL_MIXES) {
      const seed = 1000 + tenant.seats * 7 + faults.length;
      const buggy = runSession({ tenant, faults, seed, build: 'buggy' });
      assert.deepEqual(buggy.outcome.bugs, predict(tenant, faults), `${tenant.id} ${faults.join('+')}`);
      assert.equal(buggy.outcome.status, buggy.outcome.bugs.length > 0 ? 'bug' : 'ok');
      const fixed = runSession({ tenant, faults, seed, build: 'fixed' });
      assert.deepEqual(fixed.outcome.bugs, [], `fixed build broke for ${tenant.id} ${faults.join('+')}`);
    }
  }
});

test('every shipped fix takes exactly its own bug away, for every customer, mix and set of fixes', () => {
  const sets: BugId[][] = [['PAY-1'], ['PAY-2'], ['PAY-3'], ['PAY-1', 'PAY-2'], ['PAY-1', 'PAY-3'], ['PAY-2', 'PAY-3'], ['PAY-1', 'PAY-2', 'PAY-3']];
  for (const tenant of TENANTS) {
    for (const faults of ALL_MIXES) {
      for (const patched of sets) {
        const rec = runSession({ tenant, faults, seed: 31, build: 'buggy', patched });
        assert.deepEqual(rec.outcome.bugs, predict(tenant, faults, patched), `${tenant.id} ${faults.join('+')} patched ${patched.join('+')}`);
      }
    }
  }
});

test('patched builds are named and read back', () => {
  assert.equal(patchedBuild([]), '1.4');
  assert.equal(patchedBuild(['PAY-3', 'PAY-1']), '1.4+PAY-1+PAY-3');
  assert.deepEqual(parseBuild('1.4+PAY-1+PAY-3'), { variant: 'buggy', patched: ['PAY-1', 'PAY-3'] });
  assert.deepEqual(parseBuild('1.5'), { variant: 'fixed', patched: [] });
  assert.equal(parseBuild('1.4+PAY-9'), null);
  assert.equal(parseBuild('1.4+PAY-1+PAY-1'), null);
  assert.equal(parseBuild('2.0'), null);
});

test('no single fault breaks anything on its own, except a VPN switch for offline-queue customers', () => {
  for (const tenant of TENANTS) {
    for (const fault of FAULT_IDS) {
      const rec = runSession({ tenant, faults: [fault], seed: 77, build: 'buggy' });
      const expected = fault === 'vpn_ip_switch' && tenant.flags.offline_queue ? ['PAY-1'] : [];
      assert.deepEqual(rec.outcome.bugs, expected, `${tenant.id} ${fault}`);
    }
  }
});

test('a VPN switch mid-payment charges twice on 1.4, and the Charged twice fix stops it', () => {
  const tenant = tenantWith(true, false);
  const run = (build: 'buggy' | 'fixed', patched: BugId[] = []) => runSession({ tenant, faults: ['vpn_ip_switch'], seed: 9, build, patched }).outcome;
  assert.equal(run('buggy').observed.charges.length, 2);
  assert.deepEqual(run('fixed').bugs, []);
  assert.deepEqual(run('buggy', ['PAY-1']).bugs, []);
  assert.equal(run('buggy', ['PAY-1']).observed.screen, 'paid');
  assert.deepEqual(runSession({ tenant: tenantWith(false, false), faults: ['vpn_ip_switch'], seed: 9, build: 'buggy' }).outcome.observed.screen, 'paid');
});

test('each planted bug fires for its documented mix on an exposed customer', () => {
  const expected: Record<BugId, Tenant> = { 'PAY-1': tenantWith(true, true), 'PAY-2': tenantWith(false, true), 'PAY-3': tenantWith(true, false) };
  for (const bug of BUGS) {
    const rec = runSession({ tenant: expected[bug.id], faults: bug.faults, seed: 5, build: 'buggy' });
    assert.equal(rec.outcome.bugs[0], bug.id);
    assert.equal(rec.outcome.status, 'bug');
  }
});

test('the seed changes the noise but never the outcome', () => {
  const tenant = tenantWith(true, true);
  for (const bug of BUGS) {
    const outcomes = new Set<string>();
    const counts = new Set<number>();
    for (let seed = 0; seed < 60; seed++) {
      const rec = runSession({ tenant, faults: bug.faults, seed, build: 'buggy' });
      outcomes.add(JSON.stringify(rec.outcome));
      counts.add(rec.events.length);
    }
    assert.equal(outcomes.size, 1, bug.id);
    assert.ok(counts.size > 3, 'event counts vary with the seed');
  }
});

test('same request, same bytes', () => {
  const req = { tenant: TENANTS[17] as Tenant, faults: ['wifi_drop_at_payment', 'double_click_pay'] as FaultId[], seed: 3648, build: 'buggy' as const };
  assert.equal(JSON.stringify(runSession(req)), JSON.stringify(runSession(req)));
  assert.equal(JSON.stringify(runSession(req)), JSON.stringify(runSession({ ...req, faults: [...req.faults].reverse() })), 'fault order does not matter');
});

test('event counts stay in the advertised range and recordings match the schema', () => {
  for (let seed = 0; seed < 300; seed += 7) {
    for (const faults of [[], ...BUGS.map((b) => [...b.faults]), [...FAULT_IDS]] as FaultId[][]) {
      const tenant = TENANTS[seed % TENANTS.length] as Tenant;
      const rec = runSession({ tenant, faults, seed, build: 'buggy' });
      assert.ok(rec.events.length >= EVENT_COUNT.min - 2 && rec.events.length <= EVENT_COUNT.max + 2, `${rec.events.length} events for seed ${seed}`);
      rec.events.forEach((e, i) => assert.equal(e.seq, i));
      for (let i = 1; i < rec.events.length; i++) assert.ok((rec.events[i]?.atMs ?? 0) >= (rec.events[i - 1]?.atMs ?? 0), 'time order');
      assert.equal(new Set(rec.events.map((e) => e.id)).size, rec.events.length, 'unique ids');
    }
  }
});

test('replaying the inputs of a recording reproduces it exactly', () => {
  for (const bug of BUGS) {
    const rec = runSession({ tenant: tenantWith(true, true), faults: bug.faults, seed: 99, build: 'buggy' });
    const again = replayRecording(rec, inputsOf(rec));
    assert.deepEqual(again.events, rec.events);
    assert.deepEqual(again.outcome, rec.outcome);
    assert.deepEqual(replayRecording(rec, inputsOf(rec), 'fixed').outcome.bugs, [], 'same inputs pass on the fixed build');
  }
});

test('fault events are marked with the fault that caused them', () => {
  const rec = runSession({ tenant: tenantWith(true, true), faults: [...FAULT_IDS], seed: 3, build: 'buggy' });
  const caused = new Set(rec.events.map((e) => e.causedBy).filter((c) => c !== undefined));
  assert.deepEqual([...caused].sort(), [...FAULT_IDS].sort());
  assert.ok(rec.events.every((e) => e.derived === (e.kind === 'net' || e.kind === 'state')));
});

/** What a shrinker would find: inputs whose removal alone makes the bug go away. */
function essentials(inputs: readonly InputEvent[], bug: BugId, run: (xs: readonly InputEvent[]) => readonly BugId[]): InputEvent[] {
  return inputs.filter((e) => !run(inputs.filter((x) => x !== e)).includes(bug));
}

test('each bug comes down to one account setting and three actions, and each one is needed', () => {
  const tenant = tenantWith(true, true);
  const shape = (e: InputEvent): string => [e.kind, e.name, e.target ?? '', e.data['flag'] ?? '', e.causedBy ?? ''].join(':');
  const want: Record<BugId, string[]> = {
    'PAY-1': ['config:flag::offline_queue:', 'fault:network_drop:::wifi_drop_at_payment', 'ui:click:button#pay::', 'ui:click:button#pay::double_click_pay'],
    'PAY-2': ['config:flag::multi_currency:', 'ui:type:input#coupon::expired_coupon', 'ui:select:select#currency::currency_switch', 'ui:click:button#pay::'],
    'PAY-3': ['config:flag::offline_queue:', 'fault:card_latency:::slow_card_network', 'fault:network_drop:::wifi_drop_at_payment', 'ui:click:button#pay::'],
  };
  for (const bug of BUGS) {
    const rec = runSession({ tenant, faults: bug.faults, seed: 4127, build: 'buggy' });
    const run = (xs: readonly InputEvent[]): readonly BugId[] => replayRecording(rec, xs).outcome.bugs;
    const inputs = inputsOf(rec);
    const core = essentials(inputs, bug.id, run);
    assert.deepEqual(core.map(shape), want[bug.id], bug.id);
    assert.ok(run(core).includes(bug.id), `${bug.id} reproduces from its ${core.length} essential events alone`);
    for (const e of core) assert.ok(!run(core.filter((x) => x !== e)).includes(bug.id), `${bug.id} needs ${shape(e)}`);
    assert.ok(inputs.length >= core.length * 5, `${inputs.length} inputs shrink to ${core.length}`);
  }
});

test('the fault menu lists every fault once', () => {
  assert.deepEqual(FAULTS.map((f) => f.id), [...FAULT_IDS]);
});

test('a VPN switch during a wifi drop comes back online once, not twice at the same moment', () => {
  const tenant = tenantWith(true, false);
  for (let seed = 1; seed <= 40; seed++) {
    const rec = runSession({ tenant, faults: ['wifi_drop_at_payment', 'vpn_ip_switch'], seed, build: 'buggy' });
    const back = rec.events.filter((e) => e.name === 'network back').map((e) => e.atMs);
    assert.equal(new Set(back).size, back.length, `seed ${seed}: network back at ${back.join(', ')}`);
  }
});
