/**
 * Reprobase capsule panel on a Jira issue. Link a customer, press Reproduce, read the capsule.
 * Everything shown comes from the resolver; no model writes any of it, and the panel needs no Rovo.
 */
import { invoke } from '@forge/bridge';
import type { CapsuleConditionSource, CapsulePanelView, CapsulePhase, CapsuleProofRow, CapsuleResolverApi, CapsuleRunFailure, CapsuleSummary } from '../../ui-contract.ts';
import { button, copyRow, fact, formatDate, h, type Notice } from '../dom.ts';

type Linked = Extract<CapsulePanelView, { readonly link: unknown }>;

const STEPS: readonly { readonly phase: CapsulePhase; readonly label: string }[] = [
  { phase: 'capture', label: 'Capture' },
  { phase: 'strip', label: 'Strip' },
  { phase: 'confirm', label: 'Confirm' },
  { phase: 'shrink', label: 'Shrink' },
  { phase: 'prove', label: 'Prove' },
  { phase: 'exposure', label: 'Exposure' },
];

const FAILURE: Readonly<Record<CapsuleRunFailure, string>> = {
  not_reproducible: 'The customer’s state does not fail on this build. Nothing to shrink: the report may depend on something Reprobase does not capture.',
  baseline_fails: 'The healthy customer fails too, so the difference between them cannot explain the report.',
  redaction_sensitive: 'The failure disappears once secrets and personal data are stripped. Reprobase will not keep raw customer data, so no capsule was made.',
  plan_mismatch: 'The healthy customer is on a different plan, so the two cannot be compared.',
  timed_out: 'The last run stopped before it finished. Press Reproduce to try again.',
  source_unavailable: 'Reprobase could not read this customer from the state export (Live mode). Check the export, then press Reproduce again.',
  internal_error: 'The last run hit an internal error. Press Reproduce to try again.',
};

const OUTCOME: Readonly<Record<CapsuleProofRow['outcome'], string>> = {
  passes: 'passes',
  fails_same: 'still fails',
  fails_other: 'fails differently',
};

/** Hidden setup is what the customer has; a trigger is what happened during the run, and is simulated. */
const SOURCE: Readonly<Record<CapsuleConditionSource, string>> = {
  setup: 'Hidden setup',
  trigger: 'Trigger · simulated',
};

const sourceTag = (source: CapsuleConditionSource): HTMLElement => h('span', { className: 'source', attrs: { 'data-source': source }, text: SOURCE[source] });

const plural = (count: number, word: string): string => `${count} ${word}${count === 1 ? '' : 's'}`;

const POLL_MS = 1000;
const POLL_LIMIT = 330;
const REPLAY_MS = 1400;

async function call<M extends keyof CapsuleResolverApi>(method: M, payload: CapsuleResolverApi[M]['payload']): Promise<CapsuleResolverApi[M]['result']> {
  // The resolver returns exactly the contract's result type (apps/brain/src/ui-contract.ts).
  const response: unknown = await invoke(method, payload);
  return response as CapsuleResolverApi[M]['result'];
}

function requireElement(id: string): HTMLElement {
  const element = document.getElementById(id);
  if (element === null) throw new Error(`page has no #${id} element`);
  return element;
}

const root = requireElement('app');
const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;

let view: CapsulePanelView | null = null;
let notice: Notice | null = null;
let busy = false;
let chosenTenant = '';
let polls = 0;
let pollTimer: number | undefined;
/** Capsules whose shrink replay has played in this page. */
const replayed = new Set<string>();

function render(): void {
  const children: Node[] = [h('h1', { text: 'Reprobase' })];
  if (view === null) children.push(h('p', { className: 'lede', text: 'Loading…', attrs: { role: 'status' } }));
  else if (view.status === 'UNAVAILABLE') children.push(unavailableCard(view.message));
  else if (view.status === 'UNLINKED') children.push(unlinkedCard(view.tenants));
  else children.push(linkedCard(view));
  if (notice !== null) children.push(h('p', { className: 'notice', text: notice.text, attrs: { role: 'status', 'data-tone': notice.tone } }));
  root.replaceChildren(h('main', { className: 'page' }, children));
}

function unavailableCard(message: string): HTMLElement {
  return h('section', { className: 'card' }, [h('h2', { text: 'Reprobase is unavailable' }), h('p', { text: message }), button('Retry', () => void load(), 'secondary', busy)]);
}

