import assert from 'node:assert/strict';
import { test } from 'node:test';
import { capsuleIntact } from '@ripple/capsule';
import { err, ok, parseAccountId, parseJiraIssueKey, type Result } from '@ripple/contracts';
import { linkTenant, panelView, runCapsuleJob, startReproduce, type CapsuleDeps, type CapsuleSource } from './capsules.ts';
import { demoLabSource } from './demo-lab.ts';
import { liveSource, SourceUnavailable, unavailableSource, type LiveHttp } from './live-source.ts';
import { memoryLab, memoryStore } from './testing/capsule-fakes.ts';

function must<T>(value: T | null): T {
  assert.ok(value !== null);
  return value;
}

const ISSUE = must(parseJiraIssueKey('SUP-7'));
const AGENT = must(parseAccountId('557058:support-agent'));
const BUG1 = 'ledgerly-bug1-1';

/** Every body crosses the wire as JSON, as a real export's would. */
const wire = (value: unknown): unknown => JSON.parse(JSON.stringify(value));

/**
 * A state export that follows docs/state-format.md, backed by Ledgerly. `overrides` replaces the
 * answer for one path, to play a broken or hostile export.
 */
function fakeExport(overrides: Readonly<Record<string, Result<unknown, string>>> = {}): LiveHttp & { readonly calls: string[] } {
  const demo = demoLabSource(memoryLab());
  const calls: string[] = [];
  const answer = async (path: string, real: () => Promise<Result<unknown, string>>): Promise<Result<unknown, string>> => {
    calls.push(path);
    return overrides[path] ?? (await real());
  };
  return {
    calls,
    get: (path) =>
      answer(path, async () => {
        if (path === '/reprobase/v1/manifest') return ok(wire({ builds: demo.adapter.builds, recordFields: demo.recordFields }));
        if (path === '/reprobase/v1/tenants') return ok(wire({ tenants: await demo.tenants() }));
        if (path === '/reprobase/v1/population') {
          const loaded = await demo.load(BUG1);
          return ok(wire({ states: loaded?.population === undefined ? [] : [...loaded.population()] }));
        }
        const id = /^\/reprobase\/v1\/tenants\/([^/]+)\/case$/.exec(path)?.[1];
        const loaded = id === undefined ? null : await demo.load(decodeURIComponent(id));
        if (loaded === null) return err('HTTP 404');
        return ok(wire({ failing: loaded.failing, baseline: loaded.baseline, scenario: loaded.scenario, build: loaded.build }));
      }),
    post: (path, body) =>
      answer(path, async () => {
        if (path !== '/reprobase/v1/run') return err('HTTP 404');
        const request = body as { state: Parameters<typeof demo.adapter.run>[0]; scenario: Parameters<typeof demo.adapter.run>[1]; build: string };
        return ok(wire(await demo.adapter.run(request.state, request.scenario, request.build)));
      }),
  };
}

function deps(source: CapsuleSource): CapsuleDeps & { readonly queued: { readonly issueKey: typeof ISSUE; readonly jobId: string }[] } {
  const queued: { readonly issueKey: typeof ISSUE; readonly jobId: string }[] = [];
  let ids = 0;
  return {
    queued,
    store: memoryStore(),
    queue: { enqueue: async (job) => (queued.push(job), ok(undefined)) },
    source,
    redactionKey: async () => 'k'.repeat(64),
    newId: () => `job-${(ids += 1)}`,
    now: () => new Date('2026-12-08T09:00:00Z'),
  };
}

async function drain(d: ReturnType<typeof deps>): Promise<void> {
  for (let job = d.queued.shift(); job !== undefined; job = d.queued.shift()) await runCapsuleJob(d, job.issueKey, job.jobId);
}

test('a conforming export serves customers, and a capsule reproduced through it matches Demo Lab', async () => {
  const source = await liveSource(fakeExport());
  assert.ok(source.ok);
  assert.ok((await source.value.tenants()).some((tenant) => tenant.id === BUG1));
  assert.equal(await source.value.load('no-such-customer'), null);

  const d = deps(source.value);
  assert.ok((await linkTenant(d, ISSUE, BUG1, AGENT)).ok);
  assert.ok((await startReproduce(d, ISSUE, AGENT)).ok);
  await drain(d);
  const view = await panelView(d, ISSUE);
  assert.equal(view.status, 'CAPSULE');
  const shown = view.status === 'CAPSULE' ? view.capsule : null;
  assert.ok(shown !== null && shown.intact && shown.proof.holds);
  assert.equal(shown.conditions.length, 3);
  assert.deepEqual(shown.exposure, { matched: 37, scanned: 200 });
  const stored = await d.store.getCapsule(ISSUE);
  assert.ok(stored !== null && capsuleIntact(stored));
});

