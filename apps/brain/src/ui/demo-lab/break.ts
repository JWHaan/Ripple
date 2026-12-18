/**
 * "Break the store" (Track A): the judge picks a Ledgerly customer, mixes in trouble and pays their
 * invoice in Ledgerly Pay. The checkout is pure and deterministic, so it runs right here in the page
 * and the session recorder streams instantly; a failure is then filed through the resolver
 * (placeOrder), which runs the same order again on the server and opens the Jira issue.
 */
import { BUGS, FAULTS, bugInfo, parseBuild, formatMoney, fromUsdCents, invoiceTotalUsdCents, predict, runSession, sparedBecause, type CapturedEvent, type FaultId, type SessionRecording, type Tenant, type BugId } from '@ripple/store/checkout';
import type { DemoLabResult, OrderResult, StoreResult, StoreView } from '../../ui-contract.ts';
import { h, type Child } from '../dom.ts';

const STREAM_MS = 60;
const SHOWN = 5;
const triggerId = (fault: FaultId): string => `trigger:${fault}`;

/** Mixes Surprise me draws from: most break something for someone, a few do not, so a pass is possible. */
const SURPRISES: readonly (readonly FaultId[])[] = [
  ...BUGS.map((b) => b.faults),
  ['wifi_drop_at_payment', 'double_click_pay', 'expired_coupon'],
  ['expired_coupon', 'currency_switch', 'double_click_pay'],
  ['wifi_drop_at_payment', 'slow_card_network', 'currency_switch'],
  ['expired_coupon', 'slow_card_network'],
  ['double_click_pay', 'currency_switch'],
  ['vpn_ip_switch'],
  ['vpn_ip_switch', 'expired_coupon'],
];

export interface BreakHost {
  /** The Jira project failing orders are filed in; empty until the judge picks one. */
  project(): string;
  /** The project picker, drawn where the filing card needs it. */
  projectPicker(): HTMLElement;
  live(): boolean;
  loadStore(): Promise<StoreView | null>;
  placeOrder(customer: string, triggers: readonly string[], projectKey: string): Promise<OrderResult>;
  shipFix(issueKey: string): Promise<StoreResult>;
  signInAs(engineer: string): Promise<StoreResult>;
  resetStore(): Promise<StoreResult>;
  /** The lab changed (a new issue): the rest of the page refreshes from this view. */
  labChanged(result: DemoLabResult): void;
  openIssue(url: string): void;
  rerender(): void;
}

interface Filed {
  readonly ok: boolean;
  readonly message: string;
  readonly issueKey: string | null;
  readonly url: string | null;
}

interface State {
  view: StoreView | null;
  /** What the last ship or reset said, shown on the live strip. */
  notice: { readonly ok: boolean; readonly message: string } | null;
  shipping: boolean;
  failed: boolean;
  seed: number;
  tenantId: string;
  faults: FaultId[];
  mystery: boolean;
  phase: 'setup' | 'running' | 'done';
  recording: SessionRecording | null;
  shown: number;
  filing: boolean;
  filed: Filed | null;
}

function random(): number {
  const buffer = new Uint32Array(1);
  crypto.getRandomValues(buffer);
  return (buffer[0] ?? 0) / 2 ** 32;
}

/** Same seed, same five customers: a tiny seeded shuffle over the store's list. */
function sample<T>(items: readonly T[], seed: number, count: number): T[] {
  let a = seed >>> 0;
  const next = (): number => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const picked: T[] = [];
  while (picked.length < Math.min(count, items.length)) {
    const item = items[Math.floor(next() * items.length)];
    if (item !== undefined && !picked.includes(item)) picked.push(item);
  }
  return picked;
}

/** The mix the page opens with (Wifi drop + Double-click): the customers it breaks are preselected. */
const DEFAULT_FAULTS: readonly FaultId[] = BUGS[0]?.faults ?? [];
const breaksByDefault = (t: Tenant): boolean => predict(t, DEFAULT_FAULTS).length > 0;

/** The result card's heading: "Charged twice" names the bug, but say 3 times when it was 3. */
function resultTitle(bug: BugId, charges: number): string {
  return bug === 'PAY-1' && charges > 2 ? `Charged ${charges} times` : bugInfo(bug).title;
}

