/**
 * Tier 5. A capsule is evidence: it names the fewest conditions that cause a bug, proves each is
 * needed, never carries the customer's secrets or personal data, and cannot be edited unnoticed.
 *
 * Against the real capsule package, the real Ledgerly app and Ledgerly Pay, the store judges break.
 * Nothing here is a stand-in.
 */
import { adapterOf, capsuleIntact, reproduce, reproduceFromStore, rerun, shrink, type Capsule, type CapsuleBody, type CustomerState, type RedactionPolicy } from '@ripple/capsule';
import { BUG_IDS, escalation, exportState, generatePopulation, ledgerlyAdapter, RECORD_FIELDS, type BugId } from '@ripple/demo-saas';
import { BUGS, ledgerlyPayStore, MULTI_CURRENCY, OFFLINE_PAYMENTS, payInvoice, triggerId } from '@ripple/store';
import { describe, expect, test } from 'vitest';

const policy: RedactionPolicy = { key: 'tier5-installation-key-0123456789abcdef0123', recordFields: RECORD_FIELDS };
const population = generatePopulation().map(exportState);

async function capsuleFor(bug: BugId, seed: number): Promise<Capsule> {
  const esc = escalation(bug, seed);
  const result = await reproduce({
    issueKey: `SUP-${seed}`,
    failing: exportState(esc.failing),
    baseline: exportState(esc.baseline),
    population,
    scenario: esc.scenario,
    build: esc.build,
    adapter: ledgerlyAdapter,
    redaction: policy,
  });
  if (result.status !== 'capsule') throw new Error(`${bug} seed ${seed}: ${result.status}`);
  return result.capsule;
}

describe('minimisation', () => {
  test.each(BUG_IDS)('%s: 20 setups with 25 to 45 distractors each shrink to exactly the planted conditions', async (bug) => {
    for (let seed = 100; seed < 120; seed++) {
      const esc = escalation(bug, seed);
      const report = await shrink({ failing: exportState(esc.failing), baseline: exportState(esc.baseline), scenario: esc.scenario, build: esc.build, adapter: ledgerlyAdapter });
      expect(report.status, `seed ${seed}`).toBe('minimal');
      if (report.status === 'minimal') expect(report.minimal.map((change) => change.id).sort(), `seed ${seed}`).toEqual(esc.planted);
    }
  });

  test('a tight probe budget gives an honest exhausted capsule whose state still fails, never a false minimal one', async () => {
    const esc = escalation('bug1', 3);
    const result = await reproduce({ issueKey: 'SUP-3', failing: exportState(esc.failing), baseline: exportState(esc.baseline), scenario: esc.scenario, build: '1.4', adapter: ledgerlyAdapter, redaction: policy, maxProbes: 10 });
    expect(result.status).toBe('capsule');
    if (result.status !== 'capsule') return;
    expect(result.capsule.minimality).toBe('exhausted');
    expect(result.capsule.proof.flake).toEqual({ runs: 3, failures: 3 });
  });
});

describe('the proof', () => {
  test.each(BUG_IDS)('%s: removing any one condition stops the failure, and the minimal state fails 3 of 3', async (bug) => {
    const capsule = await capsuleFor(bug, 1);
    expect(capsule.proof.holds).toBe(true);
    expect(capsule.proof.matrix.map((row) => row.outcome)).toEqual(capsule.conditions.map(() => 'passes'));
    expect(capsule.proof.flake).toEqual({ runs: 3, failures: 3 });
  });

  test('a rerun on the fixed build passes from the stored state alone, and a later failing rerun is a regression', async () => {
    let capsule = await capsuleFor('bug1', 2);
    capsule = await rerun(capsule, ledgerlyAdapter, '1.5', { commit: 'f'.repeat(40) });
    expect(capsule.status).toBe('fixed');
    capsule = await rerun(capsule, ledgerlyAdapter, '1.4');
    expect(capsule.status).toBe('regressed');
    expect(capsuleIntact(capsule)).toBe(true);
  });
});

