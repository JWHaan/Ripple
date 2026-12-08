import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ok, parseAccountId, parseJiraIssueKey, type AccountId, type JiraIssueKey } from '@ripple/contracts';
import { CATALOG, CATALOG_BY_ID, escalation, escalationProfiles, exportState, TRIGGERS, type BugId } from '@ripple/demo-saas';
import { panelView, runCapsuleJob, startReproduce } from './capsules.ts';
import { builderView, DEMO_CASES, DEMO_LABEL, demoLabSource, fileBug, labView, resetDemo, runScenario, seedDemo, surprise, type DemoLabDeps } from './demo-lab.ts';
import { fakeJira, memoryLab, memoryStore, type FakeJira } from './testing/capsule-fakes.ts';
import type { BuilderState, DemoLabView } from './ui-contract.ts';

const JUDGE: AccountId = (() => {
  const id = parseAccountId('557058:judge');
  assert.ok(id !== null);
  return id;
})();

function keyOf(raw: string): JiraIssueKey {
  const key = parseJiraIssueKey(raw);
  assert.ok(key !== null);
  return key;
}

interface Lab {
  readonly deps: DemoLabDeps;
  readonly jira: FakeJira;
  readonly lab: ReturnType<typeof memoryLab>;
  readonly store: ReturnType<typeof memoryStore>;
  readonly queued: { readonly issueKey: JiraIssueKey; readonly jobId: string }[];
  clock: number;
}

function harness(randomValue = 0.4242): Lab {
  const store = memoryStore();
  const lab = memoryLab();
  const jira = fakeJira();
  const queued: Lab['queued'] = [];
  let ids = 0;
  const h: Lab = {
    jira,
    lab,
    store,
    queued,
    clock: Date.parse('2026-12-08T10:00:00Z'),
    deps: {
      capsules: {
        store,
        queue: { enqueue: async (job) => (queued.push(job), ok(undefined)) },
        source: demoLabSource(lab),
        redactionKey: async () => 'r'.repeat(64),
        newId: () => `id-${(ids += 1)}-abcdef`,
        now: () => new Date(h.clock),
      },
      lab,
      jira,
      mode: 'DEMO_LAB',
      random: () => randomValue,
    },
  };
  return h;
}

async function drain(h: Lab): Promise<void> {
  while (h.queued.length > 0) {
    const job = h.queued.shift();
    if (job !== undefined) await runCapsuleJob(h.deps.capsules, job.issueKey, job.jobId);
  }
}

function ready(view: DemoLabView): Extract<DemoLabView, { readonly status: 'READY' }> {
  assert.equal(view.status, 'READY');
  return view;
}

test('the lab lists projects, bugs and builds; a Jira outage is shown, not thrown', async () => {
  const h = harness();
  const view = ready(await labView(h.deps));
  assert.deepEqual(view.projects, [{ key: 'SUP', name: 'Support' }]);
  assert.equal(view.projectsError, null);
  assert.deepEqual(view.bugs.map((bug) => bug.id), ['bug1', 'bug2', 'bug3']);
  assert.deepEqual(view.builds, ['1.4', '1.5']);
  h.jira.projectsDown = true;
  const down = ready(await labView(h.deps));
  assert.deepEqual(down.projects, []);
  assert.ok(down.projectsError !== null);
});

test('seeding opens one linked issue per escalation, once per project', async () => {
  const h = harness();
  assert.equal((await seedDemo(h.deps, 'not a key', JUDGE)).ok, false);
  const seeded = await seedDemo(h.deps, 'SUP', JUDGE);
  assert.ok(seeded.ok, seeded.message);
  assert.equal(h.jira.created.length, DEMO_CASES.length);
  assert.ok(h.jira.created.every((issue) => issue.labels.includes(DEMO_LABEL) && issue.projectKey === 'SUP'));
  const issues = ready(seeded.view).issues;
  assert.equal(issues.length, DEMO_CASES.length);
  for (const issue of issues) {
    const view = await panelView(h.deps.capsules, keyOf(issue.issueKey));
    assert.equal(view.status, 'READY', issue.issueKey);
  }
  const again = await seedDemo(h.deps, 'SUP', JUDGE);
  assert.equal(again.ok, false);
  assert.equal(h.jira.created.length, DEMO_CASES.length);
});

