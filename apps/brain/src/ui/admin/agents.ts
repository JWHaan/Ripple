/**
 * The "Agent access" section of the admin page: the MCP endpoint and the tokens that open it.
 *
 * Ripple can say a token only once, so this page is its only copy until the admin stores it. It is
 * held in `issued`, put nowhere else (no storage, no notice, no log), and dropped on dismissal.
 */
import { invoke } from '@forge/bridge';
import type { AgentAccessResolverApi, AgentAccessView, AgentTokenView } from '../../ui-contract.ts';
import { button, copyRow, fact, field, formatDate, h, type Notice } from '../dom.ts';

type TokenRequest = AgentAccessResolverApi['issueAgentToken']['payload'];

/** What the section needs from the page around it. */
export interface AgentHost {
  readonly isBusy: () => boolean;
  readonly render: () => void;
  readonly notify: (notice: Notice | null) => void;
  readonly copy: (text: string, what: string) => void;
  /** Runs one action with the page's controls disabled, then shows what it returned. */
  readonly run: (progress: string, task: () => Promise<Notice>) => Promise<void>;
}

/** The form as typed. Kept separately so an edit survives any re-render. */
interface Draft {
  readonly label: string;
  readonly repositories: string;
  readonly days: string;
}

// The resolver enforces these; here they only save a round trip.
const MAX_LABEL_CHARS = 60;
const MAX_REPOSITORIES = 20;
const MAX_DAYS = 90;

const EMPTY_DRAFT: Draft = { label: '', repositories: '', days: '30' };
const TOKEN_FIELD = 'agent-token';
const CANCEL_REVOKE = 'cancel-revoke';

const STATUS: Readonly<Record<AgentTokenView['status'], { readonly label: string; readonly tone: 'ok' | 'muted' | 'danger' }>> = {
  ACTIVE: { label: 'Active', tone: 'ok' },
  EXPIRED: { label: 'Expired', tone: 'muted' },
  REVOKED: { label: 'Revoked', tone: 'danger' },
};

let access: AgentAccessView | null = null;
let draft: Draft = EMPTY_DRAFT;
let issued: { readonly label: string; readonly token: string } | null = null;
/** Id of the token whose revocation is waiting for a confirmation. */
let confirming: string | null = null;

/** Typed wrapper: only the methods declared in AgentAccessResolverApi can be called. */
async function call<M extends keyof AgentAccessResolverApi>(method: M, payload: AgentAccessResolverApi[M]['payload']): Promise<AgentAccessResolverApi[M]['result']> {
  // The resolver returns exactly the contract's result type (apps/brain/src/ui-contract.ts).
  const response: unknown = await invoke(method, payload);
  return response as AgentAccessResolverApi[M]['result'];
}

/** Reads the endpoint and the tokens. Never throws: the rest of the page works without them. */
export async function loadAgentAccess(): Promise<void> {
  try {
    access = await call('getAgentAccess', {});
  } catch {
    access = { status: 'UNAVAILABLE', message: 'Agent access could not be read. Try again.' };
  }
}

/** `paired`: a token is bound to the paired workspace, so there is nothing to issue without one. */
export function agentAccessCard(host: AgentHost, paired: boolean): HTMLElement {
  const nodes: Node[] = [
    h('h2', { text: 'Agent access' }),
    h('p', {
      className: 'hint',
      text: 'AI agents can ask Ripple why a merge is blocked, what a diff would affect, and petition the owners to review a commit. No agent can sign, approve or override.',
    }),
  ];
  // First and whatever else fails to load: this is the only time the token can be seen.
  if (issued !== null) nodes.push(issuedSection(host, issued.label, issued.token));

  if (access === null) {
    nodes.push(h('p', { className: 'hint', text: 'Loading agent access…', attrs: { role: 'status' } }));
  } else if (access.status === 'READY') {
    nodes.push(endpointSection(host, access.endpoint), tokensSection(host, access.tokens));
    if (issued === null) nodes.push(issueSection(host, paired));
  } else {
    nodes.push(h('p', { text: access.message }));
    if (access.status === 'UNAVAILABLE') nodes.push(button('Retry', () => void retry(host), 'secondary', host.isBusy()));
  }
  return h('section', { className: 'card' }, nodes);
}

