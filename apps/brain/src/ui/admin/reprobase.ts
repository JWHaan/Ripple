/**
 * The "Reprobase" section of the admin page: where the capsule panel reads customer state from
 * (Demo Lab or a Live state export), and the CLI tokens that let `npx reprobase` fetch capsules.
 *
 * The Live secret is typed here and sent once; the page never gets it back, only whether one is
 * stored. A CLI token, like an agent token, is shown once: held in `issued` only, never in storage,
 * a notice or a log, and dropped on dismissal.
 */
import { invoke } from '@forge/bridge';
import type { CapsuleTokenView, ReprobaseAdminResolverApi, ReprobaseAdminView, ReprobaseMode } from '../../ui-contract.ts';
import { button, copyRow, fact, field, formatDate, h } from '../dom.ts';
import type { AgentHost } from './agents.ts';

type TokenRequest = ReprobaseAdminResolverApi['issueCliToken']['payload'];
type ModeRequest = ReprobaseAdminResolverApi['saveMode']['payload'];

/** The mode form as typed. Kept separately so an edit survives any re-render. */
interface ModeDraft {
  readonly mode: ReprobaseMode;
  readonly exportUrl: string;
  readonly secret: string;
}

interface TokenDraft {
  readonly label: string;
  readonly days: string;
  readonly rerun: boolean;
}

// The resolver enforces these; here they only save a round trip.
const MAX_LABEL_CHARS = 60;
const MAX_DAYS = 90;
const MIN_SECRET_CHARS = 32;

const EMPTY_TOKEN_DRAFT: TokenDraft = { label: '', days: '30', rerun: false };
const TOKEN_FIELD = 'cli-token';
const CANCEL_REVOKE = 'cancel-cli-revoke';

const STATUS: Readonly<Record<CapsuleTokenView['status'], { readonly label: string; readonly tone: 'ok' | 'muted' | 'danger' }>> = {
  ACTIVE: { label: 'Active', tone: 'ok' },
  EXPIRED: { label: 'Expired', tone: 'muted' },
  REVOKED: { label: 'Revoked', tone: 'danger' },
};

let view: ReprobaseAdminView | null = null;
let modeDraft: ModeDraft = { mode: 'DEMO_LAB', exportUrl: '', secret: '' };
let tokenDraft: TokenDraft = EMPTY_TOKEN_DRAFT;
let issued: { readonly label: string; readonly token: string; readonly endpoint: string } | null = null;
let confirming: string | null = null;

/** Typed wrapper: only the methods declared in ReprobaseAdminResolverApi can be called. */
async function call<M extends keyof ReprobaseAdminResolverApi>(method: M, payload: ReprobaseAdminResolverApi[M]['payload']): Promise<ReprobaseAdminResolverApi[M]['result']> {
  // The resolver returns exactly the contract's result type (apps/brain/src/ui-contract.ts).
  const response: unknown = await invoke(method, payload);
  return response as ReprobaseAdminResolverApi[M]['result'];
}

/**
 * Takes a fresh view. `resetMode` puts the mode form back to what is saved, emptying the secret
 * field; token actions leave an unsaved mode edit alone, unless there was no form to edit yet.
 */
function accept(next: ReprobaseAdminView, resetMode: boolean): void {
  const hadForm = view !== null && view.status === 'READY';
  view = next;
  if (next.status === 'READY' && (resetMode || !hadForm)) modeDraft = { mode: next.mode, exportUrl: next.exportUrl, secret: '' };
}

/** Reads the mode and the tokens. Never throws: the rest of the page works without them. */
export async function loadReprobase(): Promise<void> {
  try {
    accept(await call('getReprobase', {}), true);
  } catch {
    view = { status: 'UNAVAILABLE', message: 'Reprobase settings could not be read. Try again.' };
  }
}

export function reprobaseCard(host: AgentHost): HTMLElement {
  const nodes: Node[] = [
    h('h2', { text: 'Reprobase' }),
    h('p', {
      className: 'hint',
      text: 'Reprobase turns a support issue into a replayable capsule: the customer’s state, redacted, with the scenario that fails. Choose where that state comes from, and who may fetch capsules from outside Jira.',
    }),
  ];
  if (issued !== null) nodes.push(issuedSection(host, issued.label, issued.token, issued.endpoint));

  if (view === null) {
    nodes.push(h('p', { className: 'hint', text: 'Loading Reprobase settings…', attrs: { role: 'status' } }));
  } else if (view.status === 'READY') {
    nodes.push(modeSection(host, view.secretSet), endpointSection(host, view.endpoint), tokensSection(host, view.tokens));
    if (issued === null) nodes.push(issueSection(host, view.endpoint));
  } else {
    nodes.push(h('p', { text: view.message }));
    if (view.status === 'UNAVAILABLE') nodes.push(button('Retry', () => void retry(host), 'secondary', host.isBusy()));
  }
  return h('section', { className: 'card' }, nodes);
}

