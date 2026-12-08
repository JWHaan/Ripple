import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { capsuleIntact } from '@ripple/capsule';
import { ok, parseAccountId, parseJiraIssueKey, type AccountId, type JiraIssueKey } from '@ripple/contracts';
import { CATALOG, escalation, exportState, type RawTenant } from '@ripple/demo-saas';
import {
  CAPSULE_JOB_STALE_MS,
  linkTenant,
  panelView,
  rerunCapsule,
  runCapsuleJob,
  startReproduce,
  unlinkTenant,
  type CapsuleDeps,
  type CapsuleSource,
} from './capsules.ts';
import { DEMO_CASES, demoLabSource } from './demo-lab.ts';
import { memoryLab, memoryStore } from './testing/capsule-fakes.ts';
import type { CapsulePanelView } from './ui-contract.ts';

function must<T>(value: T | null): T {
  assert.ok(value !== null);
  return value;
}

const ISSUE: JiraIssueKey = must(parseJiraIssueKey('SUP-42'));
const AGENT: AccountId = must(parseAccountId('557058:support-agent'));
const BUG1 = 'ledgerly-bug1-1';
const BUG2 = 'ledgerly-bug2-1';

interface Harness {
  readonly deps: CapsuleDeps;
  readonly store: ReturnType<typeof memoryStore>;
  readonly queued: { readonly issueKey: JiraIssueKey; readonly jobId: string }[];
  clock: number;
}

function harness(source: CapsuleSource = demoLabSource(memoryLab())): Harness {
  const store = memoryStore();
  const queued: Harness['queued'] = [];
  let ids = 0;
  const h: Harness = {
    store,
    queued,
    clock: Date.parse('2026-12-08T09:00:00Z'),
    deps: {
      store,
      queue: { enqueue: async (job) => (queued.push(job), ok(undefined)) },
      source,
      redactionKey: async () => 'k'.repeat(64),
      newId: () => `job-${(ids += 1)}`,
      now: () => new Date(h.clock),
    },
  };
  return h;
}

async function drain(h: Harness): Promise<void> {
  while (h.queued.length > 0) {
    const job = h.queued.shift();
    if (job !== undefined) await runCapsuleJob(h.deps, job.issueKey, job.jobId);
  }
}

function capsuleOf(view: CapsulePanelView): Extract<CapsulePanelView, { readonly status: 'CAPSULE' }>['capsule'] {
  assert.equal(view.status, 'CAPSULE');
  return view.capsule;
}

test('a panel outside an issue is unavailable; an unlinked issue lists the Demo Lab customers', async () => {
  const h = harness();
  assert.equal((await panelView(h.deps, null)).status, 'UNAVAILABLE');
  const view = await panelView(h.deps, ISSUE);
  assert.equal(view.status, 'UNLINKED');
  assert.deepEqual(view.status === 'UNLINKED' ? view.tenants.map((tenant) => tenant.id) : [], DEMO_CASES.map((demo) => demo.id));
});

test('link, reproduce and run: bug 1 becomes a capsule of exactly its three planted conditions', async () => {
  const h = harness();
  const linked = await linkTenant(h.deps, ISSUE, BUG1, AGENT);
  assert.ok(linked.ok);
  assert.equal(linked.view.status, 'READY');

  const started = await startReproduce(h.deps, ISSUE, AGENT);
  assert.ok(started.ok);
  assert.equal(started.view.status, 'RUNNING');
  assert.equal(h.queued.length, 1);

  await drain(h);
  const capsule = capsuleOf(await panelView(h.deps, ISSUE));
  const esc = escalation('bug1', 1);
  assert.deepEqual(capsule.conditions.map((condition) => condition.id).sort(), esc.planted);
  assert.equal(capsule.status, 'failing');
  assert.equal(capsule.minimality, 'minimal');
  assert.ok(capsule.intact);
  assert.ok(capsule.proof.holds);
  assert.equal(capsule.proof.rows.length, 3);
  assert.deepEqual(capsule.exposure, { matched: 37, scanned: 200 });
  assert.equal(capsule.ruledOut, capsule.differences - 3);
  assert.deepEqual(capsule.builds, ['1.4', '1.5']);
  assert.match(capsule.cliCommand, /^npx reprobase run cap_[0-9a-f]{16} --build local$/);
  assert.ok(capsule.fixPrompt.includes(capsule.id) && capsule.fixPrompt.includes(capsule.signature.errorClass));

  const job = must(await h.store.getJob(ISSUE));
  assert.equal(job.state, 'DONE');
  assert.equal(job.phase, 'done');
});

