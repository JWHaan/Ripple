import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ok, parseAccountId, parseJiraIssueKey, type AccountId, type JiraIssueKey } from '@ripple/contracts';
import { CATALOG, CATALOG_BY_ID, escalation, escalationProfiles, exportState, generatePopulation, TRIGGERS, type BugId } from '@ripple/demo-saas';
import { OFFLINE_PAYMENTS, STORE_TRIGGERS, storeCustomer, triggerId } from '@ripple/store';
import { panelView, runCapsuleJob, startReproduce } from './capsules.ts';
import { builderView, demoCheckout, demoStore, DEMO_CASES, DEMO_LABEL, demoLabSource, fileBug, labView, placeOrder, resetDemo, resetStore, runAndEscalate, runScenario, seedDemo, shipFix, signInAs, storeView, strippedDifferences, surprise, type DemoLabDeps, type DemoTenant } from './demo-lab.ts';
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
      store: demoStore(),
      checkout: demoCheckout,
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

const population = generatePopulation();
/** A Ledgerly Pay customer with offline payments on: a double click while the wifi drops charges them twice. */
const payCustomer = population.find((tenant) => storeCustomer(tenant).flags.offline_queue);
const offlineCustomers = population.filter((tenant) => storeCustomer(tenant).flags.offline_queue).length;
const DOUBLE = triggerId('double_click_pay');
const WIFI = triggerId('wifi_drop_at_payment');
const plainText = (doc: unknown): string => JSON.stringify(doc);

test('a failing builder run on 1.4 escalates by itself, once, with the stripped differences', async () => {
  const h = harness();
  const surprised = surprise(h.deps, 'bug3');
  // No project picked: the run only reports.
  const quiet = await runAndEscalate(h.deps, surprised.state, '1.4', '', JUDGE);
  assert.equal(quiet?.run.ok, false);
  assert.equal(quiet?.escalation, null);
  assert.equal((await runAndEscalate(h.deps, surprised.state, '1.5', 'SUP', JUDGE))?.escalation, null);
  assert.equal(h.jira.created.length, 0);

  const first = await runAndEscalate(h.deps, surprised.state, '1.4', 'SUP', JUDGE);
  assert.ok(first?.escalation?.ok, first?.escalation?.message);
  assert.match(first.escalation.message, /Escalated as SUP-/);
  assert.equal(h.jira.created.length, 1);
  const body = plainText(h.jira.created[0]?.description);
  assert.match(body, /Hidden setup \(\d+\)/);
  assert.match(body, /Triggers, simulated \(\d\)/);
  assert.match(body, /Approve clicked twice/);
  assert.match(body, /Fails on build 1\.4: /);
  assert.match(body, /personal data removed/);

  // The same setup again finds the open issue.
  const again = await runAndEscalate(h.deps, surprised.state, '1.4', 'SUP', JUDGE);
  assert.match(again?.escalation?.message ?? '', /Already escalated as SUP-/);
  assert.equal(h.jira.created.length, 1);

  // Opening the issue: linked, ready to Reproduce, and the differences listed are the ones the capsule counts.
  const issue = ready(first.escalation.view).issues.find((entry) => entry.source === 'builder');
  assert.ok(issue !== undefined);
  const key = keyOf(issue.issueKey);
  assert.equal((await panelView(h.deps.capsules, key)).status, 'READY');
  await startReproduce(h.deps.capsules, key, JUDGE);
  await drain(h);
  const view = await panelView(h.deps.capsules, key);
  assert.equal(view.status, 'CAPSULE');
  if (view.status !== 'CAPSULE') return;
  const listed = (body.match(/"listItem"/g) ?? []).length;
  assert.equal(listed, view.capsule.differences);
  assert.deepEqual(view.capsule.conditions.map((condition) => condition.id).sort(), escalation('bug3', surprised.state.seed).planted);
});

test('the store view lists customers and the simulated trigger menu', async () => {
  const h = harness();
  const view = await storeView(h.deps);
  assert.equal(view.customers.length, 200);
  assert.deepEqual(view.triggers.map((option) => option.id), STORE_TRIGGERS.map((option) => option.id));
  assert.ok(view.customers.every((customer) => customer.checkout !== undefined), 'each customer carries its checkout');
  assert.deepEqual(view.builds, ['1.4', '1.5']);
});

test('a difference whose personal value is masked on both sides never reads "X (healthy: X)"', async () => {
  const h = harness();
  const same = /^(.+) \(healthy: \1\)$/;
  let masked = 0;
  for (const customer of (await h.deps.store.customers()).slice(0, 40)) {
    const failing = await h.deps.store.snapshot(customer.id, []);
    const baseline = failing === null ? null : await h.deps.store.baseline(failing.plan);
    if (failing === null || baseline === null) continue;
    const { setup, triggers } = await strippedDifferences(h.deps, failing, baseline);
    for (const line of [...setup, ...triggers]) {
      assert.doesNotMatch(line, same, `${customer.id}: ${line}`);
      if (/differs from a healthy customer/.test(line)) masked += 1;
    }
  }
  assert.ok(masked > 0, 'some customer has a masked personal difference, so the check is exercised');
});