function endpointSection(host: AgentHost, endpoint: string): HTMLElement {
  return h('div', { className: 'subsection' }, [
    h('label', { attrs: { for: 'mcp-endpoint' }, text: 'MCP endpoint' }),
    copyRow('mcp-endpoint', endpoint, 'MCP endpoint', 'mcp-endpoint-hint', host.copy),
    h('p', {
      className: 'hint',
      attrs: { id: 'mcp-endpoint-hint' },
      text: 'For agents outside Atlassian. They send a token from this page as “Authorization: Bearer …”. Rovo needs no token: it acts as the person using it.',
    }),
  ]);
}

function tokensSection(host: AgentHost, tokens: readonly AgentTokenView[]): HTMLElement {
  return h('div', { className: 'subsection' }, [
    h('h3', { text: 'Tokens' }),
    tokens.length === 0 ? h('p', { className: 'hint', text: 'No token has been issued.' }) : h('ul', { className: 'list' }, tokens.map((token) => tokenItem(host, token))),
  ]);
}

function tokenItem(host: AgentHost, token: AgentTokenView): HTMLElement {
  const { label, tone } = STATUS[token.status];
  const nodes: Node[] = [
    h('div', { className: 'row' }, [h('strong', { text: token.label }), h('span', { className: 'tag', text: label, attrs: { 'data-tone': tone } })]),
    h('dl', { className: 'facts' }, [
      fact('Repositories', token.repositories.join(', ')),
      fact('Acts for', token.issuedBy),
      fact('Issued', formatDate(token.issuedAt)),
      fact('Expires', formatDate(token.expiresAt)),
    ]),
  ];
  // An expired or revoked token opens nothing, so there is nothing left to revoke.
  if (token.status === 'ACTIVE') nodes.push(confirming === token.id ? revokeConfirmation(host, token) : revokeButton(host, token));
  return h('li', { className: 'token' }, nodes);
}

function revokeButton(host: AgentHost, token: AgentTokenView): HTMLElement {
  const ask = button('Revoke…', () => {
    confirming = token.id;
    host.render();
    document.getElementById(CANCEL_REVOKE)?.focus();
  }, 'secondary', host.isBusy());
  ask.setAttribute('aria-label', `Revoke ${token.label}…`);
  return ask;
}

function revokeConfirmation(host: AgentHost, token: AgentTokenView): HTMLElement {
  const cancel = button('Cancel', () => {
    confirming = null;
    host.render();
  }, 'secondary', host.isBusy());
  cancel.id = CANCEL_REVOKE;
  return h('div', { className: 'confirm', attrs: { role: 'group', 'aria-label': `Revoke ${token.label}` } }, [
    h('p', { text: 'Revoke this token? Every agent using it is cut off at once, and it cannot be restored. Petitions it already made stay on record.' }),
    h('div', { className: 'row' }, [button('Confirm revoke', () => void revoke(host, token), 'danger', host.isBusy()), cancel]),
  ]);
}

function issuedSection(host: AgentHost, label: string, token: string): HTMLElement {
  return h('div', { className: 'issued' }, [
    h('label', { attrs: { for: TOKEN_FIELD }, text: `Token for ${label} (shown once)` }),
    copyRow(TOKEN_FIELD, token, 'token', 'agent-token-once agent-token-duty', host.copy),
    h('p', { attrs: { id: 'agent-token-once' } }, [
      h('strong', { text: 'It cannot be shown again. ' }),
      'Ripple keeps only a hash of it. Copy it now; if it is lost, revoke it and issue another.',
    ]),
    h('p', { attrs: { id: 'agent-token-duty' } }, [
      h('strong', { text: 'Every call made with it is made on your behalf. ' }),
      'You can then neither sign nor override a commit this agent petitions for.',
    ]),
    button('I have stored it, dismiss', () => {
      issued = null;
      host.notify({ tone: 'info', text: 'The token is no longer on this page.' });
    }, 'primary', host.isBusy()),
  ]);
}

