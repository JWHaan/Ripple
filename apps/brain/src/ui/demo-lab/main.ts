/**
 * Reprobase Demo Lab (Jira global page). First Break the store (break.ts): pay a Ledgerly invoice
 * with trouble mixed in, and a failure escalates to a Jira issue. Below it: seed prepared demo
 * issues, build a customer in the Tenant Builder (a failure on 1.4 escalates by itself), reset.
 * Everything it shows comes from the resolver; no model writes any of it.
 */
import { invoke, router } from '@forge/bridge';
import type { BuilderConditionView, BuilderRun, BuilderState, BuilderView, DemoBug, DemoLabResolverApi, DemoLabResult, DemoLabView } from '../../ui-contract.ts';
import { button, h, type Notice } from '../dom.ts';
import { createBreakTheStore } from './break.ts';
import { rememberedProject } from './project.ts';

type Ready = Extract<DemoLabView, { readonly status: 'READY' }>;

const AREAS: Readonly<Record<string, string>> = {
  approvals: 'Approvals',
  identity: 'Identity',
  invoicing: 'Invoicing',
  currency: 'Currency',
  exports: 'Exports',
  integrations: 'Integrations',
  jobs: 'Background jobs',
  workspace: 'Workspace',
  triggers: 'Triggers (simulated)',
};

const isBug = (value: string): value is DemoBug => value === 'bug1' || value === 'bug2' || value === 'bug3';

const START: BuilderState = { bug: 'bug1', seed: 101, overrides: {} };

async function call<M extends keyof DemoLabResolverApi>(method: M, payload: DemoLabResolverApi[M]['payload']): Promise<DemoLabResolverApi[M]['result']> {
  // The resolver returns exactly the contract's result type (apps/brain/src/ui-contract.ts).
  const response: unknown = await invoke(method, payload);
  return response as DemoLabResolverApi[M]['result'];
}

function requireElement(id: string): HTMLElement {
  const element = document.getElementById(id);
  if (element === null) throw new Error(`page has no #${id} element`);
  return element;
}

const root = requireElement('app');

let lab: DemoLabView | null = null;
let builder: BuilderView | null = null;
let run: BuilderRun | null = null;
let project = '';
let notice: Notice | null = null;
let busy = false;

const store = createBreakTheStore({
  project: () => project,
  projectPicker: () => (lab !== null && lab.status === 'READY' ? projectPicker(lab, 'store-project') : h('p', { className: 'hint', text: 'Loading your Jira projects…' })),
  live: () => lab !== null && lab.status === 'READY' && lab.mode === 'LIVE',
  loadStore: () => call('getStore', {}),
  placeOrder: (customer, triggers, projectKey) => call('placeOrder', { customer, triggers, projectKey }),
  shipFix: (issueKey) => call('shipFix', { issueKey }),
  signInAs: (engineer) => call('signInAs', { engineer }),
  resetStore: () => call('resetStore', {}),
  labChanged: (result) => {
    lab = result.view;
  },
  openIssue: (url) => void router.open(url),
  rerender: () => render(),
});

/** The element that had focus, by its data-key (or its text), so a re-render can give it back. */
function focusKey(): string | null {
  const active = document.activeElement;
  if (!(active instanceof HTMLElement) || active === document.body) return null;
  return active.dataset['key'] ?? active.id ?? null;
}

function restoreFocus(key: string | null): void {
  if (key === null || key === '') return;
  const again = [...root.querySelectorAll<HTMLElement>('button, select')].find((el) => (el.dataset['key'] ?? el.id) === key);
  if (again !== undefined && !(again instanceof HTMLButtonElement && again.disabled)) again.focus();
}