test('bug 2 shrinks to its two conditions; reruns go fixed on 1.5 and regressed back on 1.4', async () => {
  const h = harness();
  await linkTenant(h.deps, ISSUE, BUG2, AGENT);
  await startReproduce(h.deps, ISSUE, AGENT);
  await drain(h);
  const capsule = capsuleOf(await panelView(h.deps, ISSUE));
  assert.deepEqual(capsule.conditions.map((condition) => condition.id).sort(), escalation('bug2', 1).planted);
  assert.deepEqual(capsule.exposure, { matched: 6, scanned: 200 });

  const fixed = await rerunCapsule(h.deps, ISSUE, '1.5');
  assert.ok(fixed.ok);
  assert.equal(fixed.message, 'Passes on 1.5.');
  assert.equal(capsuleOf(fixed.view).status, 'fixed');

  const regressed = await rerunCapsule(h.deps, ISSUE, '1.4');
  assert.equal(capsuleOf(regressed.view).status, 'regressed');
  assert.deepEqual(capsuleOf(regressed.view).reruns.map((entry) => [entry.build, entry.outcome]), [['1.5', 'passes'], ['1.4', 'fails_same']]);
  // Reruns are history: the evidence, and so the hash, are unchanged.
  assert.ok(capsuleIntact(must(await h.store.getCapsule(ISSUE))));
  assert.equal(capsuleOf(regressed.view).id, capsule.id);
});

test('rerun refuses an unknown build, a missing capsule and a tampered one', async () => {
  const h = harness();
  assert.equal((await rerunCapsule(h.deps, ISSUE, '1.5')).ok, false);
  await linkTenant(h.deps, ISSUE, BUG1, AGENT);
  await startReproduce(h.deps, ISSUE, AGENT);
  await drain(h);
  assert.equal((await rerunCapsule(h.deps, ISSUE, '9.9')).ok, false);

  const stored = must(await h.store.getCapsule(ISSUE));
  await h.store.putCapsule(ISSUE, { ...stored, stats: { ...stored.stats, ruledOut: stored.stats.ruledOut + 1 } });
  const refused = await rerunCapsule(h.deps, ISSUE, '1.5');
  assert.equal(refused.ok, false);
  assert.match(refused.message, /hash/);
  assert.equal(capsuleOf(refused.view).intact, false);
  assert.equal(capsuleOf(refused.view).reruns.length, 0);
});

test('a second press while running joins the run instead of queueing another', async () => {
  const h = harness();
  await linkTenant(h.deps, ISSUE, BUG1, AGENT);
  await startReproduce(h.deps, ISSUE, AGENT);
  const again = await startReproduce(h.deps, ISSUE, AGENT);
  assert.ok(again.ok);
  assert.equal(again.message, 'Already reproducing.');
  assert.equal(h.queued.length, 1);
});

test('a job that a newer press replaced is skipped; a dead job counts as timed out and can be restarted', async () => {
  const h = harness();
  await linkTenant(h.deps, ISSUE, BUG1, AGENT);
  await startReproduce(h.deps, ISSUE, AGENT);
  const first = must(h.queued.shift() ?? null);

  h.clock += CAPSULE_JOB_STALE_MS + 1;
  const dead = await panelView(h.deps, ISSUE);
  assert.deepEqual(dead.status === 'READY' ? dead.lastFailure : dead.status, 'timed_out');

  await startReproduce(h.deps, ISSUE, AGENT);
  assert.deepEqual(await runCapsuleJob(h.deps, first.issueKey, first.jobId), { kind: 'SKIPPED', reason: 'superseded' });
  await drain(h);
  assert.equal((await panelView(h.deps, ISSUE)).status, 'CAPSULE');
  // Delivered twice: the second delivery finds the job already done.
  const latest = must(await h.store.getJob(ISSUE));
  assert.deepEqual(await runCapsuleJob(h.deps, ISSUE, latest.jobId), { kind: 'SKIPPED', reason: 'already done' });
});