test('an export whose manifest is missing or malformed is refused before any customer is read', async () => {
  const down = await liveSource(fakeExport({ '/reprobase/v1/manifest': err('HTTP 503') }));
  assert.equal(down.ok, false);
  assert.match(down.ok ? '' : down.error, /did not answer.*HTTP 503/);

  const odd = await liveSource(fakeExport({ '/reprobase/v1/manifest': ok({ builds: [], recordFields: {} }) }));
  assert.equal(odd.ok, false);
  assert.match(odd.ok ? '' : odd.error, /unexpected shape/);
});

test('bad answers after the manifest throw SourceUnavailable, never a wrong result', async () => {
  const badTenants = await liveSource(fakeExport({ '/reprobase/v1/tenants': ok({ tenants: 'all of them' }) }));
  assert.ok(badTenants.ok);
  await assert.rejects(badTenants.value.tenants(), SourceUnavailable);

  const casePath = `/reprobase/v1/tenants/${BUG1}/case`;
  const badState = await liveSource(fakeExport({ [casePath]: ok({ failing: { nope: true }, baseline: {}, scenario: { id: 's', title: 't', steps: [{ op: 'x', args: {} }] }, build: '1.4' }) }));
  assert.ok(badState.ok);
  await assert.rejects(badState.value.load(BUG1), (cause: unknown) => cause instanceof SourceUnavailable && /invalid failing state/.test(cause.message));

  const caseDown = await liveSource(fakeExport({ [casePath]: err('HTTP 500') }));
  assert.ok(caseDown.ok);
  await assert.rejects(caseDown.value.load(BUG1), SourceUnavailable);

  const badRun = await liveSource(fakeExport({ '/reprobase/v1/run': ok({ ok: 'maybe' }) }));
  assert.ok(badRun.ok);
  const loaded = must(await badRun.value.load(BUG1));
  await assert.rejects(async () => badRun.value.adapter.run(loaded.failing, loaded.scenario, loaded.build), SourceUnavailable);
});

test('an export without a population still reproduces; it just counts no exposure', async () => {
  const source = await liveSource(fakeExport({ '/reprobase/v1/population': err('HTTP 404') }));
  assert.ok(source.ok);
  const loaded = must(await source.value.load(BUG1));
  assert.ok(loaded.population !== undefined);
  assert.deepEqual(loaded.population(), []);
});

test('customer ids are escaped into the case path', async () => {
  const http = fakeExport();
  const source = await liveSource(http);
  assert.ok(source.ok);
  assert.equal(await source.value.load('../manifest?x=1'), null);
  assert.ok(http.calls.includes('/reprobase/v1/tenants/..%2Fmanifest%3Fx%3D1/case'));
});

test('an unreachable export is recorded as source_unavailable, not as a reproduction result', async () => {
  // Linked while the export worked, then it went away.
  const working = await liveSource(fakeExport());
  assert.ok(working.ok);
  const d = deps(working.value);
  await linkTenant(d, ISSUE, BUG1, AGENT);
  const gone: ReturnType<typeof deps> = { ...d, source: unavailableSource('Live mode: Reprobase could not read your state export.') };
  assert.ok((await startReproduce(gone, ISSUE, AGENT)).ok);
  await drain(gone);
  const view = await panelView(d, ISSUE);
  assert.equal(view.status === 'READY' ? view.lastFailure : view.status, 'source_unavailable');
  assert.equal(await d.store.getCapsule(ISSUE), null);

  // The export failing mid-run is the same, not an "internal error".
  const flaky = await liveSource(fakeExport({ '/reprobase/v1/run': err('HTTP 502') }));
  assert.ok(flaky.ok);
  const f = deps(flaky.value);
  await linkTenant(f, ISSUE, BUG1, AGENT);
  await startReproduce(f, ISSUE, AGENT);
  await drain(f);
  const flakyView = await panelView(f, ISSUE);
  assert.equal(flakyView.status === 'READY' ? flakyView.lastFailure : flakyView.status, 'source_unavailable');
});
