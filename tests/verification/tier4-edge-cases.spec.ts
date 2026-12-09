/** Tier 4. Sizes, time, and everything happening at once. */
import { createHash } from 'node:crypto';
import { MAX_PETITION_CHARS, analysisKeyString, stableJson, type CommitSha } from '@ripple/contracts';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { MAX_DOCUMENT_CHARS, MAX_PETITION_LINES, sanitise } from '../../apps/brain/src/mcp/petition.ts';
import { ROSTER_ESTIMATE_MAX_AGE_MS } from '../../apps/brain/src/mcp/tools.ts';
import { space } from '../../apps/brain/src/testing/fakes.ts';
import { runAnalysisJob } from '../../apps/brain/src/worker.ts';
import { handlePullRequestEvent } from '../../apps/gate/src/pr-hook.ts';
import { TEST_PR } from '../../apps/gate/src/testing/fakes.ts';
import { GATE_STORAGE, PENDING_STALE_MS, SLOW_RETRY_MS, type PrPointer } from '../../apps/gate/src/types.ts';
import { toMergeCheckResponse, type MergeCheckOutcome } from '../../apps/gate/src/merge-check.ts';
import { prEvent } from '../wiring.ts';
import { FakeKvs, Scheduler } from './fake-kvs.ts';
import { BILLING_DEV, BILLING_LEAD, BILLING_TEAM, PORTAL_LEAD, TOKEN_PAYLOAD_DIFF, USER_U, adfNodes, adfText, knownGap, keyFor, must, sha, signedWorld, world, type AdfNode, type World } from './harness.ts';

const forge = vi.hoisted((): { kvs: FakeKvs | null } => ({ kvs: null }));
vi.mock('@forge/kvs', () => ({ kvs: { get: (key: string) => must(forge.kvs).get(key), set: (key: string, value: unknown, options?: object) => must(forge.kvs).set(key, value, options) } }));
const { store: forgeStore } = await import('../../apps/gate/src/forge/store.ts');

const DAY = 86_400_000;
const toMergeOutcome = (outcome: MergeCheckOutcome) => (toMergeCheckResponse(outcome).success ? 'MERGE_PERMITTED' : 'MERGE_BLOCKED');
const advance = (w: World, ms: number) => void (w.gate.clock.now = new Date(w.gate.clock.now.getTime() + ms));
afterEach(() => void vi.useRealTimers());

// ------------------------------------------------------------------------------------