function render(): void {
  const focused = focusKey();
  const log = root.querySelector('.log');
  const atBottom = log === null || log.scrollTop + log.clientHeight >= log.scrollHeight - 8;

  const more: Node[] = [howTo()];
  if (lab === null) more.push(h('p', { className: 'lede', text: 'Loading…', attrs: { role: 'status' } }));
  else if (lab.status === 'UNAVAILABLE') more.push(h('section', { className: 'card' }, [h('h2', { text: 'Reprobase is unavailable' }), h('p', { text: lab.message }), button('Retry', () => void load(), 'secondary', busy)]));
  else more.push(seedCard(lab), builderCard(lab));
  if (notice !== null) more.push(h('p', { className: 'notice', text: notice.text, attrs: { role: 'status', 'data-tone': notice.tone } }));

  const top: Node[] = [
    h('div', { className: 'intro' }, [
      h('div', {}, [
        h('h1', { text: 'Break the store' }),
        h('p', {
          className: 'lede',
          text: 'Ledgerly is a demo invoicing app with 200 customers, each with their own hidden setup. Pick one, mix in some trouble and pay their invoice. If it breaks, the customer’s ticket lands in Jira, and Reprobase finds out why.',
        }),
      ]),
    ]),
  ];
  if (lab !== null && lab.status === 'READY' && lab.mode === 'LIVE') top.push(liveBanner());
  top.push(store.render());

  root.replaceChildren(
    h('div', { className: 'lab' }, [
      h('header', { className: 'bar' }, [h('span', { className: 'brand', text: 'Reprobase · Demo Lab' }), store.steps()]),
      h('main', { className: 'wrap' }, top),
      h('main', { className: 'page more' }, more),
    ]),
  );

  const after = root.querySelector('.log');
  if (after !== null && atBottom) after.scrollTop = after.scrollHeight;
  restoreFocus(focused);
}

/** In Live mode the capsule panel reads the customer's real state, so demo issues would only mislead. */
function liveBanner(): HTMLElement {
  return h('p', {
    className: 'notice',
    attrs: { role: 'status', 'data-tone': 'warn' },
    text: 'Live mode is on: the capsule panel reads your own state export, so Seed demo and escalation are off. A Jira administrator can switch back to Demo Lab on the Ripple admin page. The Tenant Builder still runs against Ledgerly.',
  });
}

function howTo(): HTMLElement {
  const steps = [
    'Break the store above: pick a customer, add trouble, press Pay. When it breaks, the customer’s ticket is filed in Jira by itself (the first time, pick the project it goes to).',
    'Open the ticket and press Reproduce in the Reprobase panel. It shrinks 15 to 35 differences from a healthy customer down to the 3 that cause the bug, proves each one is needed, and counts the other customers exposed.',
    'Press Run on 1.5: the capsule turns Fixed. Run on 1.4: Regressed.',
    'Want more? Seed demo opens prepared tickets for Ledgerly’s approval and export bugs, and the Tenant Builder lets you build a customer setting by setting.',
  ];
  return h('section', { className: 'card howto', attrs: { 'aria-labelledby': 'howto' } }, [
    h('h2', { attrs: { id: 'howto' }, text: 'How to evaluate (about 3 minutes)' }),
    h('ol', {}, steps.map((step) => h('li', { text: step }))),
    h('p', { className: 'hint', text: 'Everything here runs inside this Jira app against Ledgerly, a demo invoicing SaaS. No AI model decides any result.' }),
  ]);
}

function projectPicker(current: Ready, id = 'project'): HTMLElement {
  const select = h('select', { attrs: { id, 'aria-describedby': `${id}-hint` } }, [
    h('option', { text: 'Choose a project…', attrs: { value: '' } }),
    ...current.projects.map((option) => h('option', { text: `${option.name} (${option.key})`, attrs: { value: option.key } })),
  ]);
  select.value = project;
  select.addEventListener('change', () => {
    project = select.value;
    render();
  });
  const hint = current.projectsError ?? 'Demo issues are created as you, in a project where you can create issues.';
  return h('div', { className: 'field' }, [h('label', { attrs: { for: id }, text: 'Project' }), select, h('p', { className: 'hint', attrs: { id: `${id}-hint` }, text: hint })]);
}

