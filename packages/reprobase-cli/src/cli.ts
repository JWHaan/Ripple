/**
 * The `reprobase` command.
 *
 *   reprobase run [cap_id ...] [--all] [--build NAME] [--adapter PATH] [--guard PATH]
 *                 [--endpoint URL] [--file PATH ...]
 *   reprobase pin <cap_id> [--title TEXT] [--endpoint URL] [--guard PATH]
 *
 * Environment: REPROBASE_TOKEN (a CLI token from Reprobase's Jira settings, `rpb_…`) and
 * REPROBASE_ENDPOINT (the capsule API URL shown next to it). In Pipelines, keep both in secured
 * repository variables.
 *
 * The adapter is an ES module whose default export (or `adapter` export) is a StateAdapter: the
 * same `run(state, scenario, build)` contract as docs/state-format.md, wired to the code at this
 * checkout.
 */
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { StateAdapter } from '@ripple/capsule';
import { DEFAULT_ADAPTER, DEFAULT_GUARD, exitCodeOf, humanLine, pinsOf, resultLine, runCapsules, withPin, type CapsuleSource, type Pin } from './run.ts';

const CAPSULE_ID = /^cap_[0-9a-f]{16}$/;

interface Args {
  readonly command: string;
  readonly ids: string[];
  readonly all: boolean;
  readonly build: string;
  readonly adapter: string;
  readonly guard: string;
  readonly endpoint: string | null;
  readonly files: string[];
  readonly title: string | null;
}

const USAGE = `usage:
  reprobase run [cap_id ...] [--all] [--build NAME] [--adapter PATH] [--guard PATH] [--endpoint URL] [--file PATH ...]
  reprobase pin <cap_id> [--title TEXT] [--endpoint URL] [--guard PATH]

  --all       run every capsule pinned in the guard file (${DEFAULT_GUARD})
  --build     the build the adapter runs (default: local, the code at this checkout)
  --adapter   ES module exporting a StateAdapter (default: ${DEFAULT_ADAPTER})
  --file      read a capsule from a JSON file instead of the API (repeatable)
  env         REPROBASE_TOKEN, REPROBASE_ENDPOINT`;

function parseArgs(argv: readonly string[]): Args {
  const [command = '', ...rest] = argv;
  const args = { command, ids: [] as string[], all: false, build: 'local', adapter: DEFAULT_ADAPTER, guard: DEFAULT_GUARD, endpoint: process.env.REPROBASE_ENDPOINT ?? null, files: [] as string[], title: null as string | null };
  for (let index = 0; index < rest.length; index += 1) {
    const arg = rest[index] ?? '';
    const value = (): string => {
      const next = rest[index + 1];
      if (next === undefined) throw new Error(`${arg} needs a value`);
      index += 1;
      return next;
    };
    switch (arg) {
      case '--all': args.all = true; break;
      case '--build': args.build = value(); break;
      case '--adapter': args.adapter = value(); break;
      case '--guard': args.guard = value(); break;
      case '--endpoint': args.endpoint = value(); break;
      case '--file': args.files.push(value()); break;
      case '--title': args.title = value(); break;
      case '-h':
      case '--help': throw new Error('help');
      default:
        if (arg.startsWith('-')) throw new Error(`unknown option ${arg}`);
        if (!CAPSULE_ID.test(arg)) throw new Error(`${arg} is not a capsule id (cap_ followed by 16 hex characters)`);
        args.ids.push(arg);
    }
  }
  return args;
}

