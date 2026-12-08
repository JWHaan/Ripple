import { invoke } from '@forge/bridge';
import type { AdminResolverApi, AdminSettings, AdminView } from '../../ui-contract.ts';
import { button, copyRow, fact, field, formatDate, h, type Notice } from '../dom.ts';
import { agentAccessCard, loadAgentAccess, type AgentHost } from './agents.ts';
import { loadReprobase, reprobaseCard } from './reprobase.ts';

type Pairing = Extract<AdminView, { readonly status: 'READY' }>['pairing'];

/** The pairing code as shown once, with its expiry. Held only until it expires or the page closes. */
interface Issued {
  readonly connection: string;
  readonly expiresAt: string;
}

/** Settings as typed. Kept separately so an edit survives any re-render. */
interface Draft {
  readonly riskProjectKey: string;
  readonly issueType: string;
  readonly overrideStatus: string;
  readonly riskOfficers: string;
}

/** Typed wrapper: only the methods declared in AdminResolverApi can be called. */
async function call<M extends keyof AdminResolverApi>(method: M, payload: AdminResolverApi[M]['payload']): Promise<AdminResolverApi[M]['result']> {
  // The resolver returns exactly the contract's result type (apps/brain/src/ui-contract.ts).
  const response: unknown = await invoke(method, payload);
  return response as AdminResolverApi[M]['result'];
}

function requireElement(id: string): HTMLElement {
  const element = document.getElementById(id);
  if (element === null) throw new Error(`page has no #${id} element`);
  return element;
}

const root = requireElement('app');

let view: AdminView | null = null;
let draft: Draft = { riskProjectKey: '', issueType: 'Task', overrideStatus: '', riskOfficers: '' };
let notice: Notice | null = null;
let busy = false;
let issued: Issued | null = null;
let confirmingUnpair = false;
let unpairFailed = false;
let timer: number | undefined;

const draftOf = (settings: AdminSettings): Draft => ({
  riskProjectKey: settings.riskProjectKey,
  issueType: settings.issueType,
  overrideStatus: settings.overrideStatus,
  riskOfficers: settings.riskOfficers.join('\n'),
});

const settingsFrom = (current: Draft): AdminSettings => ({
  riskProjectKey: current.riskProjectKey.trim(),
  issueType: current.issueType.trim(),
  overrideStatus: current.overrideStatus.trim(),
  riskOfficers: current.riskOfficers
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line !== ''),
});

/** What the agent section may do to the page around it. */
const agentHost: AgentHost = {
  isBusy: () => busy,
  render: () => render(),
  notify: (next) => {
    notice = next;
    render();
  },
  copy: (text, what) => void copy(text, what),
  run: async (progress, task) => {
    busy = true;
    notice = { tone: 'info', text: progress };
    render();
    notice = await task();
    busy = false;
    render();
  },
};

function render(): void {
  const children: Node[] = [
    h('h1', { text: 'Ripple admin' }),
    h('p', { className: 'lede', text: 'Pair this Jira site with a Ripple Gate workspace, set how risk overrides are approved, and decide which AI agents may ask Ripple for help, and set up Reprobase.' }),
  ];
  if (view === null) {
    children.push(h('p', { className: 'lede', text: 'Loading Ripple admin…', attrs: { role: 'status' } }));
  } else if (view.status === 'READY') {
    children.push(pairingCard(view.pairing), settingsCard(), agentAccessCard(agentHost, view.pairing.status === 'ACTIVE'), reprobaseCard(agentHost));
  } else if (view.status === 'FORBIDDEN') {
    children.push(h('section', { className: 'card' }, [h('h2', { text: 'Not available' }), h('p', { text: view.message })]));
  } else {
    const retry = button('Retry', () => void load(), 'secondary', busy);
    children.push(h('section', { className: 'card' }, [h('h2', { text: 'Ripple is unavailable' }), h('p', { text: view.message }), retry]));
  }
  if (notice !== null) {
    children.push(h('p', { className: 'notice', text: notice.text, attrs: { role: 'status', 'data-tone': notice.tone } }));
  }
  root.replaceChildren(h('main', { className: 'page' }, children));
}

function pairingCard(pairing: Pairing): HTMLElement {
  const nodes: Node[] = [
    h('h2', { text: 'Pairing' }),
    h('dl', { className: 'facts' }, [
      fact('Status', pairing.status),
      fact('Workspace', pairing.workspaceUuid ?? 'None'),
      fact('Paired', pairing.pairedAt === null ? 'Not paired' : formatDate(pairing.pairedAt)),
    ]),
    codeSection(pairing),
  ];
  if (pairing.status !== 'UNPAIRED') nodes.push(unpairSection());
  return h('section', { className: 'card' }, nodes);
}