function unlinkedCard(tenants: Extract<CapsulePanelView, { readonly status: 'UNLINKED' }>['tenants']): HTMLElement {
  const select = h('select', { attrs: { id: 'tenant', 'aria-describedby': 'tenant-hint' } }, [
    h('option', { text: 'Choose a customer…', attrs: { value: '' } }),
    ...tenants.map((tenant) => h('option', { text: `${tenant.label} — ${tenant.summary}`, attrs: { value: tenant.id } })),
  ]);
  select.value = chosenTenant;
  select.addEventListener('change', () => {
    chosenTenant = select.value;
    render();
  });
  return h('section', { className: 'card' }, [
    h('h2', { text: 'Which customer reported this?' }),
    h('div', { className: 'field' }, [
      h('label', { attrs: { for: 'tenant' }, text: 'Customer' }),
      select,
      h('p', { className: 'hint', attrs: { id: 'tenant-hint' }, text: 'Demo Lab mode: customers of Ledgerly, the demo SaaS.' }),
    ]),
    button('Link customer', () => void link(), 'primary', busy || chosenTenant === ''),
  ]);
}

function linkedCard(current: Linked): HTMLElement {
  const nodes: Node[] = [
    h('div', { className: 'row spread' }, [
      h('div', { className: 'customer' }, [h('span', { className: 'hint', text: 'Customer' }), h('strong', { text: current.link.tenantLabel })]),
      ...(current.status === 'READY' ? [button('Unlink', () => void unlink(), 'secondary', busy)] : []),
    ]),
  ];
  if (current.link.summary !== '') nodes.push(h('p', { className: 'hint', text: current.link.summary }));

  if (current.status === 'RUNNING') {
    nodes.push(stepper(current.phase));
    if (current.differences !== null) nodes.push(...liveShrink(current.differences, current.trail));
    nodes.push(h('p', { className: 'hint', attrs: { role: 'status' }, text: `${current.probes} scenario runs so far.` }));
  } else if (current.status === 'READY') {
    if (current.lastFailure !== null) nodes.push(h('p', { className: 'notice', attrs: { 'data-tone': 'warn' }, text: FAILURE[current.lastFailure] }));
    nodes.push(button(busy ? 'Starting…' : 'Reproduce', () => void reproduce(), 'primary', busy));
  } else {
    nodes.push(...capsuleBlock(current.capsule));
  }
  return h('section', { className: 'card' }, nodes);
}

function stepper(phase: CapsulePhase): HTMLElement {
  const at = STEPS.findIndex((step) => step.phase === phase);
  return h(
    'ol',
    { className: 'stepper', attrs: { 'aria-label': 'Progress' } },
    STEPS.map((step, index) => {
      const state = index < at || phase === 'done' ? 'done' : index === at ? 'current' : 'todo';
      return h('li', { className: state, text: step.label, attrs: state === 'current' ? { 'aria-current': 'step' } : {} });
    }),
  );
}

/** The shrink as it runs: the smallest set still failing the same way, and the way it got there. */
function liveShrink(differences: number, trail: readonly number[]): Node[] {
  const now = trail.at(-1) ?? differences;
  const steps = [differences, ...trail.filter((size) => size < differences)];
  return [
    h('p', { className: 'shrink', attrs: { 'aria-live': 'polite' } }, [
      h('span', { className: 'count', text: String(now) }),
      h('span', { text: ` of ${plural(differences, 'difference')} from a healthy customer still in play.` }),
    ]),
    ...(steps.length < 2 ? [] : [h('p', { className: 'trail mono', attrs: { 'aria-label': 'Shrink so far' }, text: steps.join(' → ') })]),
  ];
}

/** "2 from the customer's hidden setup, 1 trigger (simulated)". */
function sourceLine(capsule: CapsuleSummary): string {
  const setup = capsule.conditions.filter((condition) => condition.source === 'setup').length;
  const triggers = capsule.conditions.length - setup;
  const parts = [...(setup === 0 ? [] : [`${setup} from the customer’s hidden setup`]), ...(triggers === 0 ? [] : [`${plural(triggers, 'trigger')} picked for the run (simulated)`])];
  return parts.join(', ');
}

/** Exposure counts hidden setup only: other customers cannot share a trigger, only do it. */
function exposureText(capsule: CapsuleSummary, exposure: { readonly matched: number; readonly scanned: number }): string {
  const triggers = capsule.conditions.filter((condition) => condition.source === 'trigger').map((condition) => `“${condition.label}”`);
  const shared = `${exposure.matched} of ${exposure.scanned} other customers share ${triggers.length === 0 ? 'these conditions' : 'this hidden setup'}`;
  return triggers.length === 0 ? shared : `${shared}; any of them hits the bug after ${triggers.join(' and ')}`;
}

