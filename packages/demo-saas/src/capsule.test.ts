import assert from 'node:assert/strict';
import { test } from 'node:test';
import { capsuleIntact, reproduce, rerun, shrink, type Capsule, type CustomerState, type JsonValue, type PhaseEvent, type RedactionPolicy } from '@ripple/capsule';
import { exportState, ledgerlyAdapter, runScenario, type RawTenant } from './adapter.ts';
import { AUDITOR_ROLE, BULK_EXPORT_V2, CATALOG, ENTITY_COUNT } from './catalog.ts';
import { RECORD_FIELDS } from './records.ts';
import { BUG1_EXPOSURE, BUG2_EXPOSURE, BUG2_SCENARIO, bug2Escalation, escalation, generatePopulation, type BugId } from './tenants.ts';

const policy: RedactionPolicy = { key: 'demo-lab-installation-key-0123456789abcdef', recordFields: RECORD_FIELDS };
const population = generatePopulation().map(exportState);

function withConditions(state: CustomerState, values: Readonly<Record<string, JsonValue>>): CustomerState {
  return { ...state, conditions: state.conditions.map((condition) => (condition.id in values ? { ...condition, value: values[condition.id] ?? null } : condition)) };
}

async function capsuleFor(bug: BugId, seed: number, events?: PhaseEvent[]): Promise<Capsule> {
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
    ...(events === undefined ? {} : { onPhase: (event: PhaseEvent) => events.push(event) }),
  });
  assert.equal(result.status, 'capsule', `${bug} seed ${seed}`);
  if (result.status !== 'capsule') throw new Error('no capsule');
  return result.capsule;
}

test('bug 2: an auditor export leaks another entity on 1.4 and not on 1.5', () => {
  const failing = exportState(bug2Escalation(1).failing);
  const on14 = runScenario(failing, BUG2_SCENARIO, '1.4');
  assert.equal(on14.ok, false);
  if (on14.ok) return;
  assert.equal(on14.failure.errorClass, 'ExpectationFailed');
  assert.equal(on14.failure.frames[0], 'expectExportWithinEntity');
  assert.deepEqual(runScenario(failing, BUG2_SCENARIO, '1.5'), { ok: true });
});

test('bug 2 is a real interaction: without either planted condition the export is fine', () => {
  const failing = exportState(bug2Escalation(2).failing);
  for (const [id, healthy] of [[BULK_EXPORT_V2, false], [ENTITY_COUNT, 1]] as const) {
    assert.deepEqual(runScenario(withConditions(failing, { [id]: healthy }), BUG2_SCENARIO, '1.4'), { ok: true }, `passes with ${id} healthy`);
  }
  // Without the auditor role the actor is a clerk, who may not export at all: a different failure.
  const noAuditor = runScenario(withConditions(failing, { [AUDITOR_ROLE]: false }), BUG2_SCENARIO, '1.4');
  assert.equal(noAuditor.ok === false && noAuditor.failure.errorClass, 'NotPermitted');
});

test('bug 2 near miss: a multi-entity controller exporting everything with bulk export v2 is correct', () => {
  const failing = exportState(bug2Escalation(3).failing);
  const controller = withConditions(failing, { 'role:controller': true });
  const scenario = { ...BUG2_SCENARIO, steps: BUG2_SCENARIO.steps.map((step) => ({ ...step, args: { actor: 'u_9' } })) };
  assert.deepEqual(runScenario(controller, scenario, '1.4'), { ok: true });
});

test('planted bug 2 recovery: across 20 distractor setups, shrink returns exactly the planted conditions', async () => {
  for (let seed = 1; seed <= 20; seed++) {
    const esc = bug2Escalation(seed);
    const report = await shrink({ failing: exportState(esc.failing), baseline: exportState(esc.baseline), scenario: esc.scenario, build: esc.build, adapter: ledgerlyAdapter });
    assert.equal(report.status, 'minimal', `seed ${seed}`);
    if (report.status !== 'minimal') continue;
    assert.deepEqual(report.minimal.map((change) => change.id).sort(), esc.planted, `seed ${seed}`);
    assert.equal(report.signature.frame, 'expectExportWithinEntity');
    // Probes that drop the auditor role fail as NotPermitted: a second failure, never mistaken for the bug.
    assert.ok(report.secondFailures.every((signature) => signature.errorClass === 'NotPermitted'));
  }
});

