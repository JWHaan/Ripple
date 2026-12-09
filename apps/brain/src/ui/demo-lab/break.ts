/**
 * "Break the store" (Track A): the judge picks a Ledgerly customer, mixes in trouble and pays their
 * invoice in Ledgerly Pay. The checkout is pure and deterministic, so it runs right here in the page
 * and the session recorder streams instantly; a failure is then filed through the resolver
 * (placeOrder), which runs the same order again on the server and opens the Jira issue.
 */
import { BUGS, FAULTS, bugInfo, formatMoney, fromUsdCents, invoiceTotalUsdCents, predict, runSession, sparedBecause, type CapturedEvent, type FaultId, type SessionRecording, type Tenant } from '@ripple/store/checkout';
import type { DemoLabResult, OrderResult, StoreView } from '../../ui-contract.ts';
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
];

export interface BreakHost {
  /** The Jira project failing orders are filed in; empty until the judge picks one. */
  project(): string;
  /** The project picker, drawn where the filing card needs it. */
  projectPicker(): HTMLElement;
  live(): boolean;
  loadStore(): Promise<StoreView | null>;
  placeOrder(customer: string, triggers: readonly string[], projectKey: string): Promise<OrderResult>;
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

export function createBreakTheStore(host: BreakHost): { render(): HTMLElement; load(): Promise<void>; steps(): HTMLElement } {
  const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  const state: State = { view: null, failed: false, seed: 1 + Math.floor(random() * 999_999), tenantId: '', faults: ['wifi_drop_at_payment', 'double_click_pay'], mystery: false, phase: 'setup', recording: null, shown: 0, filing: false, filed: null };
  let timer: ReturnType<typeof setInterval> | undefined;

  const set = (patch: Partial<State>): void => {
    Object.assign(state, patch);
    host.rerender();
  };
  const resetRun = (): Partial<State> => {
    if (timer !== undefined) clearInterval(timer);
    return { phase: 'setup', recording: null, shown: 0, filed: null, filing: false };
  };
  const busy = (): boolean => state.phase === 'running' || state.filing;
  const hidden = (): boolean => state.mystery && state.phase !== 'done';

  const customers = (): Tenant[] => {
    const view = state.view;
    if (view === null) return [];
    const all = view.customers.flatMap((c): Tenant[] => (c.checkout === undefined ? [] : [{ id: c.id, name: c.label, plan: c.plan, ...c.checkout }]));
    return sample(all, state.seed, SHOWN);
  };
  const tenant = (): Tenant | undefined => {
    const shown = customers();
    return shown.find((c) => c.id === state.tenantId) ?? shown[0];
  };

  // ---- actions ---------------------------------------------------------------------------------

  const pickCustomer = (id: string): void => {
    if (!busy()) set({ ...resetRun(), tenantId: id });
  };
  const shuffle = (): void => {
    if (busy()) return;
    const seed = 1 + Math.floor(random() * 999_999);
    Object.assign(state, { ...resetRun(), seed, tenantId: '' });
    set({ tenantId: customers()[0]?.id ?? '' });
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
    const recording = runSession({ tenant: t, faults: state.faults, seed: state.seed, build: 'buggy' });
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
    const chips = hidden() ? [] : FAULTS.filter((f) => state.faults.includes(f.id)).map((f) => h('span', { className: 'chip', text: f.short }));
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
    const parts: Child[] = [h('strong', { text: bug === undefined ? 'It held up' : bugInfo(bug).title }), h('p', { text: rec.outcome.symptom })];
    if (bug === undefined) parts.push(h('p', { text: sparedBecause(t, rec.faults) ?? (names.length === 0 ? 'Add some trouble and try again.' : 'This mix does not hit a planted bug. Try another.') }));
    if (names.length > 0 && (state.mystery || bug !== undefined)) parts.push(h('p', { className: 'cause', text: `Trouble in this mix: ${names.join(' + ')}` }));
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
        [h('span', { className: 'box', text: on ? '✓' : '', attrs: { 'aria-hidden': 'true' } }), h('span', { className: 'fault-text' }, [h('span', { className: 'fault-label', text: f.label }), h('span', { className: 'faint', text: f.hint })])],
        () => toggleFault(f.id),
        `choice fault${on ? ' on' : ''}`,
        { 'aria-pressed': String(on), 'data-key': `fault-${f.id}` },
        busy(),
      );
    });
    const first = predict(t, state.faults)[0];
    const spared = sparedBecause(t, state.faults);
    const hint = hide
      ? { kicker: 'Mystery mix', text: 'Two or three hidden troubles. It might break, it might not.', loud: true }
      : first !== undefined
        ? { kicker: 'This mix will trigger', text: bugInfo(first).title, loud: true }
        : spared !== undefined
          ? { kicker: 'Not for this customer', text: spared, loud: false }
          : { kicker: 'No known bug yet', text: 'Add more trouble, or press Pay anyway.', loud: false };
    const children: Child[] = [h('h2', { text: '3. Add trouble', attrs: { id: 'h-faults' } })];
    if (hide) children.push(h('p', { className: 'mystery', text: 'A mystery mix is loaded. Press Pay to find out what breaks. Tap any trouble to go back to picking your own.' }));
    children.push(...items, h('div', { className: `predict${hint.loud ? ' loud' : ''}` }, [h('span', { className: 'kicker', text: hint.kicker }), h('span', { className: 'predict-text', text: hint.text })]), btn('Surprise me', surprise, 'dashed', { 'data-key': 'surprise' }, busy()));
    return h('section', { className: 'panel', attrs: { 'aria-labelledby': 'h-faults' } }, children);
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
      return h(
        'ol',
        { className: 'steps', attrs: { 'aria-label': 'Demo steps' } },
        ['Break it', 'Escalate', 'Shrink', 'Fix'].map((label, i) => h('li', { className: i === 0 || (i === 1 && filed) ? 'on' : '' }, [`${i + 1} ${label}`])),
      );
    },
    render(): HTMLElement {
      if (state.view === null) {
        return h('section', { className: 'panel' }, [h('p', { className: 'faint', text: state.failed ? 'The store could not be loaded. Reload the page to try again.' : 'Opening Ledgerly Pay…', attrs: { role: 'status' } })]);
      }
      const t = tenant();
      if (t === undefined) return h('section', { className: 'panel' }, [h('p', { text: 'The store has no customers.' })]);
      const filed = filedCard();
      return h('div', { className: 'cols' }, [
        h('div', { className: 'col side' }, [customerPanel(t, state.view.customers.length)]),
        h('div', { className: 'col mid' }, [storePanel(t), recorder()]),
        h('div', { className: 'col side' }, filed === null ? [troublePanel(t)] : [troublePanel(t), filed]),
      ]);
    },
    async load(): Promise<void> {
      try {
        const view = await host.loadStore();
        state.view = view;
        state.failed = view === null;
        state.tenantId = customers()[0]?.id ?? '';
      } catch {
        state.failed = true;
      }
      host.rerender();
    },
  };
}