function seedCard(current: Ready): HTMLElement {
  const issues =
    current.issues.length === 0
      ? h('p', { className: 'hint', text: 'No demo issues yet.' })
      : h(
          'ul',
          { className: 'list' },
          current.issues.map((issue) => {
            const open = h('button', { className: 'link', text: `${issue.issueKey} · ${issue.summary}`, attrs: { type: 'button' } });
            open.addEventListener('click', () => void router.open(issue.url));
            return h('li', {}, [open, h('span', { className: 'hint', text: issue.source === 'seed' ? 'Seeded escalation' : issue.source === 'store' ? 'Escalated from a store order' : 'Escalated from the Tenant Builder' })]);
          }),
        );
  return h('section', { className: 'card' }, [
    h('h2', { text: 'Demo issues' }),
    projectPicker(current),
    h('div', { className: 'row' }, [
      button(busy ? 'Working…' : 'Seed demo', () => void act('Opening demo issues…', () => call('seed', { projectKey: project })), 'primary', busy || project === '' || current.mode === 'LIVE'),
      button('Reset demo', () => void act('Resetting…', () => call('reset', {})).then(() => store.load()), 'secondary', busy || current.issues.length === 0),
    ]),
    h('p', { className: 'hint', text: 'Reset clears every demo issue’s capsule so you can press Reproduce again. It deletes no Jira issue.' }),
    h('p', { className: 'hint', text: 'Tip for fresh installs: open the issue, click the Apps icon next to the issue title, and open the Reprobase capsule panel.' }),
    issues,
  ]);
}

function builderCard(current: Ready): HTMLElement {
  const nodes: Node[] = [h('h2', { text: 'Tenant Builder' })];
  const bugSelect = h('select', { attrs: { id: 'bug' } }, current.bugs.map((option) => h('option', { text: option.title, attrs: { value: option.id } })));
  bugSelect.value = builder?.state.bug ?? START.bug;
  bugSelect.addEventListener('change', () => void updateBuilder({ bug: isBug(bugSelect.value) ? bugSelect.value : 'bug1', seed: builder?.state.seed ?? START.seed, overrides: {} }));
  nodes.push(h('div', { className: 'field' }, [h('label', { attrs: { for: 'bug' }, text: 'Report to recreate' }), bugSelect]));

  if (builder === null) {
    nodes.push(h('p', { className: 'hint', text: 'Loading the customer…' }));
    return h('section', { className: 'card' }, nodes);
  }
  const view = builder;
  nodes.push(
    h('p', {}, [h('strong', { text: view.customer }), h('span', { className: 'hint', text: ` · scenario: ${view.scenario}` })]),
    h('div', { className: 'row' }, [
      button('Surprise me', () => void surpriseMe(view.state.bug), 'secondary', busy),
      button('Start over', () => void updateBuilder({ ...view.state, overrides: {} }), 'secondary', busy || view.changed === 0),
      h('span', { className: 'hint', text: `${view.changed} setting${view.changed === 1 ? '' : 's'} changed from a healthy customer` }),
    ]),
  );

  const runs = h('div', { className: 'row' }, current.builds.map((build) => button(`Run on ${build}`, () => void runOn(build), build === '1.4' ? 'primary' : 'secondary', busy)));
  nodes.push(runs);
  if (run !== null) {
    nodes.push(
      run.ok
        ? h('p', { className: 'notice', attrs: { 'data-tone': 'ok' }, text: `Passes on ${run.build}.` })
        : h('p', { className: 'notice', attrs: { 'data-tone': 'danger' }, text: `Fails on ${run.build}: ${run.failure?.errorClass ?? 'Error'}: ${run.failure?.message ?? ''}` }),
    );
  }
  const escalation =
    current.mode === 'LIVE'
      ? 'Live mode is on, so failing runs are not escalated.'
      : project === ''
        ? 'Choose a project above, and a failing run on 1.4 escalates to a Jira issue by itself.'
        : `A failing run on 1.4 opens an issue in ${project} by itself: linked to this customer, listing the differences from a healthy customer with personal data removed.`;
  nodes.push(h('p', { className: 'hint', text: escalation }));
  nodes.push(conditionTable(view.conditions));
  return h('section', { className: 'card' }, nodes);
}

