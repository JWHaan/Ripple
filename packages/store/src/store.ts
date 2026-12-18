/**
 * Ledgerline checkout, simulated. `replay` runs a list of input events against one build of the
 * store and returns everything the store did (derived events) plus what the customer ended up
 * with. It is pure: no clock, no I/O, no randomness. Same inputs, same result, every time.
 *
 * The three planted bugs live here, each on build 'buggy' unless its fix is in `patched`:
 * - PAY-1 Charged twice. Payments queued while offline skip the double-click guard and get a
 *   fresh idempotency key per send, so two queued clicks become two charges.
 *   Needs: flag offline_queue, and either a network drop with two Pay clicks inside it, or a VPN
 *   switching IP while Pay is in flight: the app loses the answer, queues a re-send, and the
 *   re-send gets a fresh key.
 * - PAY-2 Wrong total. Switching currency recomputes the discount from the last coupon answer
 *   without checking that the coupon was valid, so an expired coupon comes back.
 *   Needs: flag multi_currency, an expired coupon, a currency switch after it, and Pay.
 * - PAY-3 Stuck on Processing. Queued payments never subscribe to the payment push, so when
 *   the card network outlasts the client's timeout nobody hears that the charge went through.
 *   Needs: flag offline_queue, a network drop, a slow card network, and Pay.
 */
import { formatMoney, fromUsdCents } from './currency.ts';
import { invoiceTotalUsdCents, type FlagName, type Tenant } from './customers.ts';
import { BUG_IDS, type BugId, type BuildVariant, type CapturedEvent, type EventValue, type InputEvent, type Observations, type Outcome } from './types.ts';

/** Ledgerly's release names: 1.4 has the planted bugs, 1.5 fixes them. */
export const BUILD_VERSIONS: Readonly<Record<BuildVariant, string>> = { buggy: '1.4', fixed: '1.5' };

/**
 * The build a store runs when fixes have shipped one at a time on top of 1.4: `1.4+PAY-1+PAY-3`.
 * No fixes is plain 1.4. `parseBuild` reads either release name or a patched one.
 */
export function patchedBuild(patched: readonly BugId[]): string {
  const fixes = BUG_IDS.filter((bug) => patched.includes(bug));
  return [BUILD_VERSIONS.buggy, ...fixes].join('+');
}

export function parseBuild(build: string): { readonly variant: BuildVariant; readonly patched: readonly BugId[] } | null {
  if (build === BUILD_VERSIONS.fixed) return { variant: 'fixed', patched: [] };
  const [release, ...fixes] = build.split('+');
  if (release !== BUILD_VERSIONS.buggy) return null;
  if (fixes.some((fix) => !BUG_IDS.includes(fix as BugId)) || new Set(fixes).size !== fixes.length) return null;
  return { variant: 'buggy', patched: fixes as BugId[] };
}

export const COUPONS: Readonly<Record<string, { readonly pct: number; readonly expired: boolean }>> = {
  WINTER25: { pct: 25, expired: false },
  FALL24: { pct: 25, expired: true },
};

export const TIMING = {
  /** Card network round trip on a normal day. */
  normalLatencyMs: 300,
  /** How long the client waits for an HTTP answer before giving up on it. */
  clientTimeoutMs: 8_000,
  /** Answer time for a 409 from the payment lock. */
  conflictMs: 40,
  couponMs: 120,
} as const;

export interface ReplayContext {
  readonly tenant: Tenant;
  readonly build: BuildVariant;
  /** Fixes shipped on top of 1.4 one at a time (Demo Lab: a fix proven by its capsule). */
  readonly patched?: readonly BugId[];
}

export interface ReplayResult {
  /** Inputs and derived events merged in time order, with seq and derived ids assigned. */
  readonly events: readonly CapturedEvent[];
  readonly outcome: Outcome;
}

type Screen = Observations['screen'];

interface PaymentRequest {
  readonly key: string;
  readonly amount: number;
  readonly currency: string;
  readonly subscribed: boolean;
}

interface Pending {
  readonly at: number;
  readonly order: number;
  readonly run: () => void;
}

