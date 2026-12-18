/**
 * One checkout session in Ledgerline: what a customer does, with the faults the person mixed
 * in, recorded the way a real session recorder would see it, scrubbed of personal data.
 *
 * The seed decides only what cannot change the outcome: background noise (scrolls, hovers,
 * idle time), the fake personal details, the spacing between steps and so the event count.
 * Whether something breaks depends only on the customer and the faults.
 */
import { FLAG_NAMES, type Tenant } from './customers.ts';
import { REDACTION_RULESET, redactData } from './redact.ts';
import { int, pick, rng, type Rng } from './rng.ts';
import { BUILD_VERSIONS, replay } from './store.ts';
import { FAULT_IDS, SESSION_SCHEMA, type BugId, type BuildVariant, type EventValue, type FaultId, type InputEvent, type SessionRecording } from './types.ts';

export interface SessionRequest {
  readonly tenant: Tenant;
  readonly faults: readonly FaultId[];
  readonly seed: number;
  readonly build: BuildVariant;
  /** Fixes shipped on top of 1.4 (see ReplayContext). */
  readonly patched?: readonly BugId[];
}

/** Total events in a recording land in this range, chosen by the seed. */
export const EVENT_COUNT = { min: 34, max: 42 } as const;

export const PAY_TIMING = { dropBeforePayMs: 300, dropMs: 2_400, doubleClickGapMs: 180, latencyBeforePayMs: 1_500, slowCardMs: 9_000, vpnAfterPayMs: 150, vpnReconnectMs: 800 } as const;

type Raw = Omit<InputEvent, 'id' | 'seq'>;

const PEOPLE = ['Ana Souza', 'Wei Lin', 'Priya Nair', 'Tom Becker', 'Aiko Mori', 'Sam Okafor', 'Lena Novak', 'Omar Haddad'] as const;
const HOVERS = ['a#help', 'img#logo', 'a#terms', 'span#due-date', 'a#download-pdf'] as const;

function fakeCard(r: Rng): string {
  // A Luhn-valid test card number, so the redactor is tested on something that looks real.
  const digits = [4, 2, 4, 2, ...Array.from({ length: 11 }, () => int(r, 0, 9))];
  let sum = 0;
  for (let i = 0; i < digits.length; i++) {
    let d = digits[digits.length - 1 - i] ?? 0;
    if (i % 2 === 0) {
      d *= 2;
      if (d > 9) d -= 9;
    }
    sum += d;
  }
  digits.push((10 - (sum % 10)) % 10);
  return digits.join('').replace(/(\d{4})(?=\d)/g, '$1 ');
}

function noise(r: Rng, at: number): Raw {
  const roll = r();
  if (roll < 0.35) return { atMs: at, kind: 'ui', name: 'scroll', data: { pct: int(r, 1, 9) * 10 }, derived: false };
  if (roll < 0.65) return { atMs: at, kind: 'ui', name: 'hover', target: pick(r, HOVERS), data: {}, derived: false };
  if (roll < 0.85) return { atMs: at, kind: 'ui', name: 'idle', data: { ms: int(r, 2, 9) * 500 }, derived: false };
  return { atMs: at, kind: 'ui', name: 'focus', target: 'window', data: {}, derived: false };
}