// --- Mode -----------------------------------------------------------------------------------

function modeOption(host: AgentHost, mode: ReprobaseMode, label: string, hint: string): HTMLElement {
  const id = `reprobase-mode-${mode.toLowerCase()}`;
  const radio = h('input', { attrs: { id, name: 'reprobaseMode', type: 'radio', value: mode, 'aria-describedby': `${id}-hint` } });
  radio.checked = modeDraft.mode === mode;
  radio.disabled = host.isBusy();
  radio.addEventListener('change', () => {
    if (!radio.checked) return;
    modeDraft = { ...modeDraft, mode };
    host.render();
    document.getElementById(id)?.focus();
  });
  return h('div', { className: 'choice' }, [
    radio,
    h('label', { attrs: { for: id }, text: label }),
    h('p', { className: 'hint', attrs: { id: `${id}-hint` }, text: hint }),
  ]);
}

function modeSection(host: AgentHost, secretSet: boolean): HTMLElement {
  const choices = h('fieldset', { className: 'choices' }, [
    h('legend', { text: 'Customer state comes from' }),
    modeOption(host, 'DEMO_LAB', 'Demo Lab', 'Ledgerly, the built-in demo SaaS, and its seeded tenants. Nothing leaves Forge.'),
    modeOption(host, 'LIVE', 'Live', 'Your own state export, over HTTPS. Reprobase redacts each state before it is stored or shown.'),
  ]);

  const nodes: Node[] = [h('h3', { text: 'Mode' }), choices];

  if (modeDraft.mode === 'LIVE') {
    const url = h('input', { attrs: { id: 'export-url', name: 'exportUrl', type: 'url', inputmode: 'url', autocomplete: 'off', spellcheck: 'false', placeholder: 'https://state.example.com', 'aria-describedby': 'export-url-hint' } });
    url.value = modeDraft.exportUrl;
    url.addEventListener('input', () => {
      modeDraft = { ...modeDraft, exportUrl: url.value };
    });

    const secret = h('input', { attrs: { id: 'export-secret', name: 'secret', type: 'password', autocomplete: 'new-password', spellcheck: 'false', 'aria-describedby': 'export-secret-hint' } });
    secret.value = modeDraft.secret;
    secret.addEventListener('input', () => {
      modeDraft = { ...modeDraft, secret: secret.value };
    });

    for (const control of [url, secret]) control.disabled = host.isBusy();

    nodes.push(
      field('export-url', 'State export URL', 'HTTPS only, with no query or credentials in it. Reprobase calls /reprobase/v1/… under it; see docs/state-format.md.', url),
      field(
        'export-secret',
        secretSet ? 'Secret (stored; leave empty to keep it)' : 'Secret',
        `Sent as “Authorization: Bearer …”. At least ${MIN_SECRET_CHARS} characters. Kept in Forge secret storage and never shown again.`,
        secret,
      ),
    );
  }

  nodes.push(h('div', { className: 'actions' }, [button(host.isBusy() ? 'Saving…' : 'Save mode', () => void saveMode(host), 'primary', host.isBusy())]));
  return h('div', { className: 'subsection' }, nodes);
}

/** The request the mode form describes, or what is wrong with it. */
function modeRequestFrom(current: ModeDraft, secretSet: boolean): ModeRequest | string {
  if (current.mode === 'DEMO_LAB') return { mode: 'DEMO_LAB', exportUrl: current.exportUrl.trim(), secret: null };
  const exportUrl = current.exportUrl.trim();
  if (!exportUrl.startsWith('https://')) return 'Give the state export URL, starting with https://.';
  const secret = current.secret === '' ? null : current.secret;
  if (secret === null && !secretSet) return 'Give the secret your state export expects.';
  if (secret !== null && secret.length < MIN_SECRET_CHARS) return `The secret must be at least ${MIN_SECRET_CHARS} characters.`;
  return { mode: 'LIVE', exportUrl, secret };
}

async function saveMode(host: AgentHost): Promise<void> {
  if (view === null || view.status !== 'READY') return;
  const request = modeRequestFrom(modeDraft, view.secretSet);
  if (typeof request === 'string') {
    host.notify({ tone: 'danger', text: request });
    return;
  }
  await host.run('Saving the mode…', async () => {
    try {
      const result = await call('saveMode', request);
      if (result.ok) {
        accept(result.view, true);
      } else {
        // Keep what was typed, so it can be corrected; only the secret is cleared.
        view = result.view;
        modeDraft = { ...modeDraft, secret: '' };
      }
      return { tone: result.ok ? 'ok' : 'danger', text: result.message };
    } catch {
      modeDraft = { ...modeDraft, secret: '' };
      return { tone: 'danger', text: 'The mode could not be saved. Try again.' };
    }
  });
}