function conditionTable(conditions: readonly BuilderConditionView[]): HTMLElement {
  const groups = new Map<string, BuilderConditionView[]>();
  for (const condition of conditions) groups.set(condition.area, [...(groups.get(condition.area) ?? []), condition]);
  return h(
    'div',
    { className: 'conditions' },
    [...groups].map(([area, items]) =>
      h('fieldset', {}, [
        h('legend', { text: AREAS[area] ?? area }),
        ...items.map((condition) => {
          const id = `c-${condition.id.replace(/[^a-z0-9]/gi, '-')}`;
          const select = h('select', { attrs: { id } }, condition.options.map((option, index) => h('option', { text: option, attrs: { value: String(index) } })));
          select.value = String(condition.value);
          select.disabled = busy;
          select.addEventListener('change', () => void setCondition(condition, Number(select.value)));
          const changed = condition.value !== condition.baseline;
          return h('div', { className: changed ? 'condition changed' : 'condition' }, [
            h('label', { attrs: { for: id }, text: `${condition.name}${condition.derived ? ' (from records)' : condition.trigger ? ' (simulated)' : ''}` }),
            select,
            ...(changed ? [h('span', { className: 'hint', text: `healthy: ${condition.options[condition.baseline] ?? ''}` })] : []),
          ]);
        }),
      ]),
    ),
  );
}

async function updateBuilder(state: BuilderState): Promise<void> {
  busy = true;
  run = null;
  render();
  try {
    const next = await call('builder', { state });
    if (next === null) notice = { tone: 'danger', text: 'Reprobase refused that customer.' };
    else builder = next;
  } catch {
    notice = { tone: 'danger', text: 'Reprobase could not be reached. Try again.' };
  } finally {
    busy = false;
    render();
  }
}

function setCondition(condition: BuilderConditionView, index: number): Promise<void> {
  if (builder === null) return Promise.resolve();
  const overrides: Record<string, number> = { ...builder.state.overrides };
  if (index === condition.baseline) delete overrides[condition.id];
  else overrides[condition.id] = index;
  return updateBuilder({ ...builder.state, overrides });
}

async function surpriseMe(bug: DemoBug): Promise<void> {
  busy = true;
  run = null;
  render();
  try {
    const next = await call('surprise', { bug });
    if (next !== null) {
      builder = next;
      notice = { tone: 'info', text: `A new customer with ${next.changed} changed settings. Run it on 1.4.` };
    }
  } catch {
    notice = { tone: 'danger', text: 'Reprobase could not be reached. Try again.' };
  } finally {
    busy = false;
    render();
  }
}

async function runOn(build: string): Promise<void> {
  if (builder === null) return;
  busy = true;
  render();
  try {
    const result = await call('runScenario', { state: builder.state, build, projectKey: project });
    run = result?.run ?? null;
    if (result === null) notice = { tone: 'danger', text: 'Reprobase refused that run.' };
    else if (result.escalation !== null) {
      lab = result.escalation.view;
      notice = { tone: result.escalation.ok ? 'ok' : 'danger', text: result.escalation.message };
    }
  } catch {
    notice = { tone: 'danger', text: 'Reprobase could not be reached. Try again.' };
  } finally {
    busy = false;
    render();
  }
}

async function act(pending: string, task: () => Promise<DemoLabResult>): Promise<void> {
  busy = true;
  notice = { tone: 'info', text: pending };
  render();
  try {
    const result = await task();
    lab = result.view;
    notice = { tone: result.ok ? 'ok' : 'danger', text: result.message };
  } catch {
    notice = { tone: 'danger', text: 'Reprobase could not be reached. Try again.' };
  } finally {
    busy = false;
    render();
  }
}

async function load(): Promise<void> {
  busy = true;
  render();
  try {
    lab = await call('getLab', {});
    if (lab.status === 'READY' && project === '') project = rememberedProject(lab.projects, lab.issues);
  } catch {
    lab = { status: 'UNAVAILABLE', message: 'Reprobase could not be reached. Try again.' };
  } finally {
    busy = false;
    render();
  }
  if (lab.status === 'READY' && builder === null) await updateBuilder(START);
}

render();
void load();
void store.load();
// Coming back from the Jira issue or from a terminal: a fix may have shipped meanwhile.
window.addEventListener('focus', () => void store.load());
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') void store.load();
});