function capsuleBlock(capsule: CapsuleSummary): Node[] {
  const status = h('div', { className: 'status', attrs: { 'data-status': capsule.status } }, [
    h('strong', { text: capsule.status === 'fixed' ? 'Fixed' : capsule.status === 'regressed' ? 'Regressed' : 'Failing' }),
    h('span', { className: 'mono', text: capsule.id }),
  ]);
  const nodes: Node[] = [status];
  if (!capsule.intact) nodes.push(h('p', { className: 'notice', attrs: { 'data-tone': 'danger' }, text: 'This capsule no longer matches its hash. Treat it as tampered.' }));

  nodes.push(
    h('p', { className: 'shrink' }, [
      h('span', { className: 'count', attrs: { id: 'shrink-count' }, text: String(replayed.has(capsule.id) || reducedMotion ? capsule.conditions.length : capsule.differences) }),
      h('span', { text: ` of ${capsule.differences} differences from a healthy customer cause the failure.` }),
    ]),
    h('p', { className: 'hint', text: sourceLine(capsule) }),
    h(
      'ul',
      { className: 'chips', attrs: { 'aria-label': 'Minimal conditions' } },
      capsule.conditions.map((condition) =>
        h('li', { className: 'chip', attrs: { 'data-source': condition.source } }, [
          sourceTag(condition.source),
          h('span', { text: condition.label }),
          ...(condition.baselineLabel === null ? [] : [h('span', { className: 'was', text: `healthy: ${condition.baselineLabel}` })]),
          ...(condition.requires.length === 0 ? [] : [h('span', { className: 'was', text: `needs ${condition.requires.join(', ')}` })]),
        ]),
      ),
    ),
    h('p', { className: 'hint', text: `Ruled out: ${capsule.ruledOut}. ${capsule.probes} scenario runs on build ${capsule.build}${capsule.minimality === 'exhausted' ? '; the probe budget ran out, so the set may not be minimal' : ''}.` }),
  );

  nodes.push(
    h('div', { className: 'subsection' }, [
      h('h3', { text: capsule.scenario }),
      h('p', { className: 'mono', text: `${capsule.signature.errorClass}: ${capsule.signature.message}` }),
      h('p', { className: 'hint mono', text: `at ${capsule.signature.frame}` }),
      ...(capsule.secondFailures === 0 ? [] : [h('p', { className: 'hint', text: `${capsule.secondFailures} other failure${capsule.secondFailures === 1 ? '' : 's'} seen while shrinking; not part of this capsule.` })]),
    ]),
  );

  nodes.push(proofBlock(capsule));

  const badges: Node[] = [
    h('span', { className: 'badge', text: `Redacted: ${capsule.redaction.secretsRemoved} secrets removed, ${capsule.redaction.piiReplaced} personal values replaced` }),
  ];
  if (capsule.exposure !== null) {
    badges.push(h('span', { className: 'badge exposure', text: exposureText(capsule, capsule.exposure) }));
  }
  nodes.push(h('div', { className: 'row' }, badges));

  nodes.push(rerunBlock(capsule));

  nodes.push(
    h('div', { className: 'subsection' }, [
      h('h3', { text: 'Hand it to a developer' }),
      h('p', { className: 'hint', attrs: { id: 'cli-hint' }, text: 'Runs the capsule against a local build.' }),
      copyRow('cli', capsule.cliCommand, 'CLI command', 'cli-hint', (text, what) => void copy(text, what)),
      button('Copy fix prompt', () => void copy(capsule.fixPrompt, 'fix prompt'), 'secondary', false),
    ]),
  );

  nodes.push(
    h('details', {}, [
      h('summary', { text: 'Capsule details' }),
      h('dl', { className: 'facts' }, [
        fact('Hash', capsule.hash),
        fact('Customer', capsule.tenant),
        fact('Created', formatDate(capsule.createdAt)),
        fact('Took', `${capsule.durationMs} ms`),
        fact('Redacted fields', String(capsule.redaction.fields)),
      ]),
      button('Reproduce again', () => void reproduce(), 'secondary', busy),
    ]),
  );
  return nodes;
}