// --- CLI tokens -----------------------------------------------------------------------------

function exampleCommand(endpoint: string, capsule = 'cap_…'): string {
  return `REPROBASE_TOKEN=rpb_… npx reprobase run ${capsule} --endpoint ${endpoint}`;
}

function endpointSection(host: AgentHost, endpoint: string): HTMLElement {
  return h('div', { className: 'subsection' }, [
    h('label', { attrs: { for: 'cli-endpoint' }, text: 'CLI endpoint' }),
    copyRow('cli-endpoint', endpoint, 'CLI endpoint', 'cli-endpoint-hint', host.copy),
    h('p', {
      className: 'hint',
      attrs: { id: 'cli-endpoint-hint' },
      text: 'The Reprobase CLI fetches capsules from here with a token from this page. A capsule holds only redacted state, never the raw customer record.',
    }),
  ]);
}

function tokensSection(host: AgentHost, tokens: readonly CapsuleTokenView[]): HTMLElement {
  return h('div', { className: 'subsection' }, [
    h('h3', { text: 'CLI tokens' }),
    tokens.length === 0 ? h('p', { className: 'hint', text: 'No CLI token has been issued.' }) : h('ul', { className: 'list' }, tokens.map((token) => tokenItem(host, token))),
  ]);
}

function tokenItem(host: AgentHost, token: CapsuleTokenView): HTMLElement {
  const { label, tone } = STATUS[token.status];
  const nodes: Node[] = [
    h('div', { className: 'row' }, [h('strong', { text: token.label }), h('span', { className: 'tag', text: label, attrs: { 'data-tone': tone } })]),
    h('dl', { className: 'facts' }, [
      fact('Can', token.scopes.includes('rerun') ? 'Read capsules, record reruns' : 'Read capsules'),
      fact('Issued by', token.issuedBy),
      fact('Issued', formatDate(token.issuedAt)),
      fact('Expires', formatDate(token.expiresAt)),
    ]),
  ];
  if (token.status === 'ACTIVE') nodes.push(confirming === token.id ? revokeConfirmation(host, token) : revokeButton(host, token));
  return h('li', { className: 'token' }, nodes);
}

function revokeButton(host: AgentHost, token: CapsuleTokenView): HTMLElement {
  const ask = button('Revoke…', () => {
    confirming = token.id;
    host.render();
    document.getElementById(CANCEL_REVOKE)?.focus();
  }, 'secondary', host.isBusy());
  ask.setAttribute('aria-label', `Revoke ${token.label}…`);
  return ask;
}

function revokeConfirmation(host: AgentHost, token: CapsuleTokenView): HTMLElement {
  const cancel = button('Cancel', () => {
    confirming = null;
    host.render();
  }, 'secondary', host.isBusy());
  cancel.id = CANCEL_REVOKE;
  return h('div', { className: 'confirm', attrs: { role: 'group', 'aria-label': `Revoke ${token.label}` } }, [
    h('p', { text: 'Revoke this token? Every laptop and pipeline using it is cut off at once, and it cannot be restored.' }),
    h('div', { className: 'row' }, [button('Confirm revoke', () => void revoke(host, token), 'danger', host.isBusy()), cancel]),
  ]);
}

function issuedSection(host: AgentHost, label: string, token: string, endpoint: string): HTMLElement {
  return h('div', { className: 'issued' }, [
    h('label', { attrs: { for: TOKEN_FIELD }, text: `CLI token for ${label} (shown once)` }),
    copyRow(TOKEN_FIELD, token, 'CLI token', 'cli-token-once cli-token-use', host.copy),
    h('p', { attrs: { id: 'cli-token-once' } }, [
      h('strong', { text: 'It cannot be shown again. ' }),
      'Reprobase keeps only a hash of it. Store it as a secret (a pipeline variable, a password manager); if it is lost, revoke it and issue another.',
    ]),
    h('p', { attrs: { id: 'cli-token-use' } }, ['Use it as:']),
    h('pre', { className: 'command', text: exampleCommand(endpoint) }),
    button('I have stored it, dismiss', () => {
      issued = null;
      host.notify({ tone: 'info', text: 'The CLI token is no longer on this page.' });
    }, 'primary', host.isBusy()),
  ]);
}

