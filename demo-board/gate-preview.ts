import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { parseCommitSha, type CommitSha, type RosterMember } from '@ripple/contracts';
import { person, space, team } from '../apps/brain/src/testing/fakes.ts';
import { runAnalysisJob } from '../apps/brain/src/worker.ts';
import { evaluateMergeCheck, toMergeCheckResponse } from '../apps/gate/src/merge-check.ts';
import { acceptRisk, getPanelView, submitSignoff } from '../apps/gate/src/panel.ts';
import { TEST_PR } from '../apps/gate/src/testing/fakes.ts';
import { checkEvent, wire } from '../tests/wiring.ts';

const FILE = 'pay/src/idempotency.ts';
const YML = `service:
  id: ledgerly-pay
  jiraSpaceKey: PAY
downstream:
  - { space: BILLING, paths: ['${FILE}'] }
  - { space: PORTAL, paths: ['${FILE}'] }
`;
const diff = (added: string[]) => [`diff --git a/${FILE} b/${FILE}`, `--- a/${FILE}`, `+++ b/${FILE}`, '@@ -12,3 +12,4 @@', ' export function paymentKey(invoice: Invoice): string {', '-  return `${invoice.id}:${Date.now()}`;', ...added.map((l) => `+${l}`), ' }', ''].join('\n');

/** Jamie and Alex are the two engineers of the Demo Lab: Jamie writes the fix, Alex leads Pay. */
export const JAMIE = person('712020:jamie', 'Jamie (Pay dev)');
export const ALEX = person('712020:alex', 'Alex (Pay lead)');
export const BEA = person('712020:bea', 'Bea (Billing)');
export const BO = person('712020:bo', 'Bo (Billing lead)');
export const PIA = person('712020:pia', 'Pia (Portal lead)');
const BILLING_TEAM = team('billing', 'Billing');

const w = wire();
const { gate, brain, gateDeps, brainDeps } = w;
// The shared test clock starts on 26 Nov; the board is shown in the 20 Dec video, so start it on 18 Dec.
gate.clock.now = new Date('2026-12-18T10:00:00.000Z');
gate.bitbucket.files.set('ripple.yml', YML);
gate.bitbucket.diff = diff(['  return `${invoice.id}:${invoice.attempt}`;']);
gate.bitbucket.authorAccountId = JAMIE.accountId;

// --- the ticket from the Demo Lab --------------------------------------------------------------
// The board shows Jamie's fix for the "Charged twice" ticket filed in the Demo Lab
// (npm run demo:preview). Until one is filed there, the board waits for it.

const DEMO_LAB = `http://localhost:${Number(process.env['DEMO_LAB_PORT'] ?? process.env['PORT'] ?? 5173)}`;
interface LabTicket { readonly issueKey: string; readonly bug: string | null; readonly title: string; readonly shipped: boolean; readonly reproduced: boolean }
interface BoardTicket { readonly issueKey: string; readonly title: string; readonly branch: string; readonly shipped: boolean }
type LabState = { readonly reachable: boolean; readonly ticket: BoardTicket | null; readonly others: number };

async function labState(): Promise<LabState> {
  try {
    const r = await fetch(`${DEMO_LAB}/v1/demo/board`, { headers: { Authorization: 'Bearer rpb_preview' } });
    if (!r.ok) return { reachable: false, ticket: null, others: 0 };
    const { tickets } = (await r.json()) as { tickets: LabTicket[] };
    // Newest first. The diff on this board is the Charged twice fix (PAY-1), so it follows that
    // ticket: the newest one that was reproduced (the one Jamie is fixing), else the newest filed.
    const charged = tickets.filter((x) => x.bug === 'PAY-1');
    const t = charged.find((x) => x.reproduced) ?? charged[0];
    const ticket = t === undefined ? null : { issueKey: t.issueKey, title: `${t.issueKey}: one idempotency key per payment (fixes ${t.title})`, branch: `fix/${t.issueKey}-charged-twice`, shipped: t.shipped };
    return { reachable: true, ticket, others: tickets.length - charged.length };
  } catch {
    return { reachable: false, ticket: null, others: 0 };
  }
}
let current: LabState = { reachable: false, ticket: null, others: 0 };

