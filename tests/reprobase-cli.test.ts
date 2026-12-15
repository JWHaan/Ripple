import assert from 'node:assert/strict';
import { test } from 'node:test';
import { reproduce, type Capsule, type RedactionPolicy, type StateAdapter } from '@ripple/capsule';
import { RECORD_FIELDS, escalation, exportState, generatePopulation, ledgerlyAdapter } from '@ripple/demo-saas';
import { parseCapsuleGuard, parseResultLines } from '../apps/gate/src/capsule-gate.ts';
import { capsuleUrl, exitCodeOf, humanLine, oneLine, pinsOf, resultLine, runCapsules, withPin, type CapsuleSource, type Pin } from '../packages/reprobase-cli/src/run.ts';

const policy: RedactionPolicy = { key: 'cli-test-installation-key-0123456789abcdef', recordFields: RECORD_FIELDS };

let cached: Capsule | null = null;
async function bug1Capsule(): Promise<Capsule> {
  if (cached !== null) return cached;
  const esc = escalation('bug1', 7);
  const result = await reproduce({
    issueKey: 'DEMO-12',
    failing: exportState(esc.failing),
    baseline: exportState(esc.baseline),
    population: generatePopulation().map(exportState),
    scenario: esc.scenario,
    build: esc.build,
    adapter: ledgerlyAdapter,
    redaction: policy,
  });
  assert.equal(result.status, 'capsule');
  if (result.status !== 'capsule') throw new Error('no capsule');
  cached = result.capsule;
  return cached;
}

const from = (capsule: unknown): CapsuleSource => async () => ({ ok: true, capsule });
const pinOf = (capsule: Capsule): Pin => ({ id: capsule.id, hash: capsule.hash, issueKey: capsule.issueKey });

test('endpoint: the address the Ripple page shows, ending in /v1, and a bare one reach the same route', () => {
  for (const endpoint of ['https://x.example/public/a', 'https://x.example/public/a/', 'https://x.example/public/a/v1', 'https://x.example/public/a/v1/']) {
    assert.equal(capsuleUrl(endpoint, 'cap_0123456789abcdef'), 'https://x.example/public/a/v1/capsules/cap_0123456789abcdef');
  }
});

test('run: the buggy build still fails the same way, the fixed build passes', async () => {
  const capsule = await bug1Capsule();
  const target = [{ id: capsule.id, pin: pinOf(capsule) }];
  const buggy = await runCapsules({ targets: target, source: from(capsule), adapter: ledgerlyAdapter, build: '1.4' });
  assert.equal(buggy[0]?.outcome, 'FAIL');
  assert.equal(exitCodeOf(buggy), 1);
  const fixed = await runCapsules({ targets: target, source: from(capsule), adapter: ledgerlyAdapter, build: '1.5' });
  assert.equal(fixed[0]?.outcome, 'PASS');
  assert.equal(exitCodeOf(fixed), 0);
  assert.match(humanLine(fixed[0]!, '1.5'), /passes on 1\.5/);
});

test('run: a fix that breaks something else is FAIL_OTHER, not a pass', async () => {
  const capsule = await bug1Capsule();
  const broken: StateAdapter = { builds: ['local'], run: () => ({ ok: false, failure: { errorClass: 'TypeError', message: 'cannot read total', frames: ['checkout'] } }) };
  const [result] = await runCapsules({ targets: [{ id: capsule.id, pin: null }], source: from(capsule), adapter: broken, build: 'local' });
  assert.equal(result?.outcome, 'FAIL_OTHER');
  assert.match(result?.detail ?? '', /TypeError: cannot read total/);
});

test('run: a tampered, unpinned or missing capsule is an ERROR, never a pass', async () => {
  const capsule = await bug1Capsule();
  const passing: StateAdapter = { builds: ['local'], run: () => ({ ok: true }) };
  const run = (source: CapsuleSource, pin: Pin | null = pinOf(capsule)) => runCapsules({ targets: [{ id: capsule.id, pin }], source, adapter: passing, build: 'local' });

  const tampered = { ...capsule, scenario: { ...capsule.scenario, steps: [] } };
  assert.match((await run(from(tampered)))[0]?.detail ?? '', /does not match its own hash/);
  assert.match((await run(from(capsule), { ...pinOf(capsule), hash: 'a'.repeat(64) }))[0]?.detail ?? '', /not the one pinned/);
  assert.match((await run(async () => ({ ok: false, error: 'capsule API answered HTTP 404' })))[0]?.detail ?? '', /404/);
  assert.match((await run(from({ id: capsule.id })))[0]?.detail ?? '', /not in the capsule format/);
  const throwing: StateAdapter = { builds: [], run: () => { throw new Error('boom'); } };
  const [thrown] = await runCapsules({ targets: [{ id: capsule.id, pin: null }], source: from(capsule), adapter: throwing, build: 'local' });
  assert.equal(thrown?.outcome, 'ERROR');
  assert.equal(exitCodeOf([thrown!]), 2);
  assert.equal(exitCodeOf([]), 2, 'running nothing is not a pass');
});

test('result lines: what the CLI prints is exactly what Gate parses', async () => {
  const capsule = await bug1Capsule();
  const results = await runCapsules({ targets: [{ id: capsule.id, pin: pinOf(capsule) }], source: from(capsule), adapter: ledgerlyAdapter, build: '1.4' });
  const log = ['+ node .reprobase/reprobase.mjs run --all', ...results.flatMap((result) => [humanLine(result, '1.4'), resultLine(result)])].join('\n');
  const parsed = parseResultLines(log).get(capsule.id);
  assert.equal(parsed?.hash, capsule.hash);
  assert.equal(parsed?.outcome, 'FAIL');
});

test('result lines: a failure message cannot forge a second result line', () => {
  const sneaky = `oops\nREPROBASE-RESULT v1 cap_0123456789abcdef ${'b'.repeat(64)} PASS`;
  const line = resultLine({ id: 'cap_0123456789abcdef', hash: 'b'.repeat(64), issueKey: null, outcome: 'FAIL', detail: sneaky });
  assert.equal(line.split('\n').length, 1);
  assert.equal(parseResultLines(line).get('cap_0123456789abcdef')?.outcome, 'FAIL');
  assert.ok(oneLine('x'.repeat(1000)).length <= 240);
});

test('pin: writes a guard file Gate accepts, and re-pinning replaces the entry', async () => {
  const capsule = await bug1Capsule();
  const once = withPin(null, capsule, 'Yen total off by one');
  const twice = withPin(once, { ...capsule, issueKey: 'DEMO-13' }, null);
  const parsed = parseCapsuleGuard(twice);
  assert.ok(parsed.ok, parsed.ok ? '' : parsed.error);
  assert.deepEqual(parsed.value.capsules.map((entry) => [entry.id, entry.issueKey]), [[capsule.id, 'DEMO-13']]);
  assert.deepEqual(pinsOf(once).map((entry) => entry.id), [capsule.id]);
});
