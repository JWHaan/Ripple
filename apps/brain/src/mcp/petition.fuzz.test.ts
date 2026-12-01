/**
 * Whole lives of petitions, at random: agents of several people petition several spaces while the head
 * moves back and forth, workers run late and twice, people open cards and sign, storage, Gate and Jira
 * fail before or after doing what they were asked, and calls die at any step. Then everything works
 * again, the cards are opened, and what is left is compared with what may be left.
 *
 * Every step of every call takes its turn in an order the seed decides. More seeds than run by default:
 * FUZZ_SEEDS=100000 FUZZ_FROM=1 node --test apps/brain/src/mcp/petition.fuzz.test.ts
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { BRAIN_ROUTES, analysisKeyString, analyzeRequestSchema, decodeJson, err, ok, parseCommitSha, signRequest, type AnalysisKey, type CommitSha, type Decision, type RosterMember, type SpaceKey } from '@ripple/contracts';
import { fixtureText } from '@ripple/contracts/fixtures';
import { approveConsent, consentView } from '../consent.ts';
import { recordSignoff } from '../decisions.ts';
import type { BrainDeps } from '../ports.ts';
import { handleBrainRequest } from '../router.ts';
import { APP_LEAD, MIA, MO, TEST_KEY, brainHarness, person, space } from '../testing/fakes.ts';
import { BRAIN_STORAGE, type AdfDocument, type PetitionRecord } from '../types.ts';
import { runAnalysisJob } from '../worker.ts';
import type { AgentPrincipal } from './ports.ts';
import { toolRunner } from './tools.ts';

function must<T>(value: T | null | undefined): T {
  assert.ok(value !== null && value !== undefined);
  return value;
}

function randomBy(seed: number): () => number {
  let state = Math.imul(seed, 2_654_435_761) >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), state | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}

const REPO = 'acme/auth-service';
const SPACES = [space('MPLAT'), space('MOB')];
const COMMITS = ['a', 'b', 'c'].map((letter) => must(parseCommitSha(letter.repeat(40))));
const PEOPLE = [person('712020:sam', 'Sam'), person('712020:olga', 'Olga'), MO, person('712020:app-dev', 'Avi Dev')];
const REQUEST = (() => {
  const decoded = decodeJson(analyzeRequestSchema, fixtureText('analyze-request'));
  assert.ok(decoded.ok);
  return decoded.value;
})();
const keyOf = (headSha: CommitSha): AnalysisKey => ({ ...REQUEST.key, headSha });

interface Node {
  readonly type: string;
  readonly text?: string;
  readonly attrs?: { readonly id?: string; readonly panelType?: string };
  readonly marks?: readonly { readonly type: string }[];
  readonly content?: readonly Node[];
}
const nodesOf = (node: Node): Node[] => [node, ...(node.content ?? []).flatMap(nodesOf)];

/** What a reader of the comment is told. */
function read(body: AdfDocument) {
  const all = nodesOf(body as unknown as Node);
  const [, id, attempt] = must(all.map((node) => /^Petition (\S+), attempt (\d+)$/.exec(node.text ?? '')).find((match) => match !== null));
  return {
    isVoid: all.some((node) => node.attrs?.panelType === 'warning'),
    id: must(id),
    attempt: Number(attempt),
    headSha: must(all.find((node) => node.marks?.[0]?.type === 'code')?.text),
    onBehalfOf: must(all.find((node) => node.type === 'mention')?.attrs?.id),
    words: all.map((node) => node.text ?? '').join(' '),
  };
}

interface Call {
  readonly started: number;
  /** Forge ends it then. */
  readonly limit: number;
  /** A slow one gets its turn less often. */
  readonly weight: number;
  dead: boolean;
}

