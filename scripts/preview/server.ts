/**
 * Local preview of the whole judge loop, without Forge or a Jira site: npm run demo:preview.
 *
 *   /demo-lab/          the Demo Lab page (Break the store, seeded issues, Tenant Builder)
 *   /issue/<KEY>        a stand-in for the Jira issue: its description and the Reprobase panel
 *   /v1/capsules/<id>   the capsule API `reprobase run` reads (token: rpb_preview)
 *   /v1/demo/...        what `npm run demo:fix` uses to find a ticket's capsule and ship its fix,
 *                       and what `npm run demo:board` reads to show the ticket filed here
 *
 * The pages are the real ones. Their resolver calls run the real Demo Lab and capsule logic,
 * with in-memory storage and a fake Jira with one project (SUP). Reproduce jobs run in this
 * process instead of a Forge queue. Nothing is sent anywhere.
 */
import { build } from 'esbuild';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { randomInt } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { ok, parseAccountId, parseJiraIssueKey, type AccountId } from '@ripple/contracts';
import { linkTenant, panelView, rerunCapsule, runCapsuleJob, startReproduce, type CapsuleDeps } from '../../apps/brain/src/capsules.ts';
import { builderView, demoCheckout, demoLabSource, demoStore, fileBug, labView, placeOrder, resetDemo, resetStore, runAndEscalate, seedDemo, shipFix, signInAs, storeView, surprise, type DemoLabDeps } from '../../apps/brain/src/demo-lab.ts';
import { fakeJira, memoryLab, memoryStore } from '../../apps/brain/src/testing/capsule-fakes.ts';

const root = fileURLToPath(new URL('../../', import.meta.url));
const out = `${root}apps/brain/dist/preview`;
const port = Number(process.env['PORT'] ?? 5173);
const viewer = parseAccountId('preview-judge') as AccountId;

// --- the app, in memory ------------------------------------------------------------------------

const jira = fakeJira([{ key: 'SUP', name: 'Support' }]);
const lab = memoryLab();
const store = demoStore();
let ids = 0;
const capsules: CapsuleDeps = {
  store: memoryStore(),
  queue: {
    enqueue: async (job) => {
      // A Forge queue runs the job in another invocation; here it runs a moment later.
      setTimeout(() => void runCapsuleJob(capsules, job.issueKey, job.jobId), 50);
      return ok(undefined);
    },
  },
  source: demoLabSource(lab, store),
  redactionKey: async () => 'preview-redaction-key-0123456789abcdef0123456789abcdef',
  newId: () => `job-${(ids += 1)}`,
  now: () => new Date(),
};
const previewJira = {
  ...jira,
  createIssue: async (issue: Parameters<typeof jira.createIssue>[0]) => {
    const created = await jira.createIssue(issue);
    return created.ok ? ok({ ...created.value, url: `/issue/${created.value.issueKey}` }) : created;
  },
};
/** The token `npm run demo:fix` hands the reprobase CLI. Only this local server accepts it. */
export const PREVIEW_TOKEN = 'rpb_preview';
const fixCommand = (issueKey: string): string => `npm run demo:fix -- ${issueKey}`;
const deps: DemoLabDeps = { capsules, lab, jira: previewJira, store, checkout: demoCheckout, fixCommand, mode: 'DEMO_LAB', random: () => randomInt(0, 2 ** 31) / 2 ** 31 };

type Handler = (payload: Record<string, unknown>, issue: string | null) => Promise<unknown>;
const issueKey = (issue: string | null) => (issue === null ? null : parseJiraIssueKey(issue));

