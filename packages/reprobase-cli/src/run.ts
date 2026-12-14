/**
 * `reprobase run`: rerun capsules against the code at this checkout and say, per capsule, whether
 * the customer's bug is gone.
 *
 *   fetch     each capsule from the Reprobase API (or a file), redacted state only
 *   verify    the capsule is intact (its hash is its body's), and is the one the guard pins
 *   run       its minimal state and scenario through the adapter, on `--build`
 *   report    one human line and one machine line per capsule
 *
 * The machine line is what Gate reads from the Pipelines step log (apps/gate/src/capsule-gate.ts):
 *
 *   REPROBASE-RESULT v1 <cap_id> <hash> <PASS|FAIL|FAIL_OTHER|ERROR> [detail]
 *
 * Deterministic: no LLM, no network except the capsule fetch.
 */
import { capsuleIntact, sameSignature, signatureOf, type Capsule, type StateAdapter } from '@ripple/capsule';

export const RESULT_PREFIX = 'REPROBASE-RESULT v1';
export const DEFAULT_GUARD = '.reprobase/capsules.json';
export const DEFAULT_ADAPTER = '.reprobase/adapter.mjs';

export type RunOutcome = 'PASS' | 'FAIL' | 'FAIL_OTHER' | 'ERROR';

export interface CapsuleRunResult {
  readonly id: string;
  /** The capsule's hash, or the pinned one when the capsule could not be had. */
  readonly hash: string;
  readonly issueKey: string | null;
  readonly outcome: RunOutcome;
  readonly detail: string;
}

export interface Pin {
  readonly id: string;
  readonly hash: string;
  readonly issueKey: string;
}

/** Where a capsule comes from: the API, a file, or (in tests) anything. */
export type CapsuleSource = (id: string) => Promise<{ readonly ok: true; readonly capsule: unknown } | { readonly ok: false; readonly error: string }>;

/** A capsule's API address. The endpoint Jira's Ripple page shows already ends in `/v1`; a bare one works too. */
export function capsuleUrl(endpoint: string, id: string): string {
  return `${endpoint.trim().replace(/\/+$/, '').replace(/\/v1$/, '')}/v1/capsules/${id}`;
}

export interface RunInput {
  /** What to run: ids, each with the pin it must match when the guard pins it. */
  readonly targets: readonly { readonly id: string; readonly pin: Pin | null }[];
  readonly source: CapsuleSource;
  readonly adapter: StateAdapter;
  readonly build: string;
}

const MAX_DETAIL = 240;
const HASH = /^[0-9a-f]{64}$/;
const UNKNOWN_HASH = '0'.repeat(64);

/** One line, bounded, nothing that could start a second result line. */
export function oneLine(text: string): string {
  const flat = text.replace(/[\r\n\t]+/g, ' ').replace(/REPROBASE-RESULT/g, 'REPROBASE_RESULT').replace(/\s+/g, ' ').trim();
  return flat.length > MAX_DETAIL ? `${flat.slice(0, MAX_DETAIL - 1)}…` : flat;
}

export function resultLine(result: CapsuleRunResult): string {
  const detail = oneLine(result.detail);
  return `${RESULT_PREFIX} ${result.id} ${HASH.test(result.hash) ? result.hash : UNKNOWN_HASH} ${result.outcome}${detail === '' ? '' : ` ${detail}`}`;
}

export function humanLine(result: CapsuleRunResult, build: string): string {
  const who = result.issueKey === null ? result.id : `${result.id} (${result.issueKey})`;
  switch (result.outcome) {
    case 'PASS':
      return `✓ ${who} passes on ${build}: the customer's bug no longer reproduces`;
    case 'FAIL':
      return `✗ ${who} still fails the same way on ${build}: ${result.detail}`;
    case 'FAIL_OTHER':
      return `✗ ${who} fails differently on ${build}: ${result.detail}`;
    case 'ERROR':
      return `! ${who} could not run: ${result.detail}`;
  }
}

function isCapsule(value: unknown): value is Capsule {
  if (typeof value !== 'object' || value === null) return false;
  const record = value as Record<string, unknown>;
  return typeof record.id === 'string' && typeof record.hash === 'string' && typeof record.state === 'object' && typeof record.scenario === 'object' && typeof record.signature === 'object';
}