const base = gate.bitbucket.getPullRequest.bind(gate.bitbucket);
gate.bitbucket.getPullRequest = async (pr) => {
  const r = await base(pr);
  const t = current.ticket;
  return r.ok ? { ...r, value: { ...r.value, authorDisplayName: JAMIE.displayName, descriptor: { ...r.value.descriptor, title: t?.title ?? 'Fix for Charged twice', sourceBranch: t?.branch ?? 'fix/charged-twice', destinationBranch: 'main' } } } : r;
};
brain.spaces.add('PAY', 'Ledgerly Pay', ALEX).add('BILLING', 'Billing', BO).add('PORTAL', 'Customer Portal', PIA);
brain.graph.spaceTeams.set(space('BILLING'), [BILLING_TEAM]);
brain.graph.members.set(BILLING_TEAM.teamAri, [BO, BEA]);
brain.graph.spaceTeams.set(space('PORTAL'), [team('portal', 'Portal')]);
brain.graph.members.set(team('portal', 'Portal').teamAri, [PIA]);

// Every head is new: a sign-off is bound to its commit, so a head never seen before has none.
let heads = 0;
const nextSha = () => parseCommitSha(createHash('sha1').update(`ledgerly-pay fix ${++heads}`).digest('hex')) as CommitSha;
const FIRST_FIX = ['  return `${invoice.id}:${invoice.attempt}`;'];
async function push(head: CommitSha) {
  gate.bitbucket.headSha = head;
  await evaluateMergeCheck(gateDeps, checkEvent);
  for (const job of brain.queue.jobs.splice(0)) await runAnalysisJob(brainDeps, job);
  gate.clock.now = new Date(gate.clock.now.getTime() + 1000);
}
await push(nextSha());

/** A new ticket is a new pull request: a fresh head (no sign-offs yet) and the teams as they started. */
async function freshPullRequest() {
  brain.graph.members.set(BILLING_TEAM.teamAri, [BO, BEA]);
  gate.bitbucket.diff = diff(FIRST_FIX);
  await push(nextSha());
}

const json = (res: ServerResponse, body: unknown) => res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(body));
const read = (req: IncomingMessage) => new Promise<Record<string, unknown>>((ok) => { let s = ''; req.on('data', (c) => (s += c)); req.on('end', () => ok(s ? JSON.parse(s) : {})); });
const ctx = (as: string) => ({ pr: TEST_PR, viewer: as as RosterMember['accountId'] });
const PANEL = fileURLToPath(new URL('./panel', import.meta.url));

createServer(async (req, res) => {
  try {
    const url = new URL(req.url ?? '/', 'http://x');
    if (url.pathname === '/gate/invoke') {
      const b = await read(req);
      const as = String(b['as']);
      const m = String(b['method']);
      const out = m === 'getPanelView' ? await getPanelView(gateDeps, ctx(as)) : m === 'submitSignoff' ? await submitSignoff(gateDeps, ctx(as), b['payload']) : await acceptRisk(gateDeps, ctx(as), b['payload']);
      return json(res, out);
    }
    if (url.pathname === '/ctl/lab') {
      const before = current.ticket?.issueKey ?? null;
      current = await labState();
      const after = current.ticket?.issueKey ?? null;
      // Following another ticket (a video retake files SUP-2 after SUP-1 was signed) must not carry
      // SUP-1's signatures over: they were for a different fix.
      if (after !== before && before !== null && after !== null) await freshPullRequest();
      return json(res, { ...current, changed: after !== before, demoLab: `${DEMO_LAB}/demo-lab/` });
    }
    if (url.pathname === '/ctl/merge') {
      const o = await evaluateMergeCheck(gateDeps, checkEvent);
      return json(res, { ...toMergeCheckResponse(o), head: gate.bitbucket.headSha });
    }
    if (url.pathname === '/ctl/remove-bea') { brain.graph.members.set(BILLING_TEAM.teamAri, [BO]); return json(res, { ok: true }); }
    if (url.pathname === '/ctl/push') { gate.bitbucket.diff = diff(['  return `${invoice.id}:${invoice.attempt}`;', '  // keyed per attempt, not per click']); await push(nextSha()); return json(res, { ok: true }); }
    if (url.pathname.startsWith('/panel/')) {
      const rel = url.pathname.slice('/panel/'.length) || 'index.html';
      const type = rel.endsWith('.js') ? 'text/javascript' : rel.endsWith('.css') ? 'text/css' : 'text/html';
      return void res.writeHead(200, { 'content-type': type }).end(readFileSync(`${PANEL}/${rel}`));
    }
    if (url.pathname === '/board') return void res.writeHead(200, { 'content-type': 'text/html' }).end(readFileSync(new URL('./board.html', import.meta.url)));
    res.writeHead(404).end();
  } catch (e) { console.error(e); res.writeHead(500).end(String(e)); }
}).listen(5180, '127.0.0.1', () => console.log('gate preview on 5180'));