test('a failing store order escalates to an issue linked to that customer, storing ids only', async () => {
  const h = harness();
  assert.ok(payCustomer !== undefined);
  assert.match((await placeOrder(h.deps, { customer: 't_999', triggers: [], projectKey: 'SUP' }, JUDGE)).message, /does not know/);
  assert.match((await placeOrder(h.deps, { customer: payCustomer.id, triggers: ['trigger:approve_double_click'], projectKey: 'SUP' }, JUDGE)).message, /does not know/);
  const quiet = await placeOrder(h.deps, { customer: payCustomer.id, triggers: [DOUBLE], projectKey: 'SUP' }, JUDGE);
  assert.equal(quiet.run?.ok, true);
  assert.equal(quiet.issueKey, null);
  assert.equal(h.jira.created.length, 0);

  const order = await placeOrder(h.deps, { customer: payCustomer.id, triggers: [WIFI, DOUBLE], projectKey: 'SUP' }, JUDGE);
  assert.ok(order.ok, order.message);
  assert.equal(order.run?.ok, false);
  assert.ok(order.issueKey !== null);
  assert.equal(h.jira.created.length, 1);
  assert.match(plainText(h.jira.created[0]?.description), /Triggers, simulated \(2\)/);
  // Same customer, same triggers in any order: the same escalation.
  const again = await placeOrder(h.deps, { customer: payCustomer.id, triggers: [DOUBLE, WIFI], projectKey: 'SUP' }, JUDGE);
  assert.equal(again.issueKey, order.issueKey);
  assert.equal(h.jira.created.length, 1);

  const tenants: readonly DemoTenant[] = await h.lab.listTenants();
  assert.equal(tenants.length, 1);
  const stored = tenants[0];
  assert.ok(stored !== undefined && stored.kind === 'store');
  assert.deepEqual(Object.keys(stored).sort(), ['build', 'createdAt', 'createdBy', 'customer', 'id', 'kind', 'label', 'triggers']);
  assert.deepEqual(stored.triggers, [DOUBLE, WIFI].sort());

  const key = keyOf(order.issueKey);
  assert.equal((await panelView(h.deps.capsules, key)).status, 'READY');
  await startReproduce(h.deps.capsules, key, JUDGE);
  await drain(h);
  const view = await panelView(h.deps.capsules, key);
  assert.equal(view.status, 'CAPSULE');
  if (view.status !== 'CAPSULE') return;
  assert.deepEqual(view.capsule.conditions.map((condition) => [condition.id, condition.kind]).sort(), [
    [OFFLINE_PAYMENTS, 'flag'],
    [WIFI, 'trigger'],
    [DOUBLE, 'trigger'],
  ].sort());
  assert.deepEqual(view.capsule.exposure, { matched: offlineCustomers - 1, scanned: 199 });
  // Reruns go to the store: the fix is on 1.5.
  assert.deepEqual(view.capsule.builds, ['1.4', '1.5']);
});

test('a store fix ships only once its capsule passes on 1.5, then the same order goes through until a reset', async () => {
  const h = harness();
  assert.ok(payCustomer !== undefined);
  const order = await placeOrder(h.deps, { customer: payCustomer.id, triggers: [WIFI, DOUBLE], projectKey: 'SUP' }, JUDGE);
  assert.ok(order.issueKey !== null);
  const key = keyOf(order.issueKey);

  const early = await shipFix(h.deps, key, 'page');
  assert.equal(early.ok, false);
  assert.match(early.message, /Reproduce/);
  assert.equal(early.store?.live.build, '1.4');
  assert.deepEqual(early.store?.tickets.map((t) => [t.issueKey, t.bug, t.capsuleId, t.shipped]), [[key, 'PAY-1', null, false]]);
  assert.equal((await shipFix(h.deps, 'SUP-99', 'page')).ok, false);

  await startReproduce(h.deps.capsules, key, JUDGE);
  await drain(h);
  const shipped = await shipFix(h.deps, key, 'terminal');
  assert.ok(shipped.ok, shipped.message);
  assert.equal(shipped.store?.live.build, '1.4+PAY-1');
  assert.deepEqual(shipped.store?.live.fixes.map((fix) => [fix.bug, fix.issueKey, fix.via]), [['PAY-1', key, 'terminal']]);
  assert.equal(shipped.store?.tickets[0]?.shipped, true);
  assert.match((await shipFix(h.deps, key, 'page')).message, /already live/);

  // The same customer and trouble: paid once, nothing new filed.
  const after = await placeOrder(h.deps, { customer: payCustomer.id, triggers: [WIFI, DOUBLE], projectKey: 'SUP' }, JUDGE);
  assert.equal(after.run?.ok, true);
  assert.equal(after.run?.build, '1.4+PAY-1');
  assert.equal(after.issueKey, null);
  assert.equal(h.jira.created.length, 1);

  // Reset brings the bug back.
  const reset = await resetStore(h.deps);
  assert.equal(reset.store?.live.build, '1.4');
  const broken = await placeOrder(h.deps, { customer: payCustomer.id, triggers: [WIFI, DOUBLE], projectKey: 'SUP' }, JUDGE);
  assert.equal(broken.run?.ok, false);

  // Reset demo takes shipped fixes out too.
  await shipFix(h.deps, key, 'page');
  assert.equal((await storeView(h.deps)).live.build, '1.4+PAY-1');
  assert.match((await resetDemo(h.deps)).message, /back on 1\.4/);
  assert.equal((await storeView(h.deps)).live.build, '1.4');
});