function codeSection(pairing: Pairing): HTMLElement {
  const nodes: Node[] = [h('h3', { text: 'Pairing code' })];
  if (pairing.status === 'ACTIVE') {
    nodes.push(h('p', { className: 'hint', text: 'This site is already paired. Unpair it before generating a new code.' }));
  } else {
    nodes.push(
      h('p', { className: 'hint', text: 'A new code replaces any code not yet used. Paste the connection string into Ripple’s settings page in the Bitbucket workspace.' }),
      button('Generate pairing code', () => void generate(), 'primary', busy),
    );
    if (issued !== null) nodes.push(issuedBlock(issued));
  }
  return h('div', { className: 'subsection' }, nodes);
}

function issuedBlock(current: Issued): HTMLElement {
  return h('div', { className: 'issued' }, [
    h('label', { attrs: { for: 'connection' }, text: 'Connection string (shown once)' }),
    copyRow('connection', current.connection, 'connection string', 'countdown', (text, what) => void copy(text, what)),
    h('p', { className: 'hint', attrs: { id: 'countdown' }, text: countdownLabel(remainingMs(current.expiresAt)) }),
  ]);
}

function unpairSection(): HTMLElement {
  const nodes: Node[] = [h('h3', { text: 'Unpair' })];
  if (!confirmingUnpair && !unpairFailed) {
    nodes.push(button('Unpair…', () => {
      confirmingUnpair = true;
      render();
    }, 'secondary', busy));
  }
  if (confirmingUnpair) {
    nodes.push(
      h('p', { text: 'Unpairing stops Ripple from accepting Gate for this site, and asks Gate to drop its side of the pairing. Only a Jira administrator should do this.' }),
      h('div', { className: 'row' }, [
        button('Confirm unpair', () => void unpair(false), 'danger', busy),
        button('Cancel', () => {
          confirmingUnpair = false;
          render();
        }, 'secondary', busy),
      ]),
    );
  }
  if (unpairFailed) {
    nodes.push(
      h('p', { className: 'hint', text: 'Gate did not confirm the unpair, so this site still holds the pairing. Force only if the Gate app has been removed or can never be reached: Gate keeps its own pairing until it is cleared there.' }),
      button('Force unpair', () => void unpair(true), 'danger', busy),
    );
  }
  return h('div', { className: 'subsection' }, nodes);
}

function settingsCard(): HTMLElement {
  const project = h('input', { attrs: { id: 'risk-project', name: 'riskProjectKey', type: 'text', autocomplete: 'off', spellcheck: 'false', 'aria-describedby': 'risk-project-hint' } });
  project.value = draft.riskProjectKey;
  project.addEventListener('input', () => {
    draft = { ...draft, riskProjectKey: project.value };
  });

  const issueType = h('input', { attrs: { id: 'issue-type', name: 'issueType', type: 'text', autocomplete: 'off', spellcheck: 'false', 'aria-describedby': 'issue-type-hint' } });
  issueType.value = draft.issueType;
  issueType.addEventListener('input', () => {
    draft = { ...draft, issueType: issueType.value };
  });

  const overrideStatus = h('input', { attrs: { id: 'override-status', name: 'overrideStatus', type: 'text', autocomplete: 'off', spellcheck: 'false', 'aria-describedby': 'override-status-hint' } });
  overrideStatus.value = draft.overrideStatus;
  overrideStatus.addEventListener('input', () => {
    draft = { ...draft, overrideStatus: overrideStatus.value };
  });

  const officers = h('textarea', { attrs: { id: 'risk-officers', name: 'riskOfficers', rows: '4', spellcheck: 'false', autocomplete: 'off', 'aria-describedby': 'risk-officers-hint' } });
  officers.value = draft.riskOfficers;
  officers.addEventListener('input', () => {
    draft = { ...draft, riskOfficers: officers.value };
  });

  for (const control of [project, issueType, overrideStatus, officers]) control.disabled = busy;

  const submit = h('button', { className: 'primary', text: busy ? 'Saving…' : 'Save settings', attrs: { type: 'submit' } });
  submit.disabled = busy;

  const form = h('form', { className: 'settings', attrs: { novalidate: '' } }, [
    field('risk-project', 'Risk project key', 'Jira project that receives override tickets.', project),
    field('issue-type', 'Issue type', 'Used for override tickets and consent tasks.', issueType),
    field('override-status', 'Override status name', 'The Jira status a risk officer moves the ticket to. Empty means nobody can override.', overrideStatus),
    field('risk-officers', 'Risk officer account IDs', 'One Atlassian account ID per line. Empty means nobody can override.', officers),
    h('div', { className: 'actions' }, [submit]),
  ]);
  form.addEventListener('submit', (event) => {
    event.preventDefault();
    if (!busy) void save();
  });

  return h('section', { className: 'card' }, [h('h2', { text: 'Override settings' }), form]);
}