describe('4.1 the 59-line guard of Jira comments', () => {
  const HASHES = ['sha256-of-schema', 'sha256-of-fixture', 'sha256-of-rollback'].map((name) => createHash('sha256').update(name).digest('hex'));
  const STEPS = ['STEP-1: read `tenant` when present', 'STEP-2: backfill before 2027-01-15', 'STEP-3: require `tenant` from 2027-01-31'];
  /** What matters most stands where a cut would hurt most: at the guard's edge, and at the very end. */
  function rationale(count: number): string {
    const lines = Array.from({ length: count }, (_, n) => (n % 7 === 3 ? '' : n % 5 === 0 ? `+ field${n}: string;` : `- line ${n}`));
    const at = [0, MAX_PETITION_LINES - 2, MAX_PETITION_LINES - 1, MAX_PETITION_LINES, count - 2, count - 1];
    [...HASHES, ...STEPS].forEach((text, index) => (lines[Math.min(at[index] ?? 0, count - 1)] = text));
    return ['```diff', ...lines, '```'].join('\n');
  }
  const words = (text: string) => text.split(/\s+/).filter((word) => word !== '');
  const petitioned = async (args: object) => {
    const w = await world();
    await w.push(sha('a'));
    const answer = await w.petition(args);
    return { w, answer, body: w.brain.comments.posted[0]?.body };
  };
  const paragraphWith = (body: AdfNode[], label: string) => must(body.find(({ type, content }) => type === 'paragraph' && content?.[0]?.text === label), label);

  test.each([100, 120, 150])('%d lines of markdown and diff: every hash and migration step arrives whole, in at most 59 full lines and one more', async (count) => {
    const text = rationale(count);
    expect(text.length, 'setup: within what the tool accepts').toBeLessThanOrEqual(MAX_PETITION_CHARS);
    const { answer, body } = await petitioned({ justification: text, migration_strategy: text });
    expect(answer.error, `must not be a payload error: ${JSON.stringify(answer.error)}`).toBeNull();
    const shown = adfText(body);
    for (const needle of [...HASHES, ...STEPS, sha('a')]) expect(shown, `lost: ${needle}`).toContain(needle);
    for (const label of ['Justification', 'Migration strategy']) {
      const { content = [] } = paragraphWith(adfNodes(body), label);
      expect(content.filter(({ type }) => type === 'hardBreak').length, 'one break after the label, 59 between 60 lines').toBe(MAX_PETITION_LINES);
      expect(words(content.slice(1).map((node) => node.text ?? '\n').join('')), 'not one word lost, none out of order').toEqual(words(text));
    }
    expect(JSON.stringify(body).length).toBeLessThanOrEqual(MAX_DOCUMENT_CHARS);
  });

  test('the first 59 lines stay as they were; only what follows is folded into line 60', () => {
    expect(MAX_PETITION_LINES).toBe(60);
    const lines = Array.from({ length: 200 }, (_, n) => `line ${n}`);
    const folded = sanitise(lines.join('\n')).split('\n');
    expect(folded).toHaveLength(60);
    expect(folded.slice(0, 59)).toEqual(lines.slice(0, 59));
    expect(folded[59]).toBe(lines.slice(59).join(' '));
  });

  test.each([58, 59, 60, 61, 62, 100, 1_000, 1_999])('boundary: %d lines lose nothing', (count) => {
    const raw = Array.from({ length: count }, (_, n) => String(n % 10)).join('\n');
    const lines = sanitise(raw).split('\n');
    expect(lines.length).toBe(Math.min(count, 60));
    expect(words(lines.join('\n'))).toEqual(words(raw));
  });

  test('no node is empty, however the text is broken: Jira rejects a document with an empty text node', async () => {
    const { answer, body } = await petitioned({ justification: `first real line of this text\r\n${'\n \n\t\r\n'.repeat(120)}last real line` });
    expect(answer.error).toBeNull();
    expect(adfNodes(body).filter(({ type, text }) => type === 'text' && (text === undefined || text === '')), 'empty text nodes').toEqual([]);
    expect(adfText(body)).toContain('last real line');
  });

  test.each([['backslashes', '\\'], ['quotes', '"'], ['three-byte letters', '漢'], ['emoji', '😀'], ['lines', 'x\n']])('the largest input of %s fits Jira\'s 32,767 characters, with the petition id and the commit in it', async (_what, unit) => {
    const text = unit.repeat(Math.floor(MAX_PETITION_CHARS / unit.length));
    const { w, answer, body } = await petitioned({ justification: text, migration_strategy: text, automated_test_evidence_url: `https://ci.example/${'p'.repeat(480)}` });
    expect(answer.error).toBeNull();
    expect(adfText(body)).toContain((answer.output as { petition_id: string }).petition_id);
    expect(adfText(body)).toContain(sha('a'));
    await w.push(sha('b'));
    const voided = must(w.brain.comments.replaced[0]).body;
    expect(JSON.stringify(voided).length, 'and still fits once the VOID panel is on top').toBeLessThanOrEqual(32_767);
    expect(adfText(voided)).toMatch(/^VOID/);
  });

  test.each([['one character over', 'x'.repeat(MAX_PETITION_CHARS + 1)], ['300 long lines', Array.from({ length: 300 }, (_, n) => `+ line ${n} ${'x'.repeat(40)}`).join('\n')]])('beyond the limit (%s) it is refused by name, whole: nothing is cut, posted or recorded', async (_what, justification) => {
    const { w, answer } = await petitioned({ justification });
    expect(answer.error).toEqual({ code: 'INVALID_INPUT', message: `justification: must be at most ${MAX_PETITION_CHARS} characters.`, retryable: false });
    expect([w.brain.comments.posted.length, w.brain.store.petitionWrites.length]).toEqual([0, 0]);
  });

  test('the audit entry\'s hash is of exactly what the reviewers were shown', async () => {
    const { w } = await petitioned({ justification: rationale(120) });
    const record = must([...w.brain.store.petitions.values()][0]);
    const expected = createHash('sha256').update(stableJson({ justification: record.justification, migrationStrategy: null, evidenceUrl: null })).digest('hex');
    expect(w.brain.store.audit.find(({ kind }) => kind === 'AGENT_PETITIONED')?.detail['contentHash']).toBe(expected);
    for (const line of record.justification.split('\n')) expect(adfText(w.brain.comments.posted[0]?.body)).toContain(line);
  });
});