function inputsFor(tenant: Tenant, faults: readonly FaultId[], seed: number, build: BuildVariant, noiseCount: number): Raw[] {
  const r = rng(seed);
  const has = (f: FaultId): boolean => faults.includes(f);
  const person = pick(r, PEOPLE);
  const email = `${person.toLowerCase().replace(' ', '.')}@${tenant.id.replace(/[^a-z0-9]/g, '')}.example.com`;
  const ip = `203.0.113.${int(r, 2, 254)}`;
  const card = fakeCard(r);
  // Which gaps before Pay get noise: decided up front so the count is exact.
  const slots = 6;
  const noiseIn = Array.from({ length: slots }, () => 0);
  for (let i = 0; i < noiseCount; i++) {
    const slot = int(r, 0, slots);
    if (slot < slots) noiseIn[slot] = (noiseIn[slot] ?? 0) + 1;
  }
  const tailNoise = noiseCount - noiseIn.reduce((a, b) => a + b, 0);

  const out: Raw[] = [];
  let t = 0;
  const at = (gapMin = 300, gapMax = 1_300): number => (t += int(r, gapMin, gapMax));
  const ui = (name: string, target: string | undefined, data: Record<string, EventValue>, causedBy?: FaultId): void => {
    const time = at();
    const base: Raw = target === undefined ? { atMs: time, kind: 'ui', name, data, derived: false } : { atMs: time, kind: 'ui', name, target, data, derived: false };
    out.push(causedBy === undefined ? base : { ...base, causedBy });
  };
  const gap = (slot: number): void => {
    for (let i = 0; i < (noiseIn[slot] ?? 0); i++) out.push(noise(r, at()));
  };

  for (const flag of FLAG_NAMES) out.push({ atMs: 0, kind: 'config', name: 'flag', data: { flag, on: tenant.flags[flag] }, derived: false });
  out.push({ atMs: 0, kind: 'config', name: 'locale', data: { value: tenant.currency === 'JPY' ? 'ja-JP' : 'en' }, derived: false });
  out.push({ atMs: 0, kind: 'config', name: 'build', data: { version: BUILD_VERSIONS[build] }, derived: false });
  out.push({ atMs: int(r, 5, 40), kind: 'ui', name: 'session_start', data: { ip, user_agent: pick(r, ['Chrome 131', 'Safari 18', 'Firefox 133', 'Edge 131']) }, derived: false });
  t = 40;
  ui('view', undefined, { page: '/invoices' });
  gap(0);
  ui('click', `a#${tenant.invoice.number}`, {});
  ui('view', undefined, { page: '/pay' });
  gap(1);
  ui('type', 'input#email', { email });
  ui('type', 'input#name', { name: person });
  gap(2);
  ui('type', 'input#coupon', { value: has('expired_coupon') ? 'FALL24' : 'WINTER25' }, has('expired_coupon') ? 'expired_coupon' : undefined);
  gap(3);
  if (has('currency_switch')) ui('select', 'select#currency', { value: tenant.currency === 'USD' ? 'EUR' : 'USD' }, 'currency_switch');
  gap(4);
  ui('click', 'a#tax-info', {});
  ui('click', 'button#close-tax-info', {});
  ui('type', 'input#card', { card_number: card });
  gap(5);

  const payAt = t + 2_000;
  if (has('slow_card_network')) out.push({ atMs: payAt - PAY_TIMING.latencyBeforePayMs, kind: 'fault', name: 'card_latency', data: { ms: PAY_TIMING.slowCardMs }, causedBy: 'slow_card_network', derived: false });
  if (has('wifi_drop_at_payment')) out.push({ atMs: payAt - PAY_TIMING.dropBeforePayMs, kind: 'fault', name: 'network_drop', data: { ms: PAY_TIMING.dropMs }, causedBy: 'wifi_drop_at_payment', derived: false });
  out.push({ atMs: payAt, kind: 'ui', name: 'click', target: 'button#pay', data: {}, derived: false });
  if (has('vpn_ip_switch')) out.push({ atMs: payAt + PAY_TIMING.vpnAfterPayMs, kind: 'fault', name: 'ip_change', data: { ms: PAY_TIMING.vpnReconnectMs }, causedBy: 'vpn_ip_switch', derived: false });
  if (has('double_click_pay')) out.push({ atMs: payAt + PAY_TIMING.doubleClickGapMs, kind: 'ui', name: 'click', target: 'button#pay', data: {}, causedBy: 'double_click_pay', derived: false });

  // After Pay the customer waits and fidgets; spread the rest over the next 12 seconds.
  t = payAt + 400;
  for (let i = 0; i < tailNoise; i++) out.push(noise(r, (t += int(r, 600, 1_500))));
  return out;
}

function number(raw: readonly Raw[]): InputEvent[] {
  return raw.map((e, i) => ({ ...e, id: `e${String(i + 1).padStart(2, '0')}`, seq: i }));
}

function redactAll(raw: readonly Raw[]): { events: Raw[]; removed: number } {
  let removed = 0;
  const events = raw.map((e) => {
    const r = redactData(e.data);
    removed += r.removed;
    return { ...e, data: r.data };
  });
  return { events, removed };
}

export function canonicalFaults(faults: readonly FaultId[]): FaultId[] {
  return FAULT_IDS.filter((f) => faults.includes(f));
}

export function runSession(req: SessionRequest): SessionRecording {
  const tenant = req.tenant;
  const faults = canonicalFaults(req.faults);
  const ctx = { tenant, build: req.build, patched: req.patched ?? [] };
  const seed = req.seed >>> 0;

  // Derived events do not depend on noise, so size the noise from a dry run without it.
  const bare = number(inputsFor(tenant, faults, seed, req.build, 0));
  const derivedCount = replay(bare, ctx).events.length - bare.length;
  const target = EVENT_COUNT.min + (seed % (EVENT_COUNT.max - EVENT_COUNT.min + 1));
  const noiseCount = Math.max(0, target - bare.length - derivedCount);

  const raw = inputsFor(tenant, faults, seed, req.build, noiseCount);
  const { events: clean, removed } = redactAll(raw);
  const result = replay(number(clean), ctx);
  return {
    schema: SESSION_SCHEMA,
    sessionId: `s_${seed.toString(36)}_${tenant.id}_${req.build}_${faults.map((f) => FAULT_IDS.indexOf(f)).join('') || 'none'}`,
    tenantId: tenant.id,
    seed,
    build: { variant: req.build, version: BUILD_VERSIONS[req.build] },
    faults,
    events: result.events,
    outcome: result.outcome,
    redaction: { rulesetVersion: REDACTION_RULESET, fieldsRemoved: removed },
  };
}

/** The inputs of a recording, in order. */
export function inputsOf(recording: SessionRecording): InputEvent[] {
  return recording.events.filter((e): e is InputEvent => !e.derived);
}

/** Replay a list of inputs for a customer, under either build. */
export function replayInputs(tenant: Tenant, inputs: readonly InputEvent[], build: BuildVariant, patched: readonly BugId[] = []) {
  return replay(inputs, { tenant, build, patched });
}