test('only the lead engineer can ship: a junior sees the ticket and its runs but is refused, from the page and the terminal', async () => {
  const h = harness();
  assert.ok(payCustomer !== undefined);
  // Before anyone picks, the lead is signed in.
  const first = await storeView(h.deps);
  assert.equal(first.signedInAs, 'lead');
  assert.deepEqual(first.engineers.map((engineer) => [engineer.id, engineer.canShip]), [['junior', false], ['lead', true]]);

  const junior = await signInAs(h.deps, 'junior');
  assert.ok(junior.ok);
  assert.equal(junior.store?.signedInAs, 'junior');
  assert.match(junior.message, /cannot ship/);
  assert.equal((await signInAs(h.deps, 'cto')).ok, false);
  assert.equal((await storeView(h.deps)).signedInAs, 'junior');

  // The junior can still break the store, file the ticket and reproduce it.
  const order = await placeOrder(h.deps, { customer: payCustomer.id, triggers: [WIFI, DOUBLE], projectKey: 'SUP' }, JUDGE);
  assert.ok(order.issueKey !== null);
  const key = keyOf(order.issueKey);
  await startReproduce(h.deps.capsules, key, JUDGE);
  await drain(h);
  const panel = await panelView(h.deps.capsules, key);
  assert.equal(panel.status, 'CAPSULE');

  for (const via of ['page', 'terminal'] as const) {
    const refused = await shipFix(h.deps, key, via);
    assert.equal(refused.ok, false);
    assert.match(refused.message, /Jamie .*cannot ship.*Only Alex, the code owner, can ship/);
    assert.equal(refused.store?.live.build, '1.4');
    assert.deepEqual(await h.deps.lab.getShipped(), []);
  }

  // The lead ships the same ticket.
  assert.ok((await signInAs(h.deps, 'lead')).ok);
  const shipped = await shipFix(h.deps, key, 'page');
  assert.ok(shipped.ok, shipped.message);
  assert.equal(shipped.store?.live.build, '1.4+PAY-1');

  // Switching back to the junior keeps what shipped; a reset still works for anyone.
  await signInAs(h.deps, 'junior');
  assert.equal((await storeView(h.deps)).live.build, '1.4+PAY-1');
  assert.equal((await resetStore(h.deps)).store?.live.build, '1.4');
});

test('filed, escalated and seeded issues carry no customer personal data or secrets', async () => {
  const h = harness();
  await seedDemo(h.deps, 'SUP', JUDGE);
  await fileBug(h.deps, surprise(h.deps, 'bug1').state, 'SUP', JUDGE);
  await runAndEscalate(h.deps, surprise(h.deps, 'bug3').state, '1.4', 'SUP', JUDGE);
  assert.ok(payCustomer !== undefined);
  const order = await placeOrder(h.deps, { customer: payCustomer.id, triggers: [DOUBLE, WIFI], projectKey: 'SUP' }, JUDGE);
  assert.ok(order.issueKey !== null);
  await startReproduce(h.deps.capsules, keyOf(order.issueKey), JUDGE);
  await drain(h);
  const written = JSON.stringify({ issues: h.jira.created, lab: h.lab.writes, store: h.store.writes }).toLowerCase();
  const raw = new Set<string>();
  const sides = [
    ...DEMO_CASES.flatMap((demo) => {
      const esc = escalation(demo.bug, demo.seed);
      return [esc.failing, esc.baseline];
    }),
    ...(payCustomer === undefined ? [] : [payCustomer]),
  ];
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
  assert.equal((await runAndEscalate(live, surprise(live, 'bug1').state, '1.4', 'SUP', JUDGE))?.escalation, null);
  const order = await placeOrder(live, { customer: 't_001', triggers: [], projectKey: 'SUP' }, JUDGE);
  assert.equal(order.ok, false);
  assert.match(order.message, /Live mode/);
  assert.equal(h.jira.created.length, 0);
  assert.equal(h.lab.writes.length, 0);
});