const handlers: Record<string, Record<string, Handler>> = {
  'demo-lab': {
    getLab: () => labView(deps),
    seed: (p) => seedDemo(deps, String(p['projectKey'] ?? ''), viewer),
    reset: () => resetDemo(deps),
    builder: async (p) => builderView(p['state'] as never),
    surprise: async (p) => surprise(deps, p['bug'] as never),
    runScenario: (p) => runAndEscalate(deps, p['state'] as never, String(p['build']), String(p['projectKey'] ?? ''), viewer),
    fileBug: (p) => fileBug(deps, p['state'] as never, String(p['projectKey'] ?? ''), viewer),
    getStore: () => storeView(deps),
    placeOrder: (p) => placeOrder(deps, { customer: String(p['customer']), triggers: (p['triggers'] as string[]) ?? [], projectKey: String(p['projectKey'] ?? '') }, viewer),
    shipFix: (p) => shipFix(deps, String(p['issueKey'] ?? ''), 'page'),
    signInAs: (p) => signInAs(deps, String(p['engineer'] ?? '')),
    resetStore: () => resetStore(deps),
  },
  capsule: {
    getCapsule: async (_p, issue) => {
      // Here the hand-off command is the one that works on this machine: npm run demo:fix.
      const view = await panelView(capsules, issueKey(issue));
      const capsule = (view as { capsule?: { cliCommand?: string } | null }).capsule;
      if (issue !== null && capsule !== null && capsule !== undefined && typeof capsule.cliCommand === 'string') capsule.cliCommand = fixCommand(issue);
      return view;
    },
    linkTenant: (p, issue) => linkTenant(capsules, issueKey(issue), String(p['tenantId']), viewer),
    reproduce: (_p, issue) => startReproduce(capsules, issueKey(issue), viewer),
    rerun: (p, issue) => rerunCapsule(capsules, issueKey(issue), String(p['build'])),
  },
};

// --- pages -------------------------------------------------------------------------------------

for (const name of ['demo-lab', 'capsule']) {
  const dir = `${root}apps/brain/src/ui/${name}`;
  mkdirSync(`${out}/${name}`, { recursive: true });
  await build({
    entryPoints: [`${dir}/main.ts`, `${dir}/style.css`],
    outdir: `${out}/${name}`,
    bundle: true,
    platform: 'browser',
    format: 'esm',
    target: 'es2022',
    alias: { '@forge/bridge': `${root}scripts/preview/bridge.js` },
    loader: { '.svg': 'dataurl' },
    logLevel: 'warning',
  });
  writeFileSync(`${out}/${name}/index.html`, readFileSync(`${dir}/index.html`, 'utf8').replace('src="./main.ts"', 'src="./main.js"'));
}

function plain(node: unknown): string {
  if (node === null || typeof node !== 'object') return '';
  const n = node as { type?: string; text?: string; content?: unknown[] };
  const inner = (n.content ?? []).map(plain).join('');
  if (n.type === 'text') return n.text ?? '';
  if (n.type === 'paragraph' || n.type === 'heading') return `${inner}\n`;
  if (n.type === 'listItem') return `  • ${inner.trim()}\n`;
  return inner;
}

const escape = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

