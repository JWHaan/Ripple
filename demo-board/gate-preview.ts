import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { readFileSync } from 'node:fs';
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

export const UMA = person('712020:uma', 'Uma (Pay dev)');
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
gate.bitbucket.authorAccountId = UMA.accountId;
const base = gate.bitbucket.getPullRequest.bind(gate.bitbucket);
gate.bitbucket.getPullRequest = async (pr) => {
  const r = await base(pr);
  return r.ok ? { ...r, value: { ...r.value, authorDisplayName: UMA.displayName, descriptor: { ...r.value.descriptor, title: 'SUP-1: one idempotency key per payment (fixes Charged twice)', sourceBranch: 'fix/SUP-1-charged-twice', destinationBranch: 'main' } } } : r;
};
brain.spaces.add('PAY', 'Ledgerly Pay', UMA).add('BILLING', 'Billing', BO).add('PORTAL', 'Customer Portal', PIA);
brain.graph.spaceTeams.set(space('BILLING'), [BILLING_TEAM]);
brain.graph.members.set(BILLING_TEAM.teamAri, [BO, BEA]);
brain.graph.spaceTeams.set(space('PORTAL'), [team('portal', 'Portal')]);
brain.graph.members.set(team('portal', 'Portal').teamAri, [PIA]);

const sha = (d: string) => parseCommitSha(d.repeat(40)) as CommitSha;
async function push(head: CommitSha) {
  gate.bitbucket.headSha = head;
  await evaluateMergeCheck(gateDeps, checkEvent);
  for (const job of brain.queue.jobs.splice(0)) await runAnalysisJob(brainDeps, job);
  gate.clock.now = new Date(gate.clock.now.getTime() + 1000);
}
await push(sha('a'));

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
    if (url.pathname === '/ctl/merge') {
      const o = await evaluateMergeCheck(gateDeps, checkEvent);
      return json(res, { ...toMergeCheckResponse(o), head: gate.bitbucket.headSha });
    }
    if (url.pathname === '/ctl/remove-bea') { brain.graph.members.set(BILLING_TEAM.teamAri, [BO]); return json(res, { ok: true }); }
    if (url.pathname === '/ctl/push') { gate.bitbucket.diff = diff(['  return `${invoice.id}:${invoice.attempt}`;', '  // keyed per attempt, not per click']); await push(sha('b')); return json(res, { ok: true }); }
    if (url.pathname.startsWith('/panel/')) {
      const rel = url.pathname.slice('/panel/'.length) || 'index.html';
      const type = rel.endsWith('.js') ? 'text/javascript' : rel.endsWith('.css') ? 'text/css' : 'text/html';
      return void res.writeHead(200, { 'content-type': type }).end(readFileSync(`${PANEL}/${rel}`));
    }
    if (url.pathname === '/board') return void res.writeHead(200, { 'content-type': 'text/html' }).end(readFileSync(new URL('./board.html', import.meta.url)));
    res.writeHead(404).end();
  } catch (e) { console.error(e); res.writeHead(500).end(String(e)); }
}).listen(5180, '127.0.0.1', () => console.log('gate preview on 5180'));
