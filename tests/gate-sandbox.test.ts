/**
 * The merge gate demo, end to end apart from Bitbucket itself: a real store capsule, the sandbox
 * repository scripts/gate-sandbox.mjs builds, the bundled `reprobase` CLI run at each branch as the
 * pipeline runs it, and Gate's merge check reading what it printed.
 */
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { parseCommitSha } from '@ripple/contracts';
import { reproduceFromStore, type Capsule, type ConditionId } from '@ripple/capsule';
import { RECORD_FIELDS } from '@ripple/demo-saas';
import { ledgerlyPayStore, OFFLINE_PAYMENTS, triggerId } from '@ripple/store';
import { evaluateMergeCheck } from '../apps/gate/src/merge-check.ts';
import { DESTINATION_COMMIT, gateHarness } from '../apps/gate/src/testing/fakes.ts';
import { checkEvent } from './wiring.ts';

const root = fileURLToPath(new URL('..', import.meta.url));
const work = mkdtempSync(join(tmpdir(), 'gate-sandbox-'));
const repo = join(work, 'repo');
const capsuleFile = join(work, 'capsule.json');
// A git identity and no user config, so the test does not depend on the machine (signing, hooks).
const env = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null', GIT_AUTHOR_NAME: 'test', GIT_AUTHOR_EMAIL: 'test@example.com', GIT_COMMITTER_NAME: 'test', GIT_COMMITTER_EMAIL: 'test@example.com' };
const git = (...args: string[]): string => execFileSync('git', ['-C', repo, ...args], { env, encoding: 'utf8' }).trim();

let capsule: Capsule;

async function chargedTwiceCapsule(): Promise<Capsule> {
  const store = ledgerlyPayStore();
  const triggers = [triggerId('wifi_drop_at_payment'), triggerId('double_click_pay')];
  for (const customer of await store.customers()) {
    const failing = await store.snapshot(customer.id, triggers);
    if (failing === null || !failing.conditions.some((condition) => condition.id === (OFFLINE_PAYMENTS as ConditionId) && condition.value === true)) continue;
    const result = await reproduceFromStore(store, { issueKey: 'SALES-33', customer: customer.id, triggers, build: '1.4', redaction: { key: 'gate-sandbox-key-0123456789abcdef0123456789', recordFields: RECORD_FIELDS } });
    assert.equal(result.status, 'capsule');
    if (result.status === 'capsule') return result.capsule;
  }
  throw new Error('no customer is exposed to PAY-1');
}

before(async () => {
  capsule = await chargedTwiceCapsule();
  writeFileSync(capsuleFile, JSON.stringify({ capsule }));
  execFileSync(process.execPath, [`${root}scripts/gate-sandbox.mjs`, repo, capsule.id, '--file', capsuleFile], { env, stdio: 'pipe' });
});
after(() => rmSync(work, { recursive: true, force: true }));

/** Runs `branch` as its pull request pipeline would, then asks Gate about that exact commit. */
async function mergeCheck(branch: string) {
  git('checkout', '-q', branch);
  const head = parseCommitSha(git('rev-parse', 'HEAD'));
  assert.ok(head !== null);
  const run = spawnSync(process.execPath, ['.reprobase/reprobase.mjs', 'run', '--all', '--file', capsuleFile], { cwd: repo, encoding: 'utf8' });
  const h = gateHarness();
  h.bitbucket.headSha = head;
  h.bitbucket.diff = `${git('diff', 'main', branch)}\n`;
  h.capsules.guards.set(DESTINATION_COMMIT, git('show', 'main:.reprobase/capsules.json'));
  h.capsules.addRun(head, 1, { result: run.status === 0 ? 'SUCCESSFUL' : 'FAILED', log: `${run.stdout}${run.stderr}` });
  return { run, outcome: await evaluateMergeCheck(h.deps, checkEvent) };
}

test('sandbox: the wrong fix still charges twice, so Gate stays red and names the capsule', async () => {
  const { run, outcome } = await mergeCheck('wrong-fix');
  assert.equal(run.status, 1, run.stdout + run.stderr);
  assert.equal(outcome.status, 'FAILED');
  assert.equal(outcome.capsules?.state, 'CAPSULE_FAILING');
  assert.match(outcome.message, new RegExp(`${capsule.id} \\(SALES-33\\) still fails the same way: DoubleChargeError`));
});

test('sandbox: the right fix passes its capsule and Gate lets it merge', async () => {
  const { run, outcome } = await mergeCheck('right-fix');
  assert.equal(run.status, 0, run.stdout + run.stderr);
  assert.deepEqual([outcome.status, outcome.capsules?.state], ['PASSED', 'CAPSULES_PASSING']);
});

test('sandbox: a pipeline edited to print its own PASS is blocked', async () => {
  const { outcome } = await mergeCheck('tampered-pipeline');
  assert.match(readFileSync(join(repo, 'bitbucket-pipelines.yml'), 'utf8'), /echo "REPROBASE-RESULT v1/);
  assert.deepEqual([outcome.status, outcome.capsules?.state], ['FAILED', 'CAPSULE_HARNESS_CHANGED']);
});