test('a project Jira refuses outright can be seeded again; a partial seed is not doubled', async () => {
  const h = harness();
  h.jira.refuseAfter = 0;
  assert.equal((await seedDemo(h.deps, 'SUP', JUDGE)).ok, false);
  h.jira.refuseAfter = 2;
  const partial = await seedDemo(h.deps, 'SUP', JUDGE);
  assert.equal(partial.ok, false);
  assert.match(partial.message, /Opened 2 of 6/);
  h.jira.refuseAfter = null;
  assert.equal((await seedDemo(h.deps, 'SUP', JUDGE)).ok, false);
  assert.equal(h.jira.created.length, 2);
});

test('a seeded issue reproduces to its planted conditions, and reset puts it back to ready', async () => {
  const h = harness();
  const seeded = ready((await seedDemo(h.deps, 'SUP', JUDGE)).view);
  const first = seeded.issues[0];
  assert.ok(first !== undefined);
  const key = keyOf(first.issueKey);
  await startReproduce(h.deps.capsules, key, JUDGE);
  await drain(h);
  const view = await panelView(h.deps.capsules, key);
  assert.equal(view.status, 'CAPSULE');
  assert.deepEqual(view.status === 'CAPSULE' ? view.capsule.conditions.map((condition) => condition.id).sort() : [], escalation('bug1', 1).planted);

  // A run in progress on another issue is left alone.
  const second = seeded.issues[1];
  assert.ok(second !== undefined);
  await startReproduce(h.deps.capsules, keyOf(second.issueKey), JUDGE);
  const reset = await resetDemo(h.deps);
  assert.ok(reset.ok);
  assert.match(reset.message, /1 still running/);
  assert.equal((await panelView(h.deps.capsules, key)).status, 'READY');
  assert.equal((await panelView(h.deps.capsules, keyOf(second.issueKey))).status, 'RUNNING');
});

const start = (bug: BugId = 'bug1'): BuilderState => ({ bug, seed: 101, overrides: {} });

test('the builder starts healthy, and refuses to file a customer that passes', async () => {
  const h = harness();
  const view = builderView(start());
  assert.equal(view.changed, 0);
  assert.equal(view.conditions.length, CATALOG.length + TRIGGERS.length);
  assert.deepEqual(view.conditions.filter((condition) => condition.trigger).map((condition) => condition.id), TRIGGERS.map((def) => def.id));
  assert.ok(view.conditions.every((condition) => condition.value === condition.baseline && condition.name.length > 0));
  assert.deepEqual(runScenario(start(), '1.4'), { build: '1.4', ok: true, failure: null });
  assert.equal(runScenario(start(), '9.9'), null);
  const refused = await fileBug(h.deps, start(), 'SUP', JUDGE);
  assert.equal(refused.ok, false);
  assert.equal(h.jira.created.length, 0);
});

test('builder overrides that name nothing, overflow, or match the baseline are dropped', () => {
  const baselineIndex = builderView(start()).conditions.find((condition) => condition.id === 'flag:new_dashboard')?.baseline ?? 0;
  const view = builderView({ ...start(), overrides: { 'flag:nope': 1, 'setting:locale': 99, 'flag:new_dashboard': baselineIndex, 'setting:sso_enforced': 1 } });
  assert.deepEqual(view.state.overrides, { 'setting:sso_enforced': 1 });
  assert.equal(view.changed, 1);
});

test('toggling the three bug 1 conditions by hand makes the customer fail on 1.4 and pass on 1.5', () => {
  const state: BuilderState = { ...start(), overrides: { 'setting:sso_enforced': 1, 'flag:legacy_approval_chain': 1, 'data:approval_chain.has_scim_deprovisioned_approver': 1 } };
  assert.equal(runScenario(state, '1.4')?.ok, false);
  assert.equal(runScenario(state, '1.5')?.ok, true);
  const two: BuilderState = { ...start(), overrides: { 'setting:sso_enforced': 1, 'flag:legacy_approval_chain': 1 } };
  assert.equal(runScenario(two, '1.4')?.ok, true);
});