function issuePage(key: string): string {
  const index = Number(key.split('-')[1]) - 1;
  const issue = jira.created[index];
  const title = issue === undefined ? key : `${key} · ${issue.summary}`;
  const body = issue === undefined ? 'No such issue in this preview.' : plain(issue.description);
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>${escape(title)}</title>
<style>body{margin:0;font:14px/1.5 ui-sans-serif,system-ui,sans-serif;background:#f4f5f7;color:#172b4d}
header{background:#fff;border-bottom:1px solid #dfe1e6;padding:10px 24px;display:flex;gap:16px;align-items:center}
header a{color:#0c66e4}.grid{display:grid;grid-template-columns:minmax(0,1fr) minmax(0,560px);gap:20px;padding:20px 24px}
.desc{background:#fff;border:1px solid #dfe1e6;border-radius:8px;padding:16px 20px;white-space:pre-wrap}
iframe{width:100%;height:calc(100vh - 110px);border:1px solid #dfe1e6;border-radius:8px;background:#fff}
@media(max-width:900px){.grid{grid-template-columns:1fr}}</style></head><body>
<header><a href="/demo-lab/">← Demo Lab</a><span>Jira (local preview)</span></header>
<div class="grid"><section><h1 style="font-size:20px;margin:0 0 12px">${escape(title)}</h1><div class="desc">${escape(body)}</div></section>
<iframe title="Reprobase panel" src="/capsule/?issue=${encodeURIComponent(key)}"></iframe></div></body></html>`;
}

// --- server ------------------------------------------------------------------------------------

const TYPES: Record<string, string> = { html: 'text/html; charset=utf-8', js: 'text/javascript', css: 'text/css', svg: 'image/svg+xml' };

async function readJson(req: IncomingMessage): Promise<Record<string, unknown>> {
  let body = '';
  for await (const chunk of req) body += String(chunk);
  return JSON.parse(body || '{}') as Record<string, unknown>;
}

function json(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
  res.end(JSON.stringify(body));
}

/** The capsule API (what `reprobase run` reads) and the two calls `npm run demo:fix` makes. */
async function api(req: IncomingMessage, res: ServerResponse, path: string): Promise<void> {
  if (req.headers['authorization'] !== `Bearer ${PREVIEW_TOKEN}`) return json(res, 401, { v: 1, error: { code: 'UNAUTHORIZED', message: `Use the preview token ${PREVIEW_TOKEN}.` } });
  const capsuleId = /^\/v1\/capsules\/(cap_[0-9a-f]{16})$/.exec(path)?.[1];
  if (capsuleId !== undefined && req.method === 'GET') {
    const capsule = await capsules.store.findCapsule(capsuleId);
    return capsule === null ? json(res, 404, { v: 1, error: { code: 'NOT_FOUND', message: 'No such capsule.' } }) : json(res, 200, { v: 1, capsule });
  }
  const ticket = /^\/v1\/demo\/tickets\/([A-Z][A-Z0-9]*-\d+)$/.exec(path)?.[1];
  if (ticket !== undefined && req.method === 'GET') {
    const key = parseJiraIssueKey(ticket);
    const capsule = key === null ? null : await capsules.store.getCapsule(key);
    return json(res, 200, { issueKey: ticket, capsuleId: capsule?.id ?? null });
  }
  if (path === '/v1/demo/board' && req.method === 'GET') {
    // What the sign-off board (npm run demo:board) follows: who is signed in and the tickets filed here.
    const view = await storeView(deps);
    return json(res, 200, { signedInAs: view.signedInAs, tickets: view.tickets.map(({ issueKey, bug, title, shipped, capsuleId }) => ({ issueKey, bug, title, shipped, reproduced: capsuleId !== null })) });
  }
  if (path === '/v1/demo/ship' && req.method === 'POST') {
    const body = await readJson(req);
    const result = await shipFix(deps, String(body['issueKey'] ?? ''), 'terminal');
    return json(res, result.ok ? 200 : 409, { ok: result.ok, message: result.message, build: result.store?.live.build ?? null });
  }
  return json(res, 404, { v: 1, error: { code: 'NOT_FOUND', message: 'No such route.' } });
}

async function serve(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const url = new URL(req.url ?? '/', 'http://localhost');
  if (url.pathname.startsWith('/v1/')) return api(req, res, url.pathname.replace(/\/+$/, ''));
  if (req.method === 'POST' && url.pathname === '/invoke') {
    const call = await readJson(req);
    const handler = handlers[String(call['page'])]?.[String(call['method'])];
    if (handler === undefined) return void res.writeHead(404).end('{}');
    const result = await handler((call['payload'] as Record<string, unknown>) ?? {}, typeof call['issue'] === 'string' ? call['issue'] : null);
    res.writeHead(200, { 'content-type': 'application/json' });
    return void res.end(JSON.stringify(result ?? null));
  }
  if (url.pathname === '/') return void res.writeHead(302, { location: '/demo-lab/' }).end();
  const issue = /^\/issue\/([A-Z][A-Z0-9]*-\d+)$/.exec(url.pathname);
  if (issue !== null) return void res.writeHead(200, { 'content-type': TYPES['html'] }).end(issuePage(issue[1] ?? ''));
  const file = /^\/(demo-lab|capsule)\/([a-z]+\.(?:html|js|css))?$/.exec(url.pathname);
  if (file !== null) {
    const name = file[2] ?? 'index.html';
    res.writeHead(200, { 'content-type': TYPES[name.split('.').pop() ?? 'html'] ?? 'text/plain' });
    return void res.end(readFileSync(`${out}/${file[1]}/${name}`));
  }
  res.writeHead(404).end('not found');
}

createServer((req, res) => {
  serve(req, res).catch((cause: unknown) => {
    console.error(cause);
    if (!res.headersSent) res.writeHead(500).end('{}');
  });
}).listen(port, '127.0.0.1', () => console.log(`Reprobase preview: http://localhost:${port}/demo-lab/  (Ctrl+C to stop)`));