function issueSection(host: AgentHost, paired: boolean): HTMLElement {
  const heading = h('h3', { text: 'Issue a token' });
  if (!paired) return h('div', { className: 'subsection' }, [heading, h('p', { className: 'hint', text: 'Pair Ripple with a Bitbucket workspace before issuing a token.' })]);

  const label = h('input', { attrs: { id: 'agent-label', name: 'label', type: 'text', required: '', maxlength: String(MAX_LABEL_CHARS), autocomplete: 'off', spellcheck: 'false', 'aria-describedby': 'agent-label-hint' } });
  label.value = draft.label;
  label.addEventListener('input', () => {
    draft = { ...draft, label: label.value };
  });

  const repositories = h('textarea', { attrs: { id: 'agent-repositories', name: 'repositories', required: '', rows: '3', autocomplete: 'off', spellcheck: 'false', 'aria-describedby': 'agent-repositories-hint' } });
  repositories.value = draft.repositories;
  repositories.addEventListener('input', () => {
    draft = { ...draft, repositories: repositories.value };
  });

  const days = h('input', { attrs: { id: 'agent-days', name: 'days', type: 'number', required: '', min: '1', max: String(MAX_DAYS), step: '1', autocomplete: 'off', 'aria-describedby': 'agent-days-hint' } });
  days.value = draft.days;
  days.addEventListener('input', () => {
    draft = { ...draft, days: days.value };
  });

  for (const control of [label, repositories, days]) control.disabled = host.isBusy();

  const submit = h('button', { className: 'primary', text: 'Issue token', attrs: { type: 'submit' } });
  submit.disabled = host.isBusy();

  const form = h('form', { className: 'settings', attrs: { novalidate: '' } }, [
    field('agent-label', 'Label', 'Names the agent. Reviewers and the audit trail see this and the token id, never the name the agent gives itself. It cannot contain Ripple, Atlassian, Rovo or approved.', label),
    field('agent-repositories', 'Repositories', `One per line, as workspace/repo. At most ${MAX_REPOSITORIES}. The token is useless for every other repository.`, repositories),
    field('agent-days', 'Valid for (days)', `From 1 to ${MAX_DAYS}.`, days),
    h('p', { className: 'hint', text: 'The agent will act on your behalf, so you will be able to neither sign nor override a commit it petitions for, in any space or pull request.' }),
    h('div', { className: 'actions' }, [submit]),
  ]);
  form.addEventListener('submit', (event) => {
    event.preventDefault();
    if (!host.isBusy()) void issue(host);
  });
  return h('div', { className: 'subsection' }, [heading, form]);
}

/** The request the form describes, or what is wrong with it. */
function requestFrom(current: Draft): TokenRequest | string {
  const label = current.label.trim();
  if (label === '') return 'Give the token a label.';
  const repositories = [...new Set(current.repositories.split('\n').map((line) => line.trim().toLowerCase()).filter((line) => line !== ''))];
  if (repositories.length === 0) return 'Name at least one repository, as workspace/repo.';
  if (repositories.length > MAX_REPOSITORIES) return `A token covers at most ${MAX_REPOSITORIES} repositories.`;
  const days = Number(current.days);
  if (!Number.isInteger(days) || days < 1 || days > MAX_DAYS) return `The token can be valid for 1 to ${MAX_DAYS} whole days.`;
  return { label, repositories, days };
}

async function issue(host: AgentHost): Promise<void> {
  const request = requestFrom(draft);
  if (typeof request === 'string') {
    host.notify({ tone: 'danger', text: request });
    return;
  }
  await host.run('Issuing a token…', async () => {
    try {
      const result = await call('issueAgentToken', request);
      access = result.view;
      if (!result.ok || result.token === null) return { tone: 'danger', text: result.message };
      issued = { label: request.label, token: result.token };
      draft = EMPTY_DRAFT;
      return { tone: 'ok', text: result.message };
    } catch {
      // The token may exist although its answer was lost, so show the list it would be in.
      await loadAgentAccess();
      return { tone: 'danger', text: 'No token was received. If it is listed, revoke it: it cannot be shown any more. Then try again.' };
    }
  });
  document.getElementById(TOKEN_FIELD)?.focus();
}

async function revoke(host: AgentHost, token: AgentTokenView): Promise<void> {
  await host.run('Revoking the token…', async () => {
    try {
      const result = await call('revokeAgentToken', { id: token.id });
      access = result.view;
      confirming = null;
      // A token that opens nothing should not stay on screen either.
      if (result.ok && issued !== null && issued.token.startsWith(`rpl_${token.id}_`)) issued = null;
      return { tone: result.ok ? 'ok' : 'danger', text: result.message };
    } catch {
      return { tone: 'danger', text: 'The token may still be active: the request could not be sent. Try again.' };
    }
  });
}

async function retry(host: AgentHost): Promise<void> {
  await host.run('Loading agent access…', async () => {
    await loadAgentAccess();
    return access !== null && access.status === 'READY' ? { tone: 'ok', text: 'Agent access loaded.' } : { tone: 'danger', text: 'Agent access is still unavailable.' };
  });
}