for (const bug of ['bug1', 'bug2', 'bug3'] as const) {
  test(`surprise me (${bug}) -> run -> file -> reproduce finds exactly the planted changes`, async () => {
    const h = harness();
    const surprised = surprise(h.deps, bug);
    assert.ok(surprised.changed >= 25, `${surprised.changed} changes`);
    assert.equal(runScenario(surprised.state, '1.4')?.ok, false);
    assert.equal(runScenario(surprised.state, '1.5')?.ok, true);

    const filed = await fileBug(h.deps, surprised.state, 'SUP', JUDGE);
    assert.ok(filed.ok, filed.message);
    const issue = ready(filed.view).issues.find((entry) => entry.source === 'builder');
    assert.ok(issue !== undefined);

    // The built customer is offered in the capsule panel too.
    const tenants = await h.deps.capsules.source.tenants();
    assert.ok(tenants.some((tenant) => tenant.label.endsWith('(built)')));

    await startReproduce(h.deps.capsules, keyOf(issue.issueKey), JUDGE);
    await drain(h);
    const view = await panelView(h.deps.capsules, keyOf(issue.issueKey));
    assert.equal(view.status, 'CAPSULE');
    const found = view.status === 'CAPSULE' ? view.capsule.conditions.map((condition) => condition.id).sort() : [];
    assert.deepEqual(found, escalation(bug, surprised.state.seed).planted);
    assert.ok(found.every((id) => id in surprised.state.overrides));
    // A secret swapped for another secret is one change the judge made but not a difference Reprobase
    // can see: both are stripped before the diff.
    const unseen = surprised.conditions.filter((c) => CATALOG_BY_ID.get(c.id)?.sensitivity === 'secret' && c.value !== c.baseline && c.value !== 0 && c.baseline !== 0).length;
    assert.equal(view.status === 'CAPSULE' ? view.capsule.differences : 0, surprised.changed - unseen);
  });
}

test('filed and seeded issues carry no customer personal data or secrets', async () => {
  const h = harness();
  await seedDemo(h.deps, 'SUP', JUDGE);
  await fileBug(h.deps, surprise(h.deps, 'bug1').state, 'SUP', JUDGE);
  const written = JSON.stringify({ issues: h.jira.created, lab: h.lab.writes, store: h.store.writes }).toLowerCase();
  const raw = new Set<string>();
  const sides = DEMO_CASES.flatMap((demo) => {
    const esc = escalation(demo.bug, demo.seed);
    return [esc.failing, esc.baseline];
  });
  for (const tenant of sides) {
    for (const user of tenant.records.users) raw.add(user.name).add(user.email);
    for (const condition of exportState(tenant).conditions) {
      if ((condition.sensitivity === 'secret' || condition.sensitivity === 'pii') && typeof condition.value === 'string' && condition.value !== 'none') raw.add(condition.value);
    }
  }
  const leaks = [...raw].filter((value) => written.includes(value.toLowerCase()));
  assert.deepEqual(leaks, []);
  // The company name is how support knows the customer; it is shown on purpose.
  assert.ok(written.includes(escalationProfiles('bug1', 1).company.toLowerCase()));
});

test('in Live mode the lab says so and neither seeds nor files demo issues', async () => {
  const h = harness();
  const live: DemoLabDeps = { ...h.deps, mode: 'LIVE' };
  assert.equal(ready(await labView(live)).mode, 'LIVE');
  const seeded = await seedDemo(live, 'SUP', JUDGE);
  assert.equal(seeded.ok, false);
  assert.match(seeded.message, /Live mode/);
  const filed = await fileBug(live, surprise(live, 'bug1').state, 'SUP', JUDGE);
  assert.equal(filed.ok, false);
  assert.match(filed.message, /Live mode/);
  assert.equal(h.jira.created.length, 0);
  assert.equal(h.lab.writes.length, 0);
});