function remainingMs(expiresAt: string): number {
  return Date.parse(expiresAt) - Date.now();
}

/** A NaN or past expiry both count as expired. */
function countdownLabel(remaining: number): string {
  if (!(remaining > 0)) return 'Expired. Generate a new code.';
  const seconds = Math.ceil(remaining / 1000);
  return `Expires in ${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
}

function startTicking(): void {
  stopTicking();
  timer = window.setInterval(tick, 1000);
}

function stopTicking(): void {
  if (timer !== undefined) window.clearInterval(timer);
  timer = undefined;
}

function tick(): void {
  const current = issued;
  if (current === null) {
    stopTicking();
    return;
  }
  const remaining = remainingMs(current.expiresAt);
  if (!(remaining > 0)) {
    // The code is gone: drop it from the page as well.
    issued = null;
    stopTicking();
    notice = { tone: 'info', text: 'The pairing code expired. Generate a new one to pair.' };
    render();
    return;
  }
  const countdown = document.getElementById('countdown');
  if (countdown !== null) countdown.textContent = countdownLabel(remaining);
}

async function load(): Promise<void> {
  busy = true;
  render();
  try {
    // Both before the first full render: a later one would take the focus from a field in use.
    const [next] = await Promise.all([call('getAdmin', {}), loadAgentAccess(), loadReprobase()]);
    view = next;
    if (next.status === 'READY') draft = draftOf(next.settings);
  } catch {
    view = { status: 'UNAVAILABLE', message: 'Ripple admin could not be reached. Try again.' };
  } finally {
    busy = false;
    render();
  }
}

async function generate(): Promise<void> {
  busy = true;
  notice = { tone: 'info', text: 'Generating a pairing code…' };
  render();
  try {
    const result = await call('generateCode', {});
    if (result.ok) {
      issued = { connection: result.connection, expiresAt: result.expiresAt };
      notice = { tone: 'ok', text: 'Pairing code generated. Copy the connection string now; it is shown only once.' };
      startTicking();
    } else {
      notice = { tone: 'danger', text: result.message };
    }
  } catch {
    notice = { tone: 'danger', text: 'The pairing code could not be generated. Try again.' };
  } finally {
    busy = false;
    render();
  }
}

async function copy(text: string, what: string): Promise<void> {
  try {
    await navigator.clipboard.writeText(text);
    notice = { tone: 'ok', text: `Copied the ${what}.` };
  } catch {
    notice = { tone: 'danger', text: `Copy was blocked. Select the ${what} and copy it by hand.` };
  }
  render();
}

async function unpair(force: boolean): Promise<void> {
  busy = true;
  notice = { tone: 'info', text: force ? 'Forcing the unpair…' : 'Unpairing…' };
  render();
  try {
    const result = await call('unpair', { force });
    view = result.view;
    notice = { tone: result.ok ? 'ok' : 'danger', text: result.message };
    if (result.ok) {
      confirmingUnpair = false;
      unpairFailed = false;
    } else if (!force) {
      confirmingUnpair = false;
      unpairFailed = true;
    }
  } catch {
    notice = { tone: 'danger', text: 'The unpair request could not be sent. Try again.' };
  } finally {
    busy = false;
    render();
  }
}

async function save(): Promise<void> {
  busy = true;
  notice = { tone: 'info', text: 'Saving settings…' };
  render();
  try {
    const result = await call('saveSettings', settingsFrom(draft));
    view = result.view;
    notice = { tone: result.ok ? 'ok' : 'danger', text: result.message };
    if (result.ok && result.view.status === 'READY') draft = draftOf(result.view.settings);
  } catch {
    notice = { tone: 'danger', text: 'The settings could not be saved. Try again.' };
  } finally {
    busy = false;
    render();
  }
}

render();
void load();