/** Derived events before seq/id are assigned. */
interface Draft {
  readonly atMs: number;
  readonly kind: 'net' | 'state';
  readonly name: string;
  readonly target?: string;
  readonly data: Readonly<Record<string, EventValue>>;
}

export function replay(inputs: readonly InputEvent[], ctx: ReplayContext): ReplayResult {
  const { tenant, build } = ctx;
  const patched = ctx.patched ?? [];
  const has = (bug: BugId): boolean => build === 'buggy' && !patched.includes(bug);
  const doubleCharge = has('PAY-1');
  const reappliedCoupon = has('PAY-2');
  const unsubscribedQueue = has('PAY-3');
  const totalUsd = invoiceTotalUsdCents(tenant);
  const invoice = tenant.invoice.number;

  const flags: Record<FlagName, boolean> = { offline_queue: false, multi_currency: false };
  const drafts: Draft[] = [];
  const pending: Pending[] = [];
  let order = 0;
  let now = 0;

  // Client
  let currency = tenant.currency;
  let lastCoupon: { code: string; valid: boolean; pct: number } | undefined;
  let appliedPct = 0;
  let validPct = 0;
  let screen: Screen = 'idle';
  let payGuard = false;
  let offlineUntil = -1;
  const queue: PaymentRequest[] = [];
  let flushing = false;
  let sendCount = 0;
  let inFlight: { readonly req: PaymentRequest; readonly doneAt: number } | undefined;

  // Server
  let latencyMs: number = TIMING.normalLatencyMs;
  let lockedUntil = -1;
  const keysCharged = new Set<string>();
  const charges: { amount: number; currency: string }[] = [];

  const emit = (kind: Draft['kind'], name: string, data: Record<string, EventValue>, target?: string): void => {
    drafts.push(target === undefined ? { atMs: now, kind, name, data } : { atMs: now, kind, name, target, data });
  };
  const later = (at: number, run: () => void): void => {
    pending.push({ at, order: order++, run });
  };
  const offlineAt = (t: number): boolean => t < offlineUntil;
  const amountNow = (): number => Math.round((fromUsdCents(totalUsd, currency) * (100 - appliedPct)) / 100);

  const send = (req: PaymentRequest, onDone: () => void): void => {
    sendCount++;
    emit('net', 'POST /payments', { key: req.key, amount: req.amount, currency: req.currency, invoice });
    const sentAt = now;
    if (now < lockedUntil) {
      later(now + TIMING.conflictMs, () => {
        emit('net', 'POST /payments 409', { key: req.key, reason: 'payment in progress' });
        if (!offlineAt(now)) emit('state', 'payment conflict ignored', { key: req.key });
        onDone();
      });
      return;
    }
    const doneAt = now + latencyMs;
    lockedUntil = doneAt;
    inFlight = { req, doneAt };
    let answered = false;
    later(doneAt, () => {
      if (keysCharged.has(req.key)) {
        emit('net', 'POST /payments 200', { key: req.key, replayed: true });
      } else {
        keysCharged.add(req.key);
        charges.push({ amount: req.amount, currency: req.currency });
        emit('net', 'POST /payments 201', { key: req.key, charged: req.amount, currency: req.currency });
      }
      if (req.subscribed) {
        // The push channel buffers while offline and delivers on reconnect.
        const deliverAt = offlineAt(now) ? offlineUntil : now;
        later(deliverAt, () => {
          if (screen !== 'paid') {
            screen = 'paid';
            emit('state', 'screen: paid', { via: 'push' });
          }
        });
      }
      if (sentAt + TIMING.clientTimeoutMs <= now || offlineAt(now)) return; // nobody is listening for this answer
      answered = true;
      if (screen !== 'paid') emit('state', 'screen: paid', { via: 'http' });
      screen = 'paid';
      onDone();
    });
    later(sentAt + TIMING.clientTimeoutMs, () => {
      if (answered) return;
      if (screen === 'paid') {
        onDone();
        return;
      }
      emit('state', 'payment request timed out', { key: req.key, subscribed: req.subscribed });
      if (!req.subscribed) emit('state', 'waiting for confirmation', { key: req.key });
      onDone();
    });
  };

  const flush = (): void => {
    if (flushing) return;
    const next = queue.shift();
    if (next === undefined) return;
    flushing = true;
    emit('state', 'offline queue: sending', { left: queue.length + 1 });
    send(next, () => {
      flushing = false;
      flush();
    });
  };

  const payClick = (): void => {
    if (offlineAt(now)) {
      if (!flags.offline_queue) {
        screen = 'offline_error';
        emit('state', 'offline: payment not sent', { shown: 'You are offline. Nothing was charged.' });
        return;
      }
      if (!doubleCharge && (payGuard || queue.length > 0)) {
        emit('state', 'pay ignored: already queued', {});
        return;
      }
      payGuard = true;
      const key = doubleCharge ? `k${sendCount + queue.length + 1}` : `inv-${invoice}`;
      queue.push({ key, amount: amountNow(), currency, subscribed: !unsubscribedQueue });
      screen = 'processing';
      emit('state', 'offline: payment queued', { queued: queue.length });
      return;
    }
    if (payGuard) {
      emit('state', 'pay ignored: button disabled', {});
      return;
    }
    payGuard = true;
    screen = 'processing';
    const key = doubleCharge ? `k${sendCount + 1}` : `inv-${invoice}`;
    send({ key, amount: amountNow(), currency, subscribed: true }, () => undefined);
  };

  const applyInput = (e: InputEvent): void => {
    if (e.kind === 'config') {
      const flag = e.data['flag'];
      if (e.name === 'flag' && typeof flag === 'string' && flag in flags) flags[flag as FlagName] = e.data['on'] === true;
      return;
    }
    if (e.kind === 'fault') {
      // Offline until `until`. Only a drop that ends later than the one already under way schedules
      // a reconnect, so two overlapping drops that end together come back once, not twice.
      const goOffline = (until: number): void => {
        if (until <= offlineUntil) return;
        offlineUntil = until;
        later(until, () => {
          if (now < offlineUntil) return;
          emit('state', 'network back', {});
          flush();
        });
      };
      const ms = typeof e.data['ms'] === 'number' ? e.data['ms'] : 0;
      if (e.name === 'network_drop') {
        goOffline(now + ms);
      } else if (e.name === 'card_latency') {
        latencyMs = ms;
      } else if (e.name === 'ip_change') {
        // The VPN moves to a new IP: open connections reset and the app is offline until it reconnects.
        const lost = inFlight !== undefined && now < inFlight.doneAt && !offlineAt(now) ? inFlight.req : undefined;
        const until = now + ms;
        emit('state', 'connection reset: new IP', { inFlight: lost !== undefined });
        if (lost !== undefined && flags.offline_queue) {
          // The answer is lost, so the app queues the payment again. Fixed builds keep its key.
          const key = doubleCharge ? `k${sendCount + queue.length + 1}` : lost.key;
          queue.push({ ...lost, key, subscribed: !unsubscribedQueue });
          emit('state', 'offline: payment queued', { queued: queue.length, resend: true });
        }
        goOffline(until);
      }
      return;
    }
    // ui
    if (e.name === 'click' && e.target === 'button#pay') {
      payClick();
    } else if (e.name === 'type' && e.target === 'input#coupon') {
      const code = String(e.data['value'] ?? '').toUpperCase();
      const coupon = COUPONS[code];
      if (offlineAt(now)) return;
      later(now + TIMING.couponMs, () => {
        const valid = coupon !== undefined && !coupon.expired;
        const pct = coupon?.pct ?? 0;
        emit('net', 'POST /coupons/validate 200', { code, valid, reason: coupon === undefined ? 'unknown' : coupon.expired ? 'expired' : 'ok', pct });
        lastCoupon = { code, valid, pct };
        appliedPct = valid ? pct : 0;
        validPct = appliedPct;
        emit('state', valid ? 'discount applied' : 'coupon rejected', { pct: appliedPct });
      });
    } else if (e.name === 'select' && e.target === 'select#currency') {
      if (!flags.multi_currency) {
        emit('state', 'currency picker hidden', {});
        return;
      }
      const to = String(e.data['value'] ?? currency);
      currency = to;
      if (reappliedCoupon) appliedPct = lastCoupon?.pct ?? 0;
      emit('state', 'totals recomputed', { currency, pct: appliedPct });
    }
  };

  const runPendingBefore = (limit: number): void => {
    for (;;) {
      let best: Pending | undefined;
      for (const p of pending) if (p.at < limit && (best === undefined || p.at < best.at || (p.at === best.at && p.order < best.order))) best = p;
      if (best === undefined) return;
      pending.splice(pending.indexOf(best), 1);
      now = best.at;
      best.run();
    }
  };

  const sorted = inputs.map((e, i) => ({ e, i })).sort((a, b) => a.e.atMs - b.e.atMs || a.i - b.i);
  const timeline: { atMs: number; input?: InputEvent; draft?: Draft; tie: number }[] = [];
  const takeDrafts = (): void => {
    for (const d of drafts) timeline.push({ atMs: d.atMs, draft: d, tie: timeline.length });
    drafts.length = 0;
  };
  for (const { e } of sorted) {
    runPendingBefore(e.atMs);
    takeDrafts();
    now = e.atMs;
    timeline.push({ atMs: e.atMs, input: e, tie: timeline.length });
    applyInput(e);
    takeDrafts();
  }
  runPendingBefore(Number.POSITIVE_INFINITY);
  takeDrafts();
  timeline.sort((a, b) => a.atMs - b.atMs || a.tie - b.tie);

  let derivedN = 0;
  const events: CapturedEvent[] = timeline.map((item, seq) => {
    if (item.input !== undefined) return { ...item.input, seq };
    const d = item.draft as Draft;
    derivedN++;
    const base = { id: `d${String(derivedN).padStart(2, '0')}`, seq, atMs: d.atMs, kind: d.kind, name: d.name, data: d.data, derived: true };
    return d.target === undefined ? base : { ...base, target: d.target };
  });

  const chargeCurrency = charges[0]?.currency ?? currency;
  const expectedAmount = Math.round((fromUsdCents(totalUsd, chargeCurrency) * (100 - validPct)) / 100);
  const observed: Observations = { charges: charges.map((c) => c.amount), chargeCurrency, expectedAmount, screen };
  return { events, outcome: judge(observed) };
}