/** The customer list, the picked customer and the trouble survive a trip to the ticket and back. */
const SAVED = 'reprobase.break-the-store';

interface Saved {
  readonly seed: number;
  readonly tenantId: string;
  readonly faults: FaultId[];
}

function readSaved(): Saved | null {
  try {
    const raw: unknown = JSON.parse(window.sessionStorage.getItem(SAVED) ?? 'null');
    if (raw === null || typeof raw !== 'object') return null;
    const { seed, tenantId, faults } = raw as Partial<Saved>;
    if (typeof seed !== 'number' || !Number.isInteger(seed) || seed < 1 || typeof tenantId !== 'string' || !Array.isArray(faults)) return null;
    return { seed, tenantId, faults: FAULTS.map((f) => f.id).filter((id) => faults.includes(id)) };
  } catch {
    return null;
  }
}

function writeSaved(saved: Saved): void {
  try {
    window.sessionStorage.setItem(SAVED, JSON.stringify(saved));
  } catch {
    // Storage may be off in this frame; the page still works, it just forgets on reload.
  }
}

export function createBreakTheStore(host: BreakHost): { render(): HTMLElement; load(): Promise<void>; steps(): HTMLElement } {
  const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  const state: State = { view: null, notice: null, shipping: false, failed: false, seed: 1 + Math.floor(random() * 999_999), tenantId: '', faults: [...DEFAULT_FAULTS], mystery: false, phase: 'setup', recording: null, shown: 0, filing: false, filed: null };
  let timer: ReturnType<typeof setInterval> | undefined;

  const saved = readSaved();
  if (saved !== null) Object.assign(state, saved);
  const set = (patch: Partial<State>): void => {
    Object.assign(state, patch);
    // A mystery mix stays a mystery: only a mix the judge picked is remembered.
    writeSaved({ seed: state.seed, tenantId: state.tenantId, faults: state.mystery ? [] : state.faults });
    host.rerender();
  };
  const resetRun = (): Partial<State> => {
    if (timer !== undefined) clearInterval(timer);
    return { phase: 'setup', recording: null, shown: 0, filed: null, filing: false };
  };
  /** Fixes live on the store now; the checkout below runs with them, as the server does. */
  const patched = (): readonly BugId[] => parseBuild(state.view?.live.build ?? '1.4')?.patched ?? [];
  const fixedBy = (bug: BugId) => state.view?.live.fixes.find((fix) => fix.bug === bug);
  const busy = (): boolean => state.phase === 'running' || state.filing;
  const hidden = (): boolean => state.mystery && state.phase !== 'done';

  const customers = (): Tenant[] => {
    const view = state.view;
    if (view === null) return [];
    const all = view.customers.flatMap((c): Tenant[] => (c.checkout === undefined ? [] : [{ id: c.id, name: c.label, plan: c.plan, ...c.checkout }]));
    const shown = sample(all, state.seed, SHOWN);
    // Most customers are not exposed to a given bug, so a random five can hold none that break.
    // Swap one in, so a judge who presses Pay with the default mix always has something to see.
    if (!shown.some(breaksByDefault)) {
      const exposed = all.filter(breaksByDefault);
      const swap = exposed[state.seed % Math.max(exposed.length, 1)];
      if (swap !== undefined) shown[shown.length - 1] = swap;
    }
    return shown;
  };
  const tenant = (): Tenant | undefined => {
    const shown = customers();
    // Until the judge picks one, select a customer the current mix breaks (or the default mix does).
    // Not for a mystery mix: picking a customer it breaks would give away "it might not".
    return shown.find((c) => c.id === state.tenantId)
      ?? (state.mystery ? undefined : shown.find((c) => predict(c, state.faults).length > 0))
      ?? shown.find(breaksByDefault)
      ?? shown[0];
  };

  // ---- actions ---------------------------------------------------------------------------------

  const pickCustomer = (id: string): void => {
    if (!busy()) set({ ...resetRun(), tenantId: id });
  };
  const shuffle = (): void => {
    if (busy()) return;
    const seed = 1 + Math.floor(random() * 999_999);
    Object.assign(state, { ...resetRun(), seed, tenantId: '' });
    set({ tenantId: tenant()?.id ?? '' });
  };
  const toggleFault = (id: FaultId): void => {
    if (busy()) return;
    if (state.mystery) return set({ ...resetRun(), mystery: false, faults: [id] });
    set({ ...resetRun(), faults: state.faults.includes(id) ? state.faults.filter((f) => f !== id) : [...state.faults, id] });
  };
  const surprise = (): void => {
    if (busy()) return;
    const options = SURPRISES.filter((m) => m.join() !== state.faults.join());
    set({ ...resetRun(), faults: [...(options[Math.floor(random() * options.length)] ?? SURPRISES[0] ?? [])], mystery: true });
  };

  const file = async (): Promise<void> => {
    const t = tenant();
    if (t === undefined || state.recording === null || state.recording.outcome.status !== 'bug') return;
    const project = host.project();
    if (host.live()) return set({ filed: { ok: false, message: 'Live mode is on, so store orders are not filed. A Jira administrator can switch back to Demo Lab on the Ripple admin page.', issueKey: null, url: null } });
    if (project === '') return set({ filed: null });
    set({ filing: true });
    try {
      const result = await host.placeOrder(t.id, state.faults.map(triggerId), project);
      host.labChanged(result);
      const issues = result.view.status === 'READY' ? result.view.issues : [];
      const url = issues.find((issue) => issue.issueKey === result.issueKey)?.url ?? null;
      set({ filing: false, filed: { ok: result.ok && result.issueKey !== null, message: result.message, issueKey: result.issueKey, url } });
    } catch {
      set({ filing: false, filed: { ok: false, message: 'Reprobase could not be reached. Try filing again.', issueKey: null, url: null } });
    }
  };

  const finish = (patch: Partial<State>): void => {
    set({ ...patch, phase: 'done' });
    void file();
  };

  const pay = (): void => {
    const t = tenant();
    if (busy() || t === undefined) return;
    const recording = runSession({ tenant: t, faults: state.faults, seed: state.seed, build: 'buggy', patched: patched() });
    if (reducedMotion) return finish({ ...resetRun(), tenantId: t.id, recording, shown: recording.events.length });
    set({ ...resetRun(), tenantId: t.id, phase: 'running', recording, shown: 0 });
    timer = setInterval(() => {
      const total = state.recording?.events.length ?? 0;
      if (state.shown + 1 >= total) {
        clearInterval(timer);
        finish({ shown: total });
      } else {
        set({ shown: state.shown + 1 });
      }
    }, STREAM_MS);
  };

  const afterStore = (result: StoreResult): void => {
    set({ shipping: false, notice: { ok: result.ok, message: result.message }, ...(result.store === null ? {} : { view: result.store }) });
  };
  const ship = async (issueKey: string): Promise<void> => {
    if (state.shipping) return;
    set({ shipping: true, notice: null });
    try {
      afterStore(await host.shipFix(issueKey));
    } catch {
      set({ shipping: false, notice: { ok: false, message: 'Reprobase could not be reached. Try again.' } });
    }
  };
  const signInAs = async (engineer: string): Promise<void> => {
    if (state.shipping || engineer === state.view?.signedInAs) return;
    set({ shipping: true, notice: null });
    try {
      afterStore(await host.signInAs(engineer));
    } catch {
      set({ shipping: false, notice: { ok: false, message: 'Reprobase could not be reached. Try again.' } });
    }
  };
  const resetStore = async (): Promise<void> => {
    if (state.shipping) return;
    set({ shipping: true, notice: null, ...resetRun() });
    try {
      afterStore(await host.resetStore());
    } catch {
      set({ shipping: false, notice: { ok: false, message: 'Reprobase could not be reached. Try again.' } });
    }
  };

  const startOver = (): void => set({ ...resetRun(), faults: [], mystery: false });

  // ---- view ------------------------------------------------------------------------------------

  const btn = (label: Child[] | string, onClick: () => void, className: string, extra: Record<string, string> = {}, disabled = false): HTMLButtonElement => {
    const node = h('button', { className, attrs: { type: 'button', ...extra } }, typeof label === 'string' ? [label] : label);
    node.disabled = disabled;
    node.addEventListener('click', onClick);
    return node;
  };

  const customerPanel = (t: Tenant, total: number): HTMLElement =>
    h('section', { className: 'panel', attrs: { 'aria-labelledby': 'h-cust' } }, [
      h('h2', { text: '1. Pick a customer', attrs: { id: 'h-cust' } }),
      ...customers().map((c) =>
        btn(
          [h('span', { className: 'cust-top' }, [h('span', { text: c.name }), h('span', { className: 'mono', text: c.currency })]), h('span', { className: 'faint', text: `${c.plan} plan · ${c.seats} seats` })],
          () => pickCustomer(c.id),
          `choice cust${c.id === t.id ? ' on' : ''}`,
          { 'aria-pressed': String(c.id === t.id), 'data-key': `cust-${c.id}` },
          busy(),
        ),
      ),
      btn('Shuffle customers', shuffle, 'dashed', { 'data-key': 'shuffle' }, busy()),
      h('p', { className: 'faint', text: `Showing ${SHOWN} of ${total} Ledgerly customers. Each has its own hidden setup.` }),
    ]);

  const storePanel = (t: Tenant): HTMLElement => {
    const fmt = (minor: number): string => formatMoney(minor, t.currency);
    const full = fromUsdCents(invoiceTotalUsdCents(t), t.currency);
    const expired = state.faults.includes('expired_coupon') && !hidden();
    // Same arithmetic as the checkout, so the button shows exactly what gets charged.
    const due = expired ? full : Math.round((full * 75) / 100);
    const lines: Child[] = [];
    for (const line of t.invoice.lines) lines.push(h('span', { text: line.label }), h('span', { className: 'num', text: fmt(fromUsdCents(line.usdCents, t.currency)) }));
    lines.push(h('span', { className: 'faint', text: `Coupon ${expired ? 'FALL24' : 'WINTER25'}` }), h('span', { className: 'num faint', text: expired ? 'expired' : `−${fmt(full - due)}` }));
    lines.push(h('span', { className: 'total', text: 'Total' }), h('span', { className: 'num total', text: fmt(due) }));
    const chips = hidden() ? [] : FAULTS.filter((f) => state.faults.includes(f.id)).map((f) => h('span', { className: 'chip', text: `${f.short} (simulated)` }));
    const payLabel = state.phase === 'running' ? 'Paying…' : state.phase === 'done' ? 'Pay again' : `Pay ${fmt(due)}`;
    const children: Child[] = [
      h('h2', { className: 'quiet', text: `2. Ledgerly Pay, as ${t.name} sees it`, attrs: { id: 'h-store' } }),
      h('div', { className: 'inv-head' }, [h('span', { className: 'inv-no', text: `Invoice ${t.invoice.number}` }), h('span', { className: 'faint', text: 'Due in 14 days' })]),
      h('div', { className: 'lines' }, lines),
    ];
    if (chips.length > 0) children.push(h('div', { className: 'chips' }, chips));
    children.push(btn(payLabel, pay, 'pay', { 'data-key': 'pay' }, busy()));
    if (state.phase === 'done' && state.recording !== null) children.push(result(state.recording, t));
    return h('section', { className: 'browser', attrs: { 'aria-labelledby': 'h-store' } }, [
      h('div', { className: 'chrome' }, [h('span', { className: 'dot' }), h('span', { className: 'dot' }), h('span', { className: 'mono', text: `pay.ledgerly.example/${t.id}/${t.invoice.number}` })]),
      h('div', { className: 'store' }, children),
    ]);
  };

  const result = (rec: SessionRecording, t: Tenant): HTMLElement => {
    const bug = rec.outcome.bugs[0];
    const names = FAULTS.filter((f) => rec.faults.includes(f.id)).map((f) => f.short);
    const parts: Child[] = [h('strong', { text: bug === undefined ? 'It held up' : resultTitle(bug, rec.outcome.observed.charges.length) }), h('p', { text: rec.outcome.symptom })];
    const caught = bug === undefined ? predict(t, rec.faults)[0] : undefined;
    const fix = caught === undefined ? undefined : fixedBy(caught);
    if (caught !== undefined && fix !== undefined) parts.push(h('p', { className: 'fixed-note', text: `On 1.4 this mix would have been “${bugInfo(caught).title}”. The fix from ${fix.issueKey} is live, so it went through. Reset the store to bring the bug back.` }));
    else if (bug === undefined) parts.push(h('p', { text: sparedBecause(t, rec.faults) ?? (names.length === 0 ? 'Add some trouble and try again.' : 'This mix does not hit a planted bug. Try another.') }));
    if (names.length > 0 && (state.mystery || bug !== undefined)) parts.push(h('p', { className: 'cause', text: `Simulated trouble in this mix: ${names.join(' + ')}` }));
    return h('div', { className: `result ${bug === undefined ? 'good' : 'bad'}`, attrs: { role: 'status' } }, parts);
  };

  const describe = (e: CapturedEvent): string => [e.name, e.target ?? '', ...Object.entries(e.data).map(([k, v]) => `${k}=${String(v)}`)].filter((s) => s !== '').join('  ');

  const recorder = (): HTMLElement => {
    const shown = state.recording?.events.slice(0, state.shown) ?? [];
    const removed = shown.reduce((n, e) => n + Object.values(e.data).filter((v) => v === '[removed]').length, 0);
    const rows = shown.map((e, i) =>
      h('li', { className: `ev${e.causedBy !== undefined ? ' fault' : ''}${state.phase === 'running' && i === shown.length - 1 ? ' new' : ''}` }, [
        h('span', { className: 'faint', text: String(e.seq + 1).padStart(2, '0') }),
        h('span', { className: 'faint', text: `+${(e.atMs / 1000).toFixed(1)}s` }),
        h('span', { className: `kind k-${e.kind}`, text: e.kind }),
        h('span', { className: 'what', text: hidden() && e.causedBy !== undefined ? 'hidden trouble (revealed after Pay)' : describe(e) }),
      ]),
    );
    return h('section', { className: 'panel', attrs: { 'aria-labelledby': 'h-rec' } }, [
      h('div', { className: 'spread' }, [h('h2', { text: 'Session recorder', attrs: { id: 'h-rec' } }), h('span', { className: 'faint', text: `${shown.length} events · ${removed} personal fields stripped` })]),
      h('ol', { className: 'log', attrs: { 'aria-label': 'Recorded events' } }, rows.length > 0 ? rows : [h('li', { className: 'empty', text: 'Nothing recorded yet. Press Pay to start a session.' })]),
    ]);
  };

  const troublePanel = (t: Tenant): HTMLElement => {
    const hide = hidden();
    const items = FAULTS.map((f) => {
      const on = !hide && state.faults.includes(f.id);
      return btn(
        [h('span', { className: 'box', text: on ? '✓' : '', attrs: { 'aria-hidden': 'true' } }), h('span', { className: 'fault-text' }, [h('span', { className: 'sim', text: 'Simulated' }), h('span', { className: 'fault-label', text: f.label }), h('span', { className: 'faint', text: f.hint })])],
        () => toggleFault(f.id),
        `choice fault${on ? ' on' : ''}`,
        { 'aria-pressed': String(on), 'data-key': `fault-${f.id}` },
        busy(),
      );
    });
    const first = predict(t, state.faults, patched())[0];
    const unfixed = predict(t, state.faults)[0];
    const fix = unfixed === undefined ? undefined : fixedBy(unfixed);
    const spared = sparedBecause(t, state.faults);
    const hint = hide
      ? { kicker: 'Mystery mix', text: 'One to three hidden troubles. It might break, it might not.', loud: true }
      : first !== undefined
        ? { kicker: 'This mix will trigger', text: resultTitle(first, first === 'PAY-1' ? runSession({ tenant: t, faults: state.faults, seed: state.seed, build: 'buggy', patched: patched() }).outcome.observed.charges.length : 0), loud: true }
        : unfixed !== undefined && fix !== undefined
          ? { kicker: `Fixed by ${fix.issueKey}`, text: `${bugInfo(unfixed).title} no longer happens on ${state.view?.live.build ?? ''}`, loud: false }
        : spared !== undefined
          ? { kicker: 'Not for this customer', text: spared, loud: false }
          : { kicker: 'No known bug yet', text: 'Add more trouble, or press Pay anyway.', loud: false };
    const children: Child[] = [
      h('h2', { text: '3. Add trouble (simulated)', attrs: { id: 'h-faults' } }),
      h('p', { className: 'faint sim-note', text: 'Each trouble is injected into a simulated checkout run. No real network, card or customer is touched.' }),
    ];
    if (hide) children.push(h('p', { className: 'mystery', text: 'A mystery mix is loaded. Press Pay to find out what breaks. Tap any trouble to go back to picking your own.' }));
    children.push(...items, h('div', { className: `predict${hint.loud ? ' loud' : ''}` }, [h('span', { className: 'kicker', text: hint.kicker }), h('span', { className: 'predict-text', text: hint.text })]), btn('Surprise me', surprise, 'dashed', { 'data-key': 'surprise' }, busy()));
    return h('section', { className: 'panel', attrs: { 'aria-labelledby': 'h-faults' } }, children);
  };

  /** What production runs: 1.4 and its bugs, or 1.4 plus the fixes shipped since the last reset. */
  const liveStrip = (view: StoreView): HTMLElement => {
    const live = view.live;
    const head: Child[] = [
      h('span', { className: 'kicker', text: 'Ledgerly Pay in production' }),
      h('span', { className: 'build mono', text: `build ${live.build}` }),
      h('span', {
        className: 'live-text',
        text: live.fixes.length === 0
          ? `${BUGS.length} payment bugs are live. Break it, file it, reproduce it, then ship the fix.`
          : `Fixed: ${live.fixes.map((fix) => `${fix.title} (${fix.issueKey}, ${fix.via === 'terminal' ? 'from the terminal' : 'shipped here'})`).join(' · ')}. The same trouble no longer breaks it.`,
      }),
    ];
    if (live.fixes.length > 0) head.push(btn('Reset store to 1.4', () => void resetStore(), 'ghost small', { 'data-key': 'reset-store' }, state.shipping || busy()));
    const me = view.engineers.find((engineer) => engineer.id === view.signedInAs);
    const lead = view.engineers.find((engineer) => engineer.canShip);
    const who = h('div', { className: 'signed-in', attrs: { role: 'group', 'aria-label': 'Signed in as' } }, [
      h('span', { className: 'kicker', text: 'Signed in as' }),
      ...view.engineers.map((engineer) =>
        btn(
          [h('span', { className: 'who-name', text: engineer.name }), h('span', { className: 'faint', text: ` · ${engineer.role}` })],
          () => void signInAs(engineer.id),
          `who${engineer.id === view.signedInAs ? ' on' : ''}`,
          { 'aria-pressed': String(engineer.id === view.signedInAs), 'data-key': `who-${engineer.id}` },
          state.shipping,
        ),
      ),
      h('span', { className: `who-can${me?.canShip === true ? ' yes' : ' no'}`, text: me?.canShip === true ? 'Can ship fixes to production' : `Can see which runs pass and fail, cannot ship${lead === undefined ? '' : ` (only ${lead.name} can)`}` }),
    ]);
    const children: Child[] = [who, h('div', { className: 'live-head' }, head)];
    if (state.notice !== null) children.push(h('p', { className: `live-notice${state.notice.ok ? '' : ' bad'}`, text: state.notice.message, attrs: { role: 'status' } }));
    const open = view.tickets.filter((ticket) => ticket.bug !== null);
    if (open.length > 0) {
      children.push(
        h('ul', { className: 'tickets' }, open.map((ticket) => {
          const row: Child[] = [h('span', { className: 'issue mono', text: ticket.issueKey }), h('span', { className: 'ticket-title', text: ticket.title })];
          if (ticket.shipped) row.push(h('span', { className: 'tag good', text: 'Fix live' }));
          else if (ticket.capsuleId === null) row.push(h('span', { className: 'faint', text: 'Press Reproduce on the ticket first' }), btn('Open', () => host.openIssue(ticket.url), 'ghost small', { 'data-key': `open-${ticket.issueKey}` }));
          else {
            const allowed = me?.canShip === true;
            row.push(btn('Ship the fix', () => void ship(ticket.issueKey), 'go small', { 'data-key': `ship-${ticket.issueKey}`, ...(allowed ? {} : { title: `Only ${lead?.name ?? 'the code owner'} can ship` }) }, state.shipping || !allowed));
            if (!allowed) row.push(h('span', { className: 'faint', text: `Only ${lead?.name ?? 'the code owner'} (code owner) can ship. Open the ticket to see which runs pass and fail.` }), btn('Open', () => host.openIssue(ticket.url), 'ghost small', { 'data-key': `open-${ticket.issueKey}` }));
            else if (ticket.fixCommand !== null) row.push(h('span', { className: 'faint' }, ['or run ', h('code', { text: ticket.fixCommand }), ' in a terminal']));
          }
          return h('li', {}, row);
        })),
      );
    }
    return h('section', { className: `live-store${live.fixes.length > 0 ? ' patched' : ''}`, attrs: { 'aria-label': 'Ledgerly Pay in production' } }, children);
  };

  const filedCard = (): HTMLElement | null => {
    const rec = state.recording;
    if (state.phase !== 'done' || rec === null || rec.outcome.status !== 'bug') return null;
    if (state.filing) return h('section', { className: 'filed', attrs: { role: 'status' } }, [h('p', { text: 'Escalating to Jira…' })]);
    const filed = state.filed;
    if (filed === null) {
      return h('section', { className: 'filed', attrs: { role: 'status' } }, [
        h('span', { className: 'kicker', text: 'Escalate to Jira' }),
        h('p', { text: 'Pick the project this customer’s ticket goes to, then file it.' }),
        host.projectPicker(),
        btn('File in Jira', () => void file(), 'ghost', { 'data-key': 'file' }, host.project() === ''),
      ]);
    }
    if (!filed.ok || filed.issueKey === null) return h('section', { className: 'filed', attrs: { role: 'alert' } }, [h('p', { text: filed.message }), btn('Try again', () => void file(), 'ghost')]);
    const url = filed.url;
    return h('section', { className: 'filed', attrs: { role: 'status' } }, [
      h('span', { className: 'kicker', text: 'Filed in Jira' }),
      h('span', { className: 'issue', text: filed.issueKey }),
      h('p', { text: 'The ticket lists every way this customer differs from a healthy one, with personal data removed. Which of them matter? Press Reproduce to find out.' }),
      url === null ? h('p', { className: 'faint', text: filed.message }) : btn(`Open ${filed.issueKey} and press Reproduce`, () => host.openIssue(url), 'go', { 'data-key': 'open' }),
      btn('Break it another way', startOver, 'ghost', { 'data-key': 'again' }),
    ]);
  };

  return {
    steps(): HTMLElement {
      const filed = state.filed?.issueKey !== null && state.filed?.issueKey !== undefined;
      const fixed = (state.view?.live.fixes.length ?? 0) > 0;
      return h(
        'ol',
        { className: 'steps', attrs: { 'aria-label': 'Demo steps' } },
        ['Break it', 'Escalate', 'Shrink', 'Fix'].map((label, i) => h('li', { className: i === 0 || (i === 1 && filed) || (i === 3 && fixed) ? 'on' : '' }, [`${i + 1} ${label}`])),
      );
    },
    render(): HTMLElement {
      if (state.view === null) {
        return h('section', { className: 'panel' }, [h('p', { className: 'faint', text: state.failed ? 'The store could not be loaded. Reload the page to try again.' : 'Opening Ledgerly Pay…', attrs: { role: 'status' } })]);
      }
      const t = tenant();
      if (t === undefined) return h('section', { className: 'panel' }, [h('p', { text: 'The store has no customers.' })]);
      const filed = filedCard();
      return h('div', { className: 'break' }, [liveStrip(state.view), h('div', { className: 'cols' }, [
        h('div', { className: 'col side' }, [customerPanel(t, state.view.customers.length)]),
        h('div', { className: 'col mid' }, [storePanel(t), recorder()]),
        h('div', { className: 'col side' }, filed === null ? [troublePanel(t)] : [troublePanel(t), filed]),
      ])]);
    },
    async load(): Promise<void> {
      const first = state.view === null;
      try {
        const view = await host.loadStore();
        if (view === null && !first) return;
        state.view = view;
        state.failed = view === null;
        if (first && !customers().some((c) => c.id === state.tenantId)) state.tenantId = tenant()?.id ?? '';
      } catch {
        state.failed = true;
      }
      host.rerender();
    },
  };
}