// ------------------------------------------------------------------------------------

describe('4.2 rosters, and teams that change under way', () => {
  const revoke = (w: World) => w.brain.graph.members.set(BILLING_TEAM.teamAri, [BILLING_LEAD, USER_U]);

  test('setup is fair: before the revocation this person can sign', async () => {
    const w = await world();
    await w.push(sha('a'));
    expect(await w.sign(BILLING_DEV, 'BILLING')).toBeNull();
  });

  test('a new commit resolves the team afresh: who has left can neither sign nor is offered as a signer', async () => {
    const w = await world();
    await w.push(sha('a'));
    revoke(w);
    await w.push(sha('b'));
    expect(await w.sign(BILLING_DEV, 'BILLING')).toBe('NOT_ON_ROSTER');
    expect(JSON.stringify((await w.policies()).output)).not.toContain(BILLING_DEV.displayName);
    expect(await w.sign(BILLING_LEAD, 'BILLING'), 'control').toBeNull();
  });

  test('a team emptied, or a graph that cannot be read, lets nobody sign rather than the cached people', async () => {
    for (const desync of [(w: World) => void w.brain.graph.members.set(BILLING_TEAM.teamAri, []), (w: World) => void (w.brain.graph.failure = { kind: 'FAILED', message: 'HTTP 503' })]) {
      const w = await world();
      await w.push(sha('a'));
      expect(w.brain.store.rosterEstimates.get(space('BILLING'))?.members, 'setup: people are cached').toHaveLength(3);
      desync(w);
      await w.push(sha('b'));
      for (const who of [BILLING_LEAD, BILLING_DEV]) expect(await w.sign(who, 'BILLING'), who.displayName).toBe('UNVERIFIABLE_DOWNSTREAM_OWNER');
      expect((await w.check()).message).toContain('UNVERIFIABLE_DOWNSTREAM_OWNER');
    }
  });

  test('the 7-day cache feeds estimates only: live data first, then up to 7 days of cache, then nobody', async () => {
    expect(ROSTER_ESTIMATE_MAX_AGE_MS).toBe(7 * DAY);
    const w = await world();
    await w.push(sha('a'));
    const resolved = Date.parse(must(w.brain.store.rosterEstimates.get(space('BILLING'))).resolvedAt);
    const signersAt = async (age: number) => {
      w.gate.clock.now = new Date(resolved + age);
      return ((await w.simulate(TOKEN_PAYLOAD_DIFF)).output as { estimated_signers: string[] }).estimated_signers;
    };
    revoke(w);
    expect(await signersAt(1000), 'the graph answers, so the cache is not asked').not.toContain(BILLING_DEV.displayName);
    w.brain.graph.failure = { kind: 'FAILED', message: 'HTTP 503' };
    expect(await signersAt(7 * DAY - 1), 'a millisecond before expiry').toContain(BILLING_DEV.displayName);
    expect(await signersAt(7 * DAY), 'at expiry').toEqual([]);
    expect(await signersAt(29 * DAY), 'long after').toEqual([]);
  });

  test('a poisoned cache authorises nobody', async () => {
    const w = await world();
    w.brain.store.rosterEstimates.set(space('BILLING'), { v: 'v1', spaceKey: space('BILLING'), members: [PORTAL_LEAD], resolvedAt: w.gate.clock.now.toISOString() as never });
    await w.push(sha('a'));
    expect(await w.sign(PORTAL_LEAD, 'BILLING')).toBe('NOT_ON_ROSTER');
  });

  test('a fresh analysis replaces what is cached', async () => {
    const w = await world();
    await w.push(sha('a'));
    revoke(w);
    await w.push(sha('b'));
    expect(w.brain.store.rosterEstimates.get(space('BILLING'))?.members).toEqual([BILLING_LEAD, USER_U]);
  });

  test('RIPPLE-V3: whoever left the team after the analysis cannot sign the analysed commit, not even a moment later', async () => {
    const w = await world();
    await w.push(sha('a'));
    revoke(w);
    expect(await w.sign(BILLING_DEV, 'BILLING')).toBe('SIGNER_REVOKED');
    advance(w, 8 * DAY);
    expect(await w.sign(BILLING_DEV, 'BILLING')).toBe('SIGNER_REVOKED');
  });

  test('RIPPLE-V8: a signature stops counting the moment its signer leaves the team, and stays stopped', async () => {
    const w = await signedWorld();
    revoke(w);
    const now = await w.check();
    expect(await w.merge()).toBe('MERGE_BLOCKED');
    expect(now.message).toMatch(/^BLOCKED: SIGNER_REVOKED: Bea Billing \(BILLING\) signed off/);
    advance(w, 8 * DAY);
    expect(await w.merge(), 'eight days on').toBe('MERGE_BLOCKED');
  });

  test('RIPPLE-V3 at merge time: the live roster is asked at every check, not cached, so re-admission counts again', async () => {
    const w = await signedWorld();
    revoke(w);
    expect(await w.merge()).toBe('MERGE_BLOCKED');
    w.brain.graph.members.set(BILLING_TEAM.teamAri, [BILLING_LEAD, BILLING_DEV, USER_U]);
    expect(await w.merge(), 'back on the team, so the signature is backed again').toBe('MERGE_PERMITTED');
    expect(w.log.filter((line) => line === 'POST /v1/roster-check -> 200').length, 'one live check per passing evaluation').toBe(3);
  });

  test('a revoked signer does not taint the next commit: current owners sign it and it merges', async () => {
    const w = await signedWorld();
    revoke(w);
    expect(await w.merge()).toBe('MERGE_BLOCKED');
    await w.push(sha('b'));
    expect(await w.sign(BILLING_DEV, 'BILLING'), 'the new analysis no longer lists them').toBe('NOT_ON_ROSTER');
    expect(await w.sign(BILLING_LEAD, 'BILLING')).toBeNull();
    expect(await w.sign(PORTAL_LEAD, 'PORTAL')).toBeNull();
    expect(await w.merge()).toBe('MERGE_PERMITTED');
  });

  test('fail closed: a live roster that cannot be verified at merge time blocks a fully signed commit', async () => {
    const w = await signedWorld();
    w.brain.graph.failure = { kind: 'FAILED', message: 'HTTP 503' };
    const outcome = await w.check();
    expect(await w.merge()).toBe('MERGE_BLOCKED');
    expect(outcome.message).toMatch(/^BLOCKED: UNVERIFIABLE_DOWNSTREAM_OWNER: /);
    w.brain.graph.failure = null;
    expect(await w.merge(), 'and recovers once the graph answers').toBe('MERGE_PERMITTED');
  });

  test('fail closed: a space that is no longer visible at merge time blocks', async () => {
    const w = await signedWorld();
    w.brain.spaces.failure = { kind: 'UNAVAILABLE', message: 'HTTP 502' };
    expect(await w.merge()).toBe('MERGE_BLOCKED');
    expect((await w.check()).message).toMatch(/^BLOCKED: UNVERIFIABLE_DOWNSTREAM_OWNER: /);
  });

  test('fail closed: if Brain cannot be reached at merge time, a fully signed commit stays blocked', async () => {
    const w = await signedWorld();
    const rosterCheck = w.gateDeps.brain.rosterCheck;
    Object.assign(w.gateDeps.brain, { rosterCheck: async () => { throw new Error('connect ETIMEDOUT'); } });
    const outcome = await w.check();
    expect(toMergeOutcome(outcome)).toBe('MERGE_BLOCKED');
    expect(outcome.message).toMatch(/^BLOCKED: LIVE_ROSTER_UNAVAILABLE: .*connect ETIMEDOUT/);
    Object.assign(w.gateDeps.brain, { rosterCheck });
    expect(await w.merge()).toBe('MERGE_PERMITTED');
  });

  test('a commit still waiting on sign-off is blocked without asking the live roster', async () => {
    const w = await signedWorld();
    expect(w.log.filter((line) => line === 'POST /v1/roster-check -> 200').length).toBe(1);
    await w.push(sha('b'));
    expect(await w.merge()).toBe('MERGE_BLOCKED');
    expect(w.log.filter((line) => line === 'POST /v1/roster-check -> 200').length, 'a commit still waiting on sign-off is blocked without asking').toBe(1);
  });
});

