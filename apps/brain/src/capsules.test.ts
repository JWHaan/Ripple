import assert from 'node:assert/strict';
import { test } from 'node:test';
import { capsuleIntact, type Capsule } from '@ripple/capsule';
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
  type CapsuleJob,
  type CapsuleLink,
  type CapsuleSource,
  type CapsuleStore,
} from './capsules.ts';
import { DEMO_CASES, demoLabSource } from './demo-lab.ts';
import type { CapsulePanelView } from './ui-contract.ts';

function must<T>(value: T | null): T {
  assert.ok(value !== null);
  return value;
}

const ISSUE: JiraIssueKey = must(parseJiraIssueKey('SUP-42'));
const AGENT: AccountId = must(parseAccountId('557058:support-agent'));
const BUG1 = 'ledgerly-bug1-1';
const BUG2 = 'ledgerly-bug2-1';

/** KVS stand-in: values go through JSON, as they do in Forge, and every write is kept for the leak test. */
function memoryStore(): CapsuleStore & { readonly writes: string[] } {
  const data = new Map<string, string>();
  const writes: string[] = [];
  const put = (key: string, value: unknown): void => {
    const json = JSON.stringify(value);
    writes.push(json);
    data.set(key, json);
  };
  const get = <T>(key: string): T | null => {
    const json = data.get(key);
    return json === undefined ? null : (JSON.parse(json) as T);
  };
  return {
    writes,
    getLink: async (issueKey) => get<CapsuleLink>(`link:${issueKey}`),
    putLink: async (link) => put(`link:${link.issueKey}`, link),
    deleteLink: async (issueKey) => void data.delete(`link:${issueKey}`),
    getJob: async (issueKey) => get<CapsuleJob>(`job:${issueKey}`),
    putJob: async (job) => put(`job:${job.issueKey}`, job),
    getCapsule: async (issueKey) => get<Capsule>(`capsule:${issueKey}`),
    putCapsule: async (issueKey, capsule) => put(`capsule:${issueKey}`, capsule),
  };
}

interface Harness {
  readonly deps: CapsuleDeps;
  readonly store: ReturnType<typeof memoryStore>;
  readonly queued: { readonly issueKey: JiraIssueKey; readonly jobId: string }[];
  clock: number;
}

function harness(source: CapsuleSource = demoLabSource): Harness {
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
  const fixedBuild: CapsuleSource = {
    ...demoLabSource,
    load: (tenantId) => {
      const loaded = demoLabSource.load(tenantId);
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