/** The oracle: what counts as each planted bug, from what the customer ended up with. */
export function judge(observed: Observations): Outcome {
  const { charges, chargeCurrency: cur, expectedAmount, screen } = observed;
  const money = (n: number): string => formatMoney(n, cur);
  const bugs: BugId[] = [];
  if (charges.length > 1) bugs.push('PAY-1');
  if (charges.some((c) => c !== expectedAmount)) bugs.push('PAY-2');
  if (charges.length > 0 && screen === 'processing') bugs.push('PAY-3');
  const primary = bugs[0];
  if (primary === 'PAY-1') {
    return { status: 'bug', bugs, symptom: `Charged ${charges.length} times for one invoice: ${charges.map(money).join(' + ')}.`, assertion: 'one invoice, at most one charge', observed };
  }
  if (primary === 'PAY-2') {
    const paid = charges[0] ?? 0;
    return { status: 'bug', bugs, symptom: `Charged ${money(paid)} but the invoice comes to ${money(expectedAmount)}. An expired coupon came back after the currency switch.`, assertion: 'amount charged equals the invoice after valid coupons', observed };
  }
  if (primary === 'PAY-3') {
    return { status: 'bug', bugs, symptom: `The card was charged ${money(charges[0] ?? 0)}, but the screen still says Processing and never updates.`, assertion: 'once charged, the screen says Paid', observed };
  }
  if (charges.length === 1) return { status: 'ok', bugs, symptom: `Paid ${money(charges[0] ?? 0)} once. The screen says Paid.`, assertion: 'one charge, right amount, screen says Paid', observed };
  if (screen === 'offline_error') return { status: 'ok', bugs, symptom: 'The customer was offline and was told so. Nothing was charged.', assertion: 'no charge without a confirmed payment', observed };
  return { status: 'ok', bugs, symptom: 'No payment was made.', assertion: 'no charge without a Pay click', observed };
}