function issueSection(host: AgentHost, endpoint: string): HTMLElement {
  const label = h('input', { attrs: { id: 'cli-label', name: 'label', type: 'text', required: '', maxlength: String(MAX_LABEL_CHARS), autocomplete: 'off', spellcheck: 'false', 'aria-describedby': 'cli-label-hint' } });
  label.value = tokenDraft.label;
  label.addEventListener('input', () => {
    tokenDraft = { ...tokenDraft, label: label.value };
  });

  const days = h('input', { attrs: { id: 'cli-days', name: 'days', type: 'number', required: '', min: '1', max: String(MAX_DAYS), step: '1', autocomplete: 'off', 'aria-describedby': 'cli-days-hint' } });
  days.value = tokenDraft.days;
  days.addEventListener('input', () => {
    tokenDraft = { ...tokenDraft, days: days.value };
  });

  const rerun = h('input', { attrs: { id: 'cli-rerun', name: 'rerun', type: 'checkbox', 'aria-describedby': 'cli-rerun-hint' } });
  rerun.checked = tokenDraft.rerun;
  rerun.addEventListener('change', () => {
    tokenDraft = { ...tokenDraft, rerun: rerun.checked };
  });

  for (const control of [label, days, rerun]) control.disabled = host.isBusy();

  const submit = h('button', { className: 'primary', text: 'Issue CLI token', attrs: { type: 'submit' } });
  submit.disabled = host.isBusy();

  const form = h('form', { className: 'settings', attrs: { novalidate: '' } }, [
    field('cli-label', 'Label', 'Names where the token is used, such as “laptop-ana” or “pipelines-ledgerly”. It cannot contain Ripple, Atlassian, Rovo or approved.', label),
    field('cli-days', 'Valid for (days)', `From 1 to ${MAX_DAYS}.`, days),
    h('div', { className: 'choice' }, [
      rerun,
      h('label', { attrs: { for: 'cli-rerun' }, text: 'Can record reruns' }),
      h('p', { className: 'hint', attrs: { id: 'cli-rerun-hint' }, text: 'Lets a pipeline report a capsule’s rerun result back to the issue. Leave it off for a token that only reads.' }),
    ]),
    h('p', { className: 'hint', text: `Then: ${exampleCommand(endpoint)}` }),
    h('div', { className: 'actions' }, [submit]),
  ]);
  form.addEventListener('submit', (event) => {
    event.preventDefault();
    if (!host.isBusy()) void issue(host, endpoint);
  });
  return h('div', { className: 'subsection' }, [h('h3', { text: 'Issue a CLI token' }), form]);
}

function tokenRequestFrom(current: TokenDraft): TokenRequest | string {
  const label = current.label.trim();
  if (label === '') return 'Give the token a label.';
  const days = Number(current.days);
  if (!Number.isInteger(days) || days < 1 || days > MAX_DAYS) return `The token can be valid for 1 to ${MAX_DAYS} whole days.`;
  return { label, days, rerun: current.rerun };
}

async function issue(host: AgentHost, endpoint: string): Promise<void> {
  const request = tokenRequestFrom(tokenDraft);
  if (typeof request === 'string') {
    host.notify({ tone: 'danger', text: request });
    return;
  }
  await host.run('Issuing a CLI token…', async () => {
    try {
      const result = await call('issueCliToken', request);
      accept(result.view, false);
      if (!result.ok || result.token === null) return { tone: 'danger', text: result.message };
      issued = { label: request.label, token: result.token, endpoint };
      tokenDraft = EMPTY_TOKEN_DRAFT;
      return { tone: 'ok', text: result.message };
    } catch {
      // The token may exist although its answer was lost, so show the list it would be in.
      await loadReprobase();
      return { tone: 'danger', text: 'No token was received. If it is listed, revoke it: it cannot be shown any more. Then try again.' };
    }
  });
  document.getElementById(TOKEN_FIELD)?.focus();
}

async function revoke(host: AgentHost, token: CapsuleTokenView): Promise<void> {
  await host.run('Revoking the CLI token…', async () => {
    try {
      const result = await call('revokeCliToken', { id: token.id });
      accept(result.view, false);
      confirming = null;
      if (result.ok && issued !== null && issued.token.startsWith(`rpb_${token.id}_`)) issued = null;
      return { tone: result.ok ? 'ok' : 'danger', text: result.message };
    } catch {
      return { tone: 'danger', text: 'The token may still be active: the request could not be sent. Try again.' };
    }
  });
}

async function retry(host: AgentHost): Promise<void> {
  await host.run('Loading Reprobase settings…', async () => {
    await loadReprobase();
    return view !== null && view.status === 'READY' ? { tone: 'ok', text: 'Reprobase settings loaded.' } : { tone: 'danger', text: 'Reprobase settings are still unavailable.' };
  });
}