test('the customer is fixed once a capsule exists, and cannot change mid-run', async () => {
  const h = harness();
  assert.equal((await linkTenant(h.deps, ISSUE, 'nobody', AGENT)).ok, false);
  assert.equal((await startReproduce(h.deps, ISSUE, AGENT)).ok, false);
  await linkTenant(h.deps, ISSUE, BUG1, AGENT);
  await startReproduce(h.deps, ISSUE, AGENT);
  assert.equal((await linkTenant(h.deps, ISSUE, BUG2, AGENT)).ok, false);
  assert.equal((await unlinkTenant(h.deps, ISSUE)).ok, false);
  await drain(h);
  assert.equal((await linkTenant(h.deps, ISSUE, BUG2, AGENT)).ok, false);
  assert.equal((await unlinkTenant(h.deps, ISSUE)).ok, false);
  assert.equal(must(await h.store.getLink(ISSUE)).tenantId, BUG1);
});

test('unlinking before any capsule returns the issue to the customer list', async () => {
  const h = harness();
  await linkTenant(h.deps, ISSUE, BUG1, AGENT);
  const unlinked = await unlinkTenant(h.deps, ISSUE);
  assert.ok(unlinked.ok);
  assert.equal(unlinked.view.status, 'UNLINKED');
});

test('an honest failure is recorded and shown, not a capsule', async () => {
  // The same escalation on the fixed build: nothing fails, so there is nothing to shrink.
  const base = demoLabSource(memoryLab());
  const fixedBuild: CapsuleSource = {
    ...base,
    load: async (tenantId) => {
      const loaded = await base.load(tenantId);
      return loaded === null ? null : { ...loaded, build: '1.5' };
    },
  };
  const h = harness(fixedBuild);
  await linkTenant(h.deps, ISSUE, BUG1, AGENT);
  await startReproduce(h.deps, ISSUE, AGENT);
  await drain(h);
  const view = await panelView(h.deps, ISSUE);
  assert.equal(view.status, 'READY');
  assert.equal(view.status === 'READY' ? view.lastFailure : null, 'not_reproducible');
  assert.equal(await h.store.getCapsule(ISSUE), null);
  // Reproduce can be pressed again after a failure.
  assert.ok((await startReproduce(h.deps, ISSUE, AGENT)).ok);
});

test('a queue failure is reported and leaves nothing running', async () => {
  const h = harness();
  const deps: CapsuleDeps = { ...h.deps, queue: { enqueue: async () => ({ ok: false, error: 'queue down' }) } };
  await linkTenant(deps, ISSUE, BUG1, AGENT);
  const result = await startReproduce(deps, ISSUE, AGENT);
  assert.equal(result.ok, false);
  assert.equal(result.view.status === 'READY' ? result.view.lastFailure : result.view.status, 'internal_error');
});

/** Every secret and personal value a raw tenant holds. */
function originals(tenants: readonly RawTenant[]): string[] {
  const values = new Set<string>();
  for (const tenant of tenants) {
    for (const condition of exportState(tenant).conditions) {
      const def = CATALOG.find((candidate) => candidate.id === condition.id);
      if ((def?.sensitivity === 'secret' || def?.sensitivity === 'pii') && typeof condition.value === 'string' && condition.value !== 'none') values.add(condition.value);
    }
    for (const user of tenant.records.users) values.add(user.name).add(user.email);
    values.add(tenant.id);
  }
  return [...values];
}

test('leak test: no stored record and no panel view holds a raw secret, personal value or tenant id', async () => {
  for (const tenantId of [BUG1, BUG2]) {
    const h = harness();
    await linkTenant(h.deps, ISSUE, tenantId, AGENT);
    await startReproduce(h.deps, ISSUE, AGENT);
    await drain(h);
    const rerun = await rerunCapsule(h.deps, ISSUE, '1.5');
    const seen = JSON.stringify({ writes: h.store.writes, view: rerun.view }).toLowerCase();
    const demo = must(DEMO_CASES.find((entry) => entry.id === tenantId) ?? null);
    const esc = escalation(demo.bug, demo.seed);
    const leaks = originals([esc.failing, esc.baseline]).filter((value) =>
      [value, Buffer.from(value).toString('base64'), encodeURIComponent(value)].some((encoded) => seen.includes(encoded.toLowerCase())),
    );
    assert.deepEqual(leaks, [], tenantId);
  }
});

interface WrittenJob {
  readonly jobId?: string;
  readonly state?: string;
  readonly differences?: number;
  readonly trail?: readonly number[];
}