function apiSource(endpoint: string | null): CapsuleSource {
  return async (id) => {
    const token = process.env.REPROBASE_TOKEN;
    if (endpoint === null || endpoint === '') return { ok: false, error: 'no capsule API endpoint: set REPROBASE_ENDPOINT or pass --endpoint' };
    if (token === undefined || token === '') return { ok: false, error: 'no token: set REPROBASE_TOKEN to a Reprobase CLI token' };
    let response: Response;
    try {
      response = await fetch(`${endpoint.replace(/\/+$/, '')}/v1/capsules/${id}`, { headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' } });
    } catch (cause) {
      return { ok: false, error: `capsule API unreachable: ${cause instanceof Error ? cause.message : String(cause)}` };
    }
    let body: unknown = null;
    try {
      body = await response.json();
    } catch {
      // Reported below by status.
    }
    if (!response.ok) {
      const message = (body as { error?: { message?: unknown } } | null)?.error?.message;
      return { ok: false, error: `capsule API answered HTTP ${response.status}${typeof message === 'string' ? `: ${message}` : ''}` };
    }
    const capsule = (body as { capsule?: unknown } | null)?.capsule;
    return capsule === undefined ? { ok: false, error: 'capsule API answered without a capsule' } : { ok: true, capsule };
  };
}

function fileSource(paths: readonly string[], fallback: CapsuleSource): CapsuleSource {
  const byId = new Map<string, unknown>();
  for (const path of paths) {
    const raw: unknown = JSON.parse(readFileSync(path, 'utf8'));
    const capsule = (raw as { capsule?: unknown }).capsule ?? raw;
    const id = (capsule as { id?: unknown }).id;
    if (typeof id !== 'string') throw new Error(`${path} holds no capsule`);
    byId.set(id, capsule);
  }
  return async (id) => (byId.has(id) ? { ok: true, capsule: byId.get(id) } : fallback(id));
}

async function loadAdapter(path: string): Promise<StateAdapter> {
  const absolute = resolve(path);
  if (!existsSync(absolute)) throw new Error(`no adapter at ${path}`);
  const module = (await import(pathToFileURL(absolute).href)) as { default?: unknown; adapter?: unknown };
  const adapter = (module.default ?? module.adapter) as Partial<StateAdapter> | undefined;
  if (adapter === undefined || typeof adapter.run !== 'function') throw new Error(`${path} exports no StateAdapter (default export or \`adapter\` with a run function)`);
  return adapter as StateAdapter;
}

function readPins(path: string): readonly Pin[] {
  return existsSync(path) ? pinsOf(readFileSync(path, 'utf8')) : [];
}

async function run(args: Args): Promise<number> {
  const pins = args.all || args.ids.length > 0 ? readPins(args.guard) : [];
  if (args.all && pins.length === 0) throw new Error(`--all: no capsules pinned in ${args.guard}`);
  const ids = [...new Set([...(args.all ? pins.map((pin) => pin.id) : []), ...args.ids])];
  const source = fileSource(args.files, apiSource(args.endpoint));
  if (ids.length === 0 && args.files.length > 0) {
    for (const path of args.files) {
      const raw: unknown = JSON.parse(readFileSync(path, 'utf8'));
      const id = ((raw as { capsule?: unknown }).capsule as { id?: unknown } | undefined)?.id ?? (raw as { id?: unknown }).id;
      if (typeof id === 'string') ids.push(id);
    }
  }
  if (ids.length === 0) throw new Error('nothing to run: name capsule ids, pass --all, or --file');

  const adapter = await loadAdapter(args.adapter);
  const targets = ids.map((id) => ({ id, pin: pins.find((pin) => pin.id === id) ?? null }));
  console.log(`reprobase: rerunning ${targets.length} capsule${targets.length === 1 ? '' : 's'} on build ${args.build}`);
  const results = await runCapsules({ targets, source, adapter, build: args.build });
  for (const result of results) {
    console.log(humanLine(result, args.build));
    console.log(resultLine(result));
  }
  const code = exitCodeOf(results);
  console.log(code === 0 ? 'reprobase: every capsule passes' : code === 1 ? 'reprobase: a capsule still fails' : 'reprobase: a capsule could not run');
  return code;
}

async function pin(args: Args): Promise<number> {
  const [id] = args.ids;
  if (id === undefined || args.ids.length !== 1) throw new Error('pin takes exactly one capsule id');
  const fetched = await fileSource(args.files, apiSource(args.endpoint))(id);
  if (!fetched.ok) throw new Error(fetched.error);
  const capsule = fetched.capsule as { id: string; hash: string; issueKey: string };
  if (capsule.id !== id || typeof capsule.hash !== 'string' || typeof capsule.issueKey !== 'string') throw new Error('the API returned something that is not this capsule');
  const current = existsSync(args.guard) ? readFileSync(args.guard, 'utf8') : null;
  writeFileSync(args.guard, withPin(current, capsule, args.title));
  console.log(`reprobase: pinned ${id} (${capsule.issueKey}) in ${args.guard}. Merge this change on its own: it is part of the capsule harness.`);
  return 0;
}

export async function main(argv: readonly string[]): Promise<number> {
  let args: Args;
  try {
    args = parseArgs(argv);
  } catch (cause) {
    const message = cause instanceof Error ? cause.message : String(cause);
    console.error(message === 'help' ? USAGE : `reprobase: ${message}\n\n${USAGE}`);
    return message === 'help' ? 0 : 2;
  }
  try {
    if (args.command === 'run') return await run(args);
    if (args.command === 'pin') return await pin(args);
    console.error(USAGE);
    return 2;
  } catch (cause) {
    console.error(`reprobase: ${cause instanceof Error ? cause.message : String(cause)}`);
    return 2;
  }
}

process.exitCode = await main(process.argv.slice(2));