function intact(capsule: Capsule): boolean {
  try {
    return capsuleIntact(capsule);
  } catch {
    return false;
  }
}

async function runOne(target: RunInput['targets'][number], input: RunInput): Promise<CapsuleRunResult> {
  const { id, pin } = target;
  const error = (detail: string, hash = pin?.hash ?? UNKNOWN_HASH, issueKey = pin?.issueKey ?? null): CapsuleRunResult => ({ id, hash, issueKey, outcome: 'ERROR', detail });

  const fetched = await input.source(id);
  if (!fetched.ok) return error(fetched.error);
  const raw = fetched.capsule;
  if (!isCapsule(raw)) return error('the capsule is not in the capsule format');
  if (raw.id !== id) return error(`asked for ${id}, got ${raw.id}`);
  if (!intact(raw)) return error('the capsule does not match its own hash; it was changed after it was made');
  if (pin !== null && raw.hash !== pin.hash) return error(`the capsule's hash is not the one pinned in ${DEFAULT_GUARD}`, raw.hash, pin.issueKey);
  const issueKey = pin?.issueKey ?? raw.issueKey;

  let outcome;
  try {
    outcome = await input.adapter.run(raw.state, raw.scenario, input.build);
  } catch (cause) {
    // An adapter must return failures, not throw them; a throw is the harness breaking.
    return error(`the adapter threw: ${cause instanceof Error ? cause.message : String(cause)}`, raw.hash, issueKey);
  }
  if (outcome.ok) return { id, hash: raw.hash, issueKey, outcome: 'PASS', detail: `no longer fails on ${input.build}` };
  const signature = signatureOf(outcome.failure);
  const detail = `${outcome.failure.errorClass}: ${outcome.failure.message}`;
  return { id, hash: raw.hash, issueKey, outcome: sameSignature(signature, raw.signature) ? 'FAIL' : 'FAIL_OTHER', detail };
}

/** Runs every target in order. Never throws for a single capsule's problem: it becomes an ERROR result. */
export async function runCapsules(input: RunInput): Promise<readonly CapsuleRunResult[]> {
  const results: CapsuleRunResult[] = [];
  for (const target of input.targets) results.push(await runOne(target, input));
  return results;
}

/** 0 when every capsule passes, 1 when any still fails, 2 when any could not run. */
export function exitCodeOf(results: readonly CapsuleRunResult[]): number {
  if (results.length === 0) return 2;
  if (results.some((result) => result.outcome === 'ERROR')) return 2;
  if (results.some((result) => result.outcome !== 'PASS')) return 1;
  return 0;
}

// ---------------------------------------------------------------------------
// Guard file (the same format Gate reads; Gate's parser is the strict one)
// ---------------------------------------------------------------------------

export function pinsOf(text: string): readonly Pin[] {
  const raw: unknown = JSON.parse(text);
  if (typeof raw !== 'object' || raw === null || (raw as { v?: unknown }).v !== 1 || !Array.isArray((raw as { capsules?: unknown }).capsules)) {
    throw new Error(`${DEFAULT_GUARD} is not a version 1 guard file`);
  }
  return ((raw as { capsules: unknown[] }).capsules).map((entry, index) => {
    const pin = entry as Partial<Pin>;
    if (typeof pin.id !== 'string' || typeof pin.hash !== 'string' || typeof pin.issueKey !== 'string') throw new Error(`${DEFAULT_GUARD}: entry ${index} needs id, hash and issueKey`);
    return { id: pin.id, hash: pin.hash, issueKey: pin.issueKey };
  });
}

/** Adds (or refreshes) a pin. The result is what `reprobase pin` writes. */
export function withPin(text: string | null, capsule: Pick<Capsule, 'id' | 'hash' | 'issueKey'>, title: string | null): string {
  const current = text === null ? { v: 1, capsules: [] as Record<string, unknown>[] } : (JSON.parse(text) as { v: number; capsules: Record<string, unknown>[] });
  const entry: Record<string, unknown> = { id: capsule.id, hash: capsule.hash, issueKey: capsule.issueKey };
  if (title !== null && title.trim() !== '') entry.title = title.trim().slice(0, 200);
  const others = current.capsules.filter((existing) => existing.id !== capsule.id);
  return `${JSON.stringify({ v: 1, capsules: [...others, entry] }, null, 2)}\n`;
}