test('the job records the live shrink: the differences, then each smaller failing set down to the minimal one', async () => {
  const h = harness();
  await linkTenant(h.deps, ISSUE, 'ledgerly-bug3-1', AGENT);
  await startReproduce(h.deps, ISSUE, AGENT);
  await drain(h);
  const capsule = capsuleOf(await panelView(h.deps, ISSUE));

  const done = must(await h.store.getJob(ISSUE));
  assert.equal(done.differences, capsule.differences);
  const trail = done.trail ?? [];
  assert.equal(trail[0], capsule.differences);
  assert.equal(trail.at(-1), capsule.conditions.length);
  assert.ok(trail.length >= 3, `trail ${trail.join(' -> ')}`);
  assert.ok(trail.every((size, index) => index === 0 || size < (trail[index - 1] ?? Infinity)));

  // The trail was written as it grew, so a panel polling the run sees it count down.
  const running = h.store.writes.map((json) => JSON.parse(json) as WrittenJob).filter((job) => job.jobId !== undefined && job.state === 'RUNNING');
  const seen = new Set(running.map((job) => (job.trail ?? []).length));
  for (let length = 1; length <= trail.length; length += 1) assert.ok(seen.has(length), `no write with ${length} steps`);

  // While a run is live the panel shows the count and the trail.
  await h.store.putJob({ ...done, state: 'RUNNING', phase: 'shrink', updatedAt: new Date(h.clock).toISOString() });
  const view = await panelView(h.deps, ISSUE);
  assert.equal(view.status, 'RUNNING');
  if (view.status !== 'RUNNING') return;
  assert.equal(view.differences, capsule.differences);
  assert.deepEqual(view.trail, trail);
});

test('every chip and proof row says whether it came from hidden setup or a simulated trigger', async () => {
  const h = harness();
  await linkTenant(h.deps, ISSUE, 'ledgerly-bug3-1', AGENT);
  await startReproduce(h.deps, ISSUE, AGENT);
  await drain(h);
  const capsule = capsuleOf(await panelView(h.deps, ISSUE));
  assert.deepEqual(capsule.conditions.map((condition) => [condition.id, condition.source]).sort(), [
    ['flag:parallel_approvals', 'setup'],
    ['setting:approval_quorum', 'setup'],
    ['trigger:approve_double_click', 'trigger'],
  ]);
  const byLabel = new Map(capsule.conditions.map((condition) => [condition.label, condition.source]));
  assert.equal(capsule.proof.rows.length, 3);
  for (const row of capsule.proof.rows) assert.equal(row.source, byLabel.get(row.label));
  // Exposure is about the hidden setup alone.
  assert.equal(capsule.exposure?.matched, 12);

  // Bug 1 has no trigger: every condition is hidden setup.
  const other = harness();
  await linkTenant(other.deps, ISSUE, BUG1, AGENT);
  await startReproduce(other.deps, ISSUE, AGENT);
  await drain(other);
  assert.ok(capsuleOf(await panelView(other.deps, ISSUE)).conditions.every((condition) => condition.source === 'setup'));
});

/** The panel is about reproducing a bug. Sign-offs are Ripple's merge consent, and never appear here. */
const SIGN_OFF = /\bsign(?:s|ed|ing)?[\s-]*off|\bsignoffs?\b|\bsigners?\b|approve\s*&\s*sign/i;

test('the capsule panel never mentions sign-offs: not in its code, not in any capsule it shows', async () => {
  assert.doesNotMatch(readFileSync(new URL('./ui/capsule/main.ts', import.meta.url), 'utf8'), SIGN_OFF);
  for (const demo of DEMO_CASES) {
    const h = harness();
    await linkTenant(h.deps, ISSUE, demo.id, AGENT);
    assert.doesNotMatch(JSON.stringify(await panelView(h.deps, ISSUE)), SIGN_OFF, demo.id);
    await startReproduce(h.deps, ISSUE, AGENT);
    await drain(h);
    const capsule = await panelView(h.deps, ISSUE);
    assert.equal(capsule.status, 'CAPSULE', demo.id);
    await rerunCapsule(h.deps, ISSUE, '1.5');
    assert.doesNotMatch(JSON.stringify(await panelView(h.deps, ISSUE)), SIGN_OFF, demo.id);
  }
});