test('end to end: each bug becomes a capsule with a proof that holds, exposure, and a rerun history', async () => {
  for (const [bug, exposed] of [['bug1', BUG1_EXPOSURE], ['bug2', BUG2_EXPOSURE]] as const) {
    const events: PhaseEvent[] = [];
    let capsule = await capsuleFor(bug, 4, events);
    assert.deepEqual(capsule.conditions.map((condition) => condition.id).sort(), escalation(bug, 4).planted, bug);
    assert.equal(capsule.proof.holds, true, bug);
    assert.ok(capsule.proof.matrix.every((row) => row.outcome !== 'fails_same'));
    assert.deepEqual(capsule.proof.flake, { runs: 3, failures: 3 });
    assert.deepEqual(capsule.exposure, { matched: exposed, scanned: population.length }, `${bug} exposure`);
    assert.ok(capsule.stats.ruledOut >= 25, `${bug}: ruled out ${capsule.stats.ruledOut}`);
    assert.ok(capsule.durationMs < 10_000, `${bug}: ${capsule.durationMs} ms`);
    assert.equal(capsuleIntact(capsule), true);
    assert.ok(events.some((event) => event.phase === 'shrink' && event.probes > 10), 'the probe counter moves during the shrink');

    // The capsule reruns from its own stored state, without the raw customer.
    capsule = await rerun(capsule, ledgerlyAdapter, '1.5');
    assert.equal(capsule.status, 'fixed');
    capsule = await rerun(capsule, ledgerlyAdapter, '1.4');
    assert.equal(capsule.status, 'regressed');
  }
});

test('signature stability: one bug under different data and keys has one signature; the two bugs differ', async () => {
  const bug1 = new Set<string>();
  const bug2 = new Set<string>();
  for (const seed of [5, 6, 7]) {
    bug1.add((await capsuleFor('bug1', seed)).signature.hash);
    bug2.add((await capsuleFor('bug2', seed)).signature.hash);
  }
  assert.equal(bug1.size, 1);
  assert.equal(bug2.size, 1);
  assert.notEqual([...bug1][0], [...bug2][0]);
});

/** Every secret and personal value a raw tenant holds, as it would appear if it leaked. */
function originals(tenants: readonly RawTenant[]): string[] {
  const values = new Set<string>();
  for (const tenant of tenants) {
    const state = exportState(tenant);
    for (const condition of state.conditions) {
      const def = CATALOG.find((candidate) => candidate.id === condition.id);
      if ((def?.sensitivity === 'secret' || def?.sensitivity === 'pii') && typeof condition.value === 'string' && condition.value !== 'none') values.add(condition.value);
    }
    for (const user of tenant.records.users) values.add(user.name).add(user.email);
    values.add(tenant.id);
  }
  return [...values];
}

test('leak test: nothing stored or returned holds an original secret or personal value, even encoded', async () => {
  for (const bug of ['bug1', 'bug2'] as const) {
    for (const seed of [8, 9, 10]) {
      const esc = escalation(bug, seed);
      const events: PhaseEvent[] = [];
      let capsule = await capsuleFor(bug, seed, events);
      capsule = await rerun(capsule, ledgerlyAdapter, '1.5');
      const stored = JSON.stringify({ capsule, events });
      const leaks = originals([esc.failing, esc.baseline]).filter((value) => {
        const encodings = [value, Buffer.from(value).toString('base64'), Buffer.from(value).toString('base64url'), encodeURIComponent(value)];
        return encodings.some((encoded) => stored.includes(encoded) || stored.toLowerCase().includes(encoded.toLowerCase()));
      });
      assert.deepEqual(leaks, [], `${bug} seed ${seed}`);
      assert.ok(capsule.redaction.piiReplaced > 0 && capsule.redaction.secretsRemoved >= 0);
    }
  }
});