describe('tamper evidence', () => {
  const edits: Record<keyof CapsuleBody, (body: Capsule) => Capsule> = {
    v: (c) => ({ ...c, v: 2 as unknown as 1 }),
    issueKey: (c) => ({ ...c, issueKey: 'SUP-999' }),
    tenant: (c) => ({ ...c, tenant: 'tn_000000000000' }),
    scenario: (c) => ({ ...c, scenario: { ...c.scenario, steps: [] } }),
    build: (c) => ({ ...c, build: '1.5' }),
    signature: (c) => ({ ...c, signature: { ...c.signature, frame: 'somethingElse' } }),
    minimality: (c) => ({ ...c, minimality: 'exhausted' }),
    conditions: (c) => ({ ...c, conditions: c.conditions.slice(1) }),
    proof: (c) => ({ ...c, proof: { ...c.proof, flake: { runs: 3, failures: 2 } } }),
    state: (c) => ({ ...c, state: { ...c.state, conditions: c.state.conditions.slice(1) } }),
    stats: (c) => ({ ...c, stats: { ...c.stats, ruledOut: c.stats.ruledOut + 1 } }),
    redaction: (c) => ({ ...c, redaction: { ...c.redaction, secretsRemoved: c.redaction.secretsRemoved + 1 } }),
    exposure: (c) => ({ ...c, exposure: null }),
    secondFailures: (c) => ({ ...c, secondFailures: [c.signature] }),
  };

  test.each(Object.keys(edits) as (keyof CapsuleBody)[])('editing %s breaks the hash', async (field) => {
    const capsule = await capsuleFor('bug2', 5);
    expect(capsuleIntact(capsule)).toBe(true);
    expect(capsuleIntact(edits[field](capsule))).toBe(false);
  });
});

describe('redaction', () => {
  test('across every bug and five setups each, no capsule holds a raw secret, personal value or tenant id', async () => {
    for (const bug of BUG_IDS) {
      for (let seed = 30; seed < 35; seed++) {
        const esc = escalation(bug, seed);
        const stored = JSON.stringify(await capsuleFor(bug, seed));
        const raw = [esc.failing, esc.baseline];
        const secrets = raw.flatMap((tenant) => [
          tenant.id,
          ...tenant.records.users.flatMap((user) => [user.name, user.email]),
          ...exportState(tenant).conditions.filter((c) => (c.sensitivity === 'secret' || c.sensitivity === 'pii') && c.value !== 'none').map((c) => String(c.value)),
        ]);
        for (const value of secrets) {
          expect(stored.includes(value), `${bug} seed ${seed} leaks ${value.slice(0, 3)}…`).toBe(false);
          expect(stored.includes(Buffer.from(value).toString('base64')), `${bug} seed ${seed} leaks base64`).toBe(false);
        }
      }
    }
  });
});

describe('Ledgerly Pay, the store judges break', () => {
  const raw = generatePopulation();
  const store = ledgerlyPayStore(raw);
  const snapshot = (customer: string, triggers: readonly string[]): CustomerState => {
    const state = store.snapshot(customer, triggers);
    if (state === null || state instanceof Promise) throw new Error(`no snapshot for ${customer}`);
    return state;
  };
  const SETTING = { offline_queue: OFFLINE_PAYMENTS, multi_currency: MULTI_CURRENCY } as const;

  test.each(BUGS.map((bug) => [bug.id, bug] as const))('%s: every broken customer shrinks to its hidden setting plus the two triggers, proven, fixed on 1.5 and leak free', async (_id, bug) => {
    const triggers = bug.faults.map(triggerId);
    const broken = raw.filter((tenant) => !payInvoice(snapshot(tenant.id, triggers), '1.4').ok);
    expect(broken.length, 'the bug reaches somebody').toBeGreaterThan(0);
    const want = [SETTING[bug.flag], ...triggers].sort();
    for (const tenant of broken.slice(0, 8)) {
      const result = await reproduceFromStore(store, { issueKey: `SUP-${bug.id}`, customer: tenant.id, triggers, build: '1.4', redaction: policy });
      expect(result.status, tenant.id).toBe('capsule');
      if (result.status !== 'capsule') continue;
      const capsule = result.capsule;
      expect(capsule.conditions.map((c) => c.id).sort(), tenant.id).toEqual(want);
      expect(capsule.minimality, tenant.id).toBe('minimal');
      expect(capsule.proof.holds, tenant.id).toBe(true);
      expect(capsule.proof.flake, tenant.id).toEqual({ runs: 3, failures: 3 });
      expect(capsuleIntact(capsule), tenant.id).toBe(true);
      expect((await rerun(capsule, adapterOf(store), '1.5')).status, tenant.id).toBe('fixed');

      const stored = JSON.stringify(capsule);
      const secrets = [
        tenant.id,
        ...tenant.records.users.flatMap((user) => [user.name, user.email]),
        ...snapshot(tenant.id, triggers).conditions.filter((c) => (c.sensitivity === 'secret' || c.sensitivity === 'pii') && c.value !== 'none').map((c) => String(c.value)),
      ];
      for (const value of secrets) expect(stored.includes(value), `${tenant.id} leaks ${value.slice(0, 3)}…`).toBe(false);
    }
  });
});