function proofBlock(capsule: CapsuleSummary): HTMLElement {
  const rows = capsule.proof.rows.map((row) =>
    h('tr', {}, [h('th', { attrs: { scope: 'row' }, text: row.removed.join(' + ') }), h('td', {}, [sourceTag(row.source)]), h('td', { className: row.outcome, text: OUTCOME[row.outcome] })]),
  );
  return h('div', { className: 'subsection' }, [
    h('div', { className: 'row spread' }, [
      h('h3', { text: 'Proof' }),
      h('span', { className: 'tag', attrs: { 'data-holds': String(capsule.proof.holds) }, text: capsule.proof.holds ? 'Holds' : 'Does not hold' }),
    ]),
    h('table', { className: 'proof' }, [
      h('caption', { className: 'hint', text: 'Each condition removed on its own: the failure must stop.' }),
      h('thead', {}, [h('tr', {}, [h('th', { attrs: { scope: 'col' }, text: 'Removed' }), h('th', { attrs: { scope: 'col' }, text: 'From' }), h('th', { attrs: { scope: 'col' }, text: 'Result' })])]),
      h('tbody', {}, rows),
    ]),
    h('p', { className: 'hint', text: `With every condition in place it failed ${capsule.proof.flakeFailures} of ${capsule.proof.flakeRuns} runs.` }),
  ]);
}

function rerunBlock(capsule: CapsuleSummary): HTMLElement {
  const history =
    capsule.reruns.length === 0
      ? h('p', { className: 'hint', text: 'Not rerun yet.' })
      : h(
          'ul',
          { className: 'list reruns' },
          [...capsule.reruns].reverse().map((entry) =>
            h('li', {}, [
              h('span', { className: entry.outcome, text: `${entry.build}${entry.commit === null ? '' : ` @ ${entry.commit.slice(0, 12)}`}: ${OUTCOME[entry.outcome]}` }),
              h('span', { className: 'hint', text: formatDate(entry.at) }),
            ]),
          ),
        );
  return h('div', { className: 'subsection' }, [
    h('h3', { text: 'Rerun' }),
    h('div', { className: 'row' }, capsule.builds.map((build) => button(`Run on ${build}`, () => void rerunOn(build), 'secondary', busy))),
    history,
  ]);
}

/** Counts the differences down to the minimal set, once per capsule. Skipped for reduced motion. */
function replay(capsule: CapsuleSummary): void {
  if (replayed.has(capsule.id)) return;
  replayed.add(capsule.id);
  if (reducedMotion) return;
  const from = capsule.differences;
  const to = capsule.conditions.length;
  const start = performance.now();
  const frame = (time: number): void => {
    const t = Math.min(1, (time - start) / REPLAY_MS);
    const eased = 1 - (1 - t) ** 3;
    const counter = document.getElementById('shrink-count');
    if (counter !== null) counter.textContent = String(Math.round(from - (from - to) * eased));
    if (t < 1) requestAnimationFrame(frame);
  };
  requestAnimationFrame(frame);
}

function show(next: CapsulePanelView): void {
  view = next;
  render();
  if (next.status === 'CAPSULE') replay(next.capsule);
  schedulePoll();
}

function schedulePoll(): void {
  window.clearTimeout(pollTimer);
  if (view?.status !== 'RUNNING') {
    polls = 0;
    return;
  }
  if (polls >= POLL_LIMIT) {
    notice = { tone: 'info', text: 'Still running. Reload the panel to check again.' };
    render();
    return;
  }
  polls += 1;
  pollTimer = window.setTimeout(() => void poll(), POLL_MS);
}

async function poll(): Promise<void> {
  try {
    show(await call('getCapsule', {}));
  } catch {
    schedulePoll();
  }
}

async function load(): Promise<void> {
  busy = true;
  render();
  try {
    const next = await call('getCapsule', {});
    busy = false;
    show(next);
  } catch {
    busy = false;
    show({ status: 'UNAVAILABLE', message: 'Reprobase could not be reached. Try again.' });
  }
}

async function act(pending: string, run: () => Promise<{ readonly ok: boolean; readonly message: string; readonly view: CapsulePanelView }>): Promise<void> {
  busy = true;
  notice = { tone: 'info', text: pending };
  render();
  try {
    const result = await run();
    notice = { tone: result.ok ? 'ok' : 'danger', text: result.message };
    busy = false;
    show(result.view);
  } catch {
    notice = { tone: 'danger', text: 'Reprobase could not be reached. Try again.' };
    busy = false;
    render();
  }
}

const link = (): Promise<void> => act('Linking…', () => call('linkTenant', { tenantId: chosenTenant }));
const unlink = (): Promise<void> => act('Unlinking…', () => call('unlinkTenant', {}));
const reproduce = (): Promise<void> => act('Starting…', () => call('reproduce', {}));
const rerunOn = (build: string): Promise<void> => act(`Running on ${build}…`, () => call('rerun', { build }));

async function copy(text: string, what: string): Promise<void> {
  try {
    await navigator.clipboard.writeText(text);
    notice = { tone: 'ok', text: `Copied the ${what}.` };
  } catch {
    notice = { tone: 'danger', text: `Copy was blocked. Select the ${what} and copy it by hand.` };
  }
  render();
}

render();
void load();