// ------------------------------------------------------------------------------------

describe('4.3 five pushes at once', () => {
  const SHAS = ['1', '2', '3', '4', '5'].map(sha);
  const LAST = must(SHAS[4]);
  const SEEDS = Array.from({ length: 300 }, (_, seed) => seed);

  /** The real Forge storage adapter, with every storage and Bitbucket call taking its turn. */
  async function racing(seed: number) {
    const kvs = new FakeKvs();
    forge.kvs = kvs;
    const scheduler = new Scheduler(seed);
    kvs.turn = () => scheduler.turn();
    const w = await world();
    Object.assign(w.gateDeps, { store: forgeStore });
    const { bitbucket } = w.gate;
    const getPullRequest = bitbucket.getPullRequest.bind(bitbucket);
    bitbucket.getPullRequest = async (pr) => {
      await scheduler.turn();
      const answer = await getPullRequest(pr);
      await scheduler.turn();
      return answer;
    };
    const getDiff = bitbucket.getDiff.bind(bitbucket);
    bitbucket.getDiff = async () => {
      await scheduler.turn();
      return getDiff();
    };
    const pointer = () => kvs.read<PrPointer>(GATE_STORAGE.pointer(TEST_PR))?.headSha ?? null;
    return { w, kvs, scheduler, pointer };
  }

  /** All five events are delivered while the branch is still moving; then Brain works off what it was asked. */
  async function burst(seed: number) {
    const race = await racing(seed);
    const { w, scheduler } = race;
    const pushes = async () => {
      const events: Promise<unknown>[] = [];
      for (const head of SHAS) {
        w.gate.bitbucket.headSha = head;
        events.push(handlePullRequestEvent(w.gateDeps, prEvent));
        await scheduler.turn();
      }
      await Promise.all(events);
    };
    await scheduler.drive(pushes());
    const analysed: CommitSha[] = w.brain.queue.jobs.map(({ headSha }) => headSha);
    const jobs = w.brain.queue.jobs.splice(0);
    await scheduler.drive(Promise.all(jobs.map((job) => runAnalysisJob(w.brainDeps, job))));
    return { ...race, analysed, settled: race.pointer() };
  }

  async function converge({ w, scheduler }: Awaited<ReturnType<typeof burst>>) {
    scheduler.active = false;
    return w.check();
  }

  test(`converges on SHA_5 at the next check, over ${SEEDS.length} interleavings, and never permits a merge on the way`, async () => {
    const orders = new Set<string>();
    for (const seed of SEEDS) {
      const run = await burst(seed);
      orders.add(run.analysed.join());
      const outcome = await converge(run);
      expect(outcome.status, `seed ${seed}: nobody has signed anything`).toBe('FAILED');
      expect(run.pointer(), `seed ${seed}: after a check the pointer must name the live head`).toBe(LAST);
      for (const prefix of ['gate:', 'dest:']) {
        const names = run.kvs.keys(prefix);
        expect(names.every((name) => SHAS.some((head) => name === `${prefix}${analysisKeyString(keyFor(head))}`)), `seed ${seed}: ${prefix} keys are per commit`).toBe(true);
      }
    }
    expect(orders.size, 'setup: the seeds must really produce different orders').toBeGreaterThan(20);
  });

  test('from any interleaving, the two signatures on SHA_5 open the gate, and one on an older SHA never does', async () => {
    for (const seed of SEEDS.slice(0, 120)) {
      const run = await burst(seed);
      const { w } = run;
      // Before anything has put it right: whoever is quick signs whatever commit Gate goes by.
      run.scheduler.active = false;
      if (run.settled !== null && run.settled !== LAST) {
        await w.sign(BILLING_DEV, 'BILLING', run.settled);
        await w.sign(PORTAL_LEAD, 'PORTAL', run.settled);
      }
      expect((await w.check()).status, `seed ${seed}: signatures on ${run.settled?.[0]} may not release ${LAST[0]}`).toBe('FAILED');
      // Whatever was lost in the race is asked for again once it is stale.
      advance(w, PENDING_STALE_MS + SLOW_RETRY_MS);
      await w.check();
      for (const job of w.brain.queue.jobs.splice(0)) await runAnalysisJob(w.brainDeps, job);
      await w.signEverything();
      expect(await w.merge(), `seed ${seed}: the final head must not be stuck`).toBe('MERGE_PERMITTED');
    }
  });

  test('each commit is analysed at most once, however many events see it', async () => {
    for (const seed of SEEDS) {
      const { analysed } = await burst(seed);
      expect(new Set(analysed).size, `seed ${seed}: ${analysed.map((head) => head[0]).join()}`).toBe(analysed.length);
    }
    for (const seed of SEEDS.slice(0, 100)) {
      const { w, scheduler } = await racing(seed);
      await scheduler.drive(Promise.all(Array.from({ length: 5 }, () => handlePullRequestEvent(w.gateDeps, prEvent))));
      expect(w.brain.queue.jobs, `seed ${seed}: five deliveries of one event`).toHaveLength(1);
    }
  });

  test('no lock is leaked: every claim names one commit, carries an expiry, and is gone after it', async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-12-01T10:00:00Z') });
    for (const seed of SEEDS.slice(0, 60)) {
      const { kvs } = await burst(seed);
      const claims = kvs.keys('claim:');
      expect(claims.length, 'setup: there are claims to look at').toBeGreaterThan(0);
      expect(claims.every((name) => SHAS.some((head) => name.startsWith(`claim:${analysisKeyString(keyFor(head))}:`))), `seed ${seed}: no claim on the pull request as a whole`).toBe(true);
      expect(kvs.expiring('claim:'), `seed ${seed}: a claim without an expiry would be a leak`).not.toContain(null);
      vi.setSystemTime(Date.now() + 2 * PENDING_STALE_MS);
      expect(kvs.keys('claim:'), `seed ${seed}: claims left after their lifetime`).toEqual([]);
    }
  });

  test('a claimant that dies holding the claim does not wedge the commit', async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-12-01T10:00:00Z') });
    const { w, scheduler } = await racing(1);
    scheduler.active = false;
    expect(await forgeStore.claimDispatch(keyFor(w.gate.bitbucket.headSha), 1), 'the claimant takes it, and dies').toBe(true);
    expect((await w.check()).state, 'blocked meanwhile').toBe('ANALYSIS_PENDING');
    expect(w.brain.queue.jobs).toHaveLength(0);
    vi.setSystemTime(Date.now() + 2 * PENDING_STALE_MS);
    await w.check();
    expect(w.brain.queue.jobs, 'taken over').toHaveLength(1);
  });

  test('when Brain\'s answer is lost, the next attempt has a claim of its own', async () => {
    const { w, scheduler } = await racing(2);
    scheduler.active = false;
    const { brain } = w.gateDeps;
    Object.assign(w.gateDeps, { brain: { ...brain, analyze: async () => { throw new Error('invocation killed'); } } });
    await expect(w.check()).rejects.toThrow('invocation killed');
    Object.assign(w.gateDeps, { brain });
    expect((await w.check()).state).toBe('ANALYSIS_PENDING');
    expect(w.brain.queue.jobs, 'not yet stale').toHaveLength(0);
    advance(w, PENDING_STALE_MS + 1);
    await w.check();
    expect(w.brain.queue.jobs).toHaveLength(1);
  });

  test('events that arrive late, twice and in reverse leave SHA_5 where it is', async () => {
    const { w, scheduler, pointer } = await racing(3);
    scheduler.active = false;
    for (const head of SHAS) await w.push(head);
    for (const old of [...SHAS].reverse()) await handlePullRequestEvent(w.gateDeps, { ...prEvent, pullrequest: { id: TEST_PR.prId, source: { commit: { hash: old } } } } as never);
    expect(pointer(), 'what an event says about the commit is never believed').toBe(LAST);
  });

  test('a caller still holding an old read cannot point the pull request back once SHA_5 is known', async () => {
    const { w, scheduler, pointer } = await racing(4);
    scheduler.active = false;
    await w.push(LAST);
    const { bitbucket } = w.gate;
    const live = bitbucket.getPullRequest.bind(bitbucket);
    let reads = 0;
    bitbucket.getPullRequest = async (pr) => {
      bitbucket.headSha = (reads += 1) === 1 ? must(SHAS[0]) : LAST;
      return live(pr);
    };
    await handlePullRequestEvent(w.gateDeps, prEvent);
    expect(reads, 'setup: the first answer was the old one, and it was doubted').toBeGreaterThan(1);
    expect(pointer()).toBe(LAST);
    expect(w.gateDeps.store === forgeStore && (await forgeStore.getRecord(keyFor(must(SHAS[0])))), 'and the old commit was not evaluated').toBeNull();
  });

  knownGap('RIPPLE-V7', 'once all five events are handled, the pointer names SHA_5 without another event or check (its update is read-then-write)', async () => {
    const strays: number[] = [];
    for (const seed of SEEDS) if ((await burst(seed)).settled !== LAST) strays.push(seed);
    console.log(`pointer left on an older commit in ${strays.length} of ${SEEDS.length} interleavings, first seed ${strays[0]}`);
    return strays.length === 0;
  });
});