/** What is wrong once everything has come to rest; empty = nothing. */
async function live(seed: number, { faults, deaths }: { readonly faults: number; readonly deaths: number }): Promise<readonly string[]> {
  const random = randomBy(seed);
  const pick = <T>(list: readonly T[]): T => must(list[Math.floor(random() * list.length)]);
  const h = brainHarness();
  let troubled = true;
  const pass = (ms: number): void => {
    h.clock.now = new Date(h.clock.now.getTime() + ms);
  };
  const now = (): number => h.clock.now.getTime();

  // --- Gate: knows the head, and what was decided
  let head = must(COMMITS[0]);
  const known = new Set<CommitSha>([head]);
  const decided: Decision[] = [];
  const gate: BrainDeps['gate'] = {
    ...h.gate,
    pushVerdict: async (verdict) => ok({ v: 'v1', key: verdict.key, outcome: 'STORED' }),
    async pushDecision(decision) {
      if (decision.key.headSha !== head) return ok({ v: 'v1', key: decision.key, outcome: 'STALE_SHA' });
      decided.push(decision);
      return ok({ v: 'v1', key: decision.key, outcome: 'APPLIED', state: 'SIGNOFF_REQUIRED' });
    },
    status: async ({ key }) => (known.has(key.headSha) ? ok({ v: 'v1', key, current: key.headSha === head, head, state: 'SIGNOFF_REQUIRED', signed: [] }) : err({ kind: 'UNREACHABLE', message: 'HTTP 404' })),
    async inspect() {
      const key = keyOf(head);
      const verdict = h.store.finished.get(analysisKeyString(key))?.verdict ?? null;
      return ok({ v: 'v1', outcome: 'FOUND', key, fullName: REPO, serviceSpace: space('PLAT'), mainSpaces: REQUEST.service.downstream, state: verdict === null ? 'ANALYSIS_PENDING' : 'SIGNOFF_REQUIRED', check: { status: 'FAILED', message: 'x' }, intact: true, verdict, signed: [] });
    },
    owner: async () => ok({ v: 'v1', outcome: 'FOUND', fullName: REPO, serviceSpace: space('PLAT') }),
    simulate: async () => err({ kind: 'UNREACHABLE', message: 'x' }),
    ping: async () => err({ kind: 'UNREACHABLE', message: 'x' }),
    unpair: async () => err({ kind: 'UNREACHABLE', message: 'x' }),
  };

  // --- turns, faults and deaths
  let waiting: { readonly call: Call; readonly go: () => void }[] = [];
  let running = 0;
  const delayed: { readonly at: number; readonly run: () => void }[] = [];
  const stepped = <T extends object>(call: Call, target: T, kind: 'storage' | 'gate' | 'jira'): T =>
    new Proxy(target, {
      get(object, name) {
        const member: unknown = Reflect.get(object, name);
        if (typeof member !== 'function') return member;
        return async (...args: unknown[]): Promise<unknown> => {
          await new Promise<void>((go) => waiting.push({ call, go }));
          const fails = troubled && random() < faults;
          const afterwards = random() < 0.5;
          const failure = (): unknown => {
            if (kind === 'storage') throw new Error('storage');
            return err({ kind: kind === 'gate' ? 'UNREACHABLE' : 'FAILED', message: 'x' });
          };
          if (fails && !afterwards) return failure();
          if (fails && name === 'post' && random() < 0.5) {
            // Answered with an error, and done all the same, later.
            delayed.push({ at: now() + random() * 30_000, run: () => void Reflect.apply(member, object, args) });
            return failure();
          }
          const answer: unknown = await Reflect.apply(member, object, args);
          return fails ? failure() : answer;
        };
      },
    });
  const spawn = (limit: number, run: (deps: BrainDeps) => Promise<unknown>): void => {
    const call: Call = { started: now(), limit, weight: random() < 0.3 ? 0.1 : 1, dead: false };
    running += 1;
    const { store, comments, consentTasks } = h;
    const deps = { ...h.deps, store: stepped(call, store, 'storage'), gate: stepped(call, gate, 'gate'), comments: stepped(call, comments, 'jira'), consentTasks: stepped(call, consentTasks, 'jira') };
    const end = (): void => void (running -= 1);
    run(deps).then(end, end);
  };
  const turn = async (): Promise<void> => {
    await new Promise((resolve) => setImmediate(resolve));
    for (const late of delayed.filter(({ at }) => at <= now())) {
      late.run();
      delayed.splice(delayed.indexOf(late), 1);
    }
    waiting = waiting.filter(({ call }) => {
      if (!call.dead && (now() - call.started > call.limit || (troubled && random() < deaths))) {
        call.dead = true;
        running -= 1;
      }
      return !call.dead;
    });
    let at = random() * waiting.reduce((sum, { call }) => sum + call.weight, 0);
    let index = 0;
    while (index < waiting.length - 1 && (at -= waiting[index]?.call.weight ?? 0) > 0) index += 1;
    waiting.splice(index, 1)[0]?.go();
  };

  // --- what people, agents and Forge do
  const analyse = async (headSha: CommitSha): Promise<void> => {
    const body = JSON.stringify({ ...REQUEST, key: keyOf(headSha) });
    const headers = signRequest({ method: 'POST', path: BRAIN_ROUTES.analyze, body }, TEST_KEY, now());
    await handleBrainRequest(h.deps, { method: 'POST', userPath: BRAIN_ROUTES.analyze, headers, body });
  };
  const agentOf = (who: RosterMember): AgentPrincipal => ({ kind: 'TOKEN', agent: `${who.displayName}'s agent`, onBehalfOf: who.accountId, credential: 'token 0123', repositories: [REPO], maySeeSpace: async () => ok(true), mayAccess: async () => ok(true) });
  const callers = new Set<string>();
  let words = 0;
  const petition = (deps: BrainDeps, who: RosterMember, spaceKey: SpaceKey) => {
    callers.add(who.accountId);
    words += 1;
    return toolRunner(deps)(agentOf(who), 'ripple_petition_consent', { pr_id: `${REPO}#7`, downstream_space: spaceKey, justification: `Justification number ${words}, long enough to be accepted.` });
  };
  const cardOf = (spaceKey: SpaceKey) => [...h.store.consentTasks.values()].find((task) => task.spaceKey === spaceKey)?.issueKey ?? null;
  const open = async (deps: BrainDeps, spaceKey: SpaceKey): Promise<void> => void (await consentView(deps, cardOf(spaceKey), MIA.accountId));
  await analyse(head);
  await runAnalysisJob({ ...h.deps, gate }, keyOf(head));

  for (let event = 0; event < 400; event += 1) {
    pass(Math.floor(random() * (random() < 0.02 ? 150_000 : random() < 0.2 ? 2500 : 150)));
    const what = random();
    if (what < 0.06 && running < 6) {
      const [who, spaceKey] = [pick(PEOPLE), pick(SPACES)];
      spawn(55_000, (deps) => petition(deps, who, spaceKey));
    } else if (what >= 0.06 && what < 0.075) {
      head = pick(COMMITS);
      if (!known.has(head) || random() < 0.2) {
        known.add(head);
        await analyse(head);
      }
      const key = keyOf(head);
      spawn(300_000, (deps) => runAnalysisJob(deps, key));
    } else if (what >= 0.075 && what < 0.083) {
      const key = keyOf(pick([...known]));
      spawn(300_000, (deps) => runAnalysisJob(deps, key));
    } else if (what >= 0.083 && what < 0.11) {
      const spaceKey = pick(SPACES);
      spawn(25_000, (deps) => open(deps, spaceKey));
    } else if (what >= 0.11 && what < 0.113) {
      const [who, spaceKey, key] = [pick([MO, MIA, APP_LEAD, must(PEOPLE[3])]), pick(SPACES), keyOf(head)];
      spawn(25_000, (deps) => recordSignoff(deps, key, spaceKey, who.accountId));
    } else if (what >= 0.113 && what < 0.116) {
      const last = h.comments.posted.at(-1);
      if (last !== undefined) h.comments.deleted.add(last.commentId);
    } else {
      await turn();
    }
  }
  for (troubled of [true, false]) {
    for (let step = 0; step < 4000 && waiting.length > 0; step += 1) {
      pass(20);
      await turn();
    }
  }
  pass(10 * 60_000);
  for (const late of delayed.splice(0)) late.run();
  pass(10 * 60_000);

  // --- everything works again
  const deps = { ...h.deps, gate };
  await analyse(head);
  await runAnalysisJob(deps, keyOf(head));
  for (let opened = 0; opened < 2; opened += 1) {
    for (const spaceKey of SPACES) await open(deps, spaceKey);
    pass(10 * 60_000);
  }

  const wrong = new Set<string>();
  const records = (): PetitionRecord[] => [...h.store.petitions.values()];
  const isVoid = (record: PetitionRecord): boolean => h.store.claims.has(BRAIN_STORAGE.petitionVoid(record.key, record.spaceKey, record.attempt));
  const bodiesOf = (commentId: string, first: AdfDocument): AdfDocument[] => [first, ...h.comments.replaced.filter((edit) => edit.commentId === commentId).map((edit) => edit.body)];
  const inspectAll = (when: string): void => {
    const standing = new Map<string, number>();
    for (const { commentId, body } of h.comments.posted) {
      if (h.comments.deleted.has(commentId)) continue;
      for (const said of bodiesOf(commentId, body).map(read)) {
        const entry = h.store.audit.find(({ kind, detail }) => kind === 'AGENT_PETITIONED' && detail['petitionId'] === said.id && detail['attempt'] === said.attempt && detail['onBehalfOf'] === said.onBehalfOf);
        if (entry === undefined) wrong.add(`${when}: a comment that is not on record`);
        if (!(h.store.sponsors.get(said.headSha) ?? []).some((who) => who === said.onBehalfOf)) wrong.add(`${when}: somebody is named who is not barred`);
        const record = records().find((candidate) => candidate.id === said.id && candidate.attempt === said.attempt);
        if (record === undefined || !said.words.includes(record.justification) || record.onBehalfOf !== said.onBehalfOf) wrong.add(`${when}: a comment in other words or another name than its record`);
      }
      const shown = read(must(bodiesOf(commentId, body).at(-1)));
      const record = records().find((candidate) => candidate.id === shown.id && candidate.attempt === shown.attempt);
      if (!shown.isVoid) {
        standing.set(shown.id, (standing.get(shown.id) ?? 0) + 1);
        if (shown.headSha !== head) wrong.add(`${when}: a standing comment for an old commit`);
        if (record !== undefined && isVoid(record)) wrong.add(`${when}: a standing comment for a void petition`);
      } else if (record !== undefined && record.state === 'POSTED' && !isVoid(record)) {
        wrong.add(`${when}: a standing petition whose comment says VOID`);
      }
    }
    if ([...standing.values()].some((count) => count > 1)) wrong.add(`${when}: two standing comments for one commit and space`);
    for (const record of records()) {
      const asked = ['POSTING', 'POSTED', 'FAILED'].includes(record.state);
      if (asked && record.key.headSha !== head && !h.store.claims.has(BRAIN_STORAGE.petitionSettled(record.key, record.spaceKey, record.attempt))) wrong.add(`${when}: a petition for an old commit that never ended`);
      const ended = h.store.audit.some(({ kind, detail }) => kind === 'AGENT_PETITION_VOIDED' && detail['petitionId'] === record.id && detail['attempt'] === record.attempt);
      if (isVoid(record) !== ended) wrong.add(`${when}: the audit log and the petition disagree on whether it ended`);
    }
    for (const barred of h.store.sponsors.values()) if (barred.some((who) => !callers.has(who))) wrong.add(`${when}: somebody is barred without a call of their own agent`);
    if (h.store.finished.has(analysisKeyString(keyOf(head)))) for (const card of h.store.consents.values()) if (card.key.headSha !== head) wrong.add(`${when}: a card that does not show the head`);
  };
  inspectAll('at rest');

  if (h.store.finished.has(analysisKeyString(keyOf(head)))) {
    for (const spaceKey of SPACES) {
      const outcome = await petition(deps, person('712020:fresh', 'Fresh'), spaceKey);
      if (!outcome.ok && outcome.error.code !== 'ALREADY_PETITIONED') wrong.add(`a petition that can never be made: ${outcome.error.code}`);
    }
    inspectAll('after one more');
    // MIA's agent never asks for anything, so whatever happened they can still sign.
    const card = cardOf(must(SPACES[0]));
    if (card !== null && !(await approveConsent(deps, card, MIA.accountId, head)).ok) wrong.add('an owner who cannot sign');
  }
  // Nobody is both asked for and counted.
  for (const decision of decided) {
    const signer = decision.type === 'SIGNOFF' ? decision.signer.accountId : null;
    if (h.store.audit.some(({ kind, detail }) => kind === 'AGENT_PETITIONED' && detail['headSha'] === decision.key.headSha && detail['onBehalfOf'] === signer)) wrong.add('somebody both asked for and counted');
  }
  return [...wrong];
}

test('whatever happens to petitions, and in whatever order, what is left is what may be left', async (t) => {
  for (const method of ['log', 'warn', 'error'] as const) t.mock.method(console, method, () => {});
  const from = Number(process.env['FUZZ_FROM'] ?? 1);
  const seeds = Number(process.env['FUZZ_SEEDS'] ?? 240);
  const found = new Map<string, number[]>();
  const troubles = [{ faults: 0.03, deaths: 0.004 }, { faults: 0.02, deaths: 0.001 }, { faults: 0.1, deaths: 0.01 }, { faults: 0, deaths: 0 }];
  for (let seed = from; seed < from + seeds; seed += 1) {
    for (const what of await live(seed, must(troubles[seed % troubles.length]))) found.set(what, [...(found.get(what) ?? []), seed]);
  }
  assert.deepEqual([...found].map(([what, at]) => `${what}: ${at.length} of ${seeds}, e.g. seeds ${at.slice(0, 5).join()}`), []);
});
