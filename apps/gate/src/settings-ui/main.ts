import { invoke } from '@forge/bridge';
import type { PairingView, SettingsResolverApi } from '../ui-contract.ts';
import { fact, formatDate, h } from './dom.ts';

interface Notice {
  readonly tone: 'ok' | 'danger' | 'info';
  readonly text: string;
}

/** Typed wrapper: only the methods declared in SettingsResolverApi can be called. */
async function call<M extends keyof SettingsResolverApi>(method: M, payload: SettingsResolverApi[M]['payload']): Promise<SettingsResolverApi[M]['result']> {
  // The resolver returns exactly the contract's result type (apps/gate/src/ui-contract.ts).
  const response: unknown = await invoke(method, payload);
  return response as SettingsResolverApi[M]['result'];
}

function requireElement(id: string): HTMLElement {
  const element = document.getElementById(id);
  if (element === null) throw new Error(`page has no #${id} element`);
  return element;
}

const root = requireElement('app');

let view: PairingView | null = null;
let notice: Notice | null = null;
let busy = false;

function render(): void {
  const children: HTMLElement[] = [h('h1', { text: 'Ripple pairing' })];
  if (view === null) {
    children.push(h('p', { className: 'status', text: 'Loading pairing status…', attrs: { role: 'status' } }));
  } else {
    children.push(...body(view));
  }
  if (notice !== null) {
    children.push(h('p', { className: 'notice', text: notice.text, attrs: { role: 'status', 'data-tone': notice.tone } }));
  }
  root.replaceChildren(h('main', { className: 'page' }, children));
}

function body(current: PairingView): HTMLElement[] {
  switch (current.status) {
    case 'UNAVAILABLE': {
      const retry = h('button', { className: 'secondary', text: 'Retry', attrs: { type: 'button' } });
      retry.disabled = busy;
      retry.addEventListener('click', () => void load());
      return [
        h('section', { className: 'card' }, [h('h2', { text: 'Pairing status unavailable' }), h('p', { text: current.message }), retry]),
      ];
    }
    case 'ACTIVE':
      return [
        h('section', { className: 'card' }, [
          h('h2', { text: 'Pairing Status: ACTIVE & VERIFIED' }),
          h('dl', { className: 'facts' }, [
            fact('Workspace', current.workspaceUuid),
            fact('Jira host', current.brainHost),
            fact('Paired', formatDate(current.pairedAt)),
          ]),
          h('p', {
            className: 'hint',
            text: 'Only the Jira administrator can release this pairing, from the Ripple admin page in Jira. This page cannot unpair Ripple.',
          }),
        ]),
      ];
    case 'UNPAIRED':
    case 'PENDING':
      return [
        h('section', { className: 'card' }, [
          h('h2', { text: `Pairing Status: ${current.status}` }),
          ...(current.status === 'PENDING'
            ? [
                h('p', { text: 'Brain has not confirmed this pairing yet. Pair again with a new connection string to retry.' }),
                h('dl', { className: 'facts' }, [fact('Workspace', current.workspaceUuid)]),
              ]
            : [h('p', { text: 'Paste the connection string shown on the Ripple admin page in Jira to pair this workspace.' })]),
          pairForm(),
        ]),
      ];
  }
}

function pairForm(): HTMLFormElement {
  const input = h('input', {
    attrs: {
      id: 'connection',
      name: 'connection',
      type: 'text',
      autocomplete: 'off',
      spellcheck: 'false',
      'aria-describedby': 'connection-hint',
    },
  });
  input.required = true;
  input.disabled = busy;

  const submit = h('button', { className: 'primary', text: busy ? 'Pairing…' : 'Pair', attrs: { type: 'submit' } });
  submit.disabled = busy;

  const form = h('form', { attrs: { novalidate: '' } }, [
    h('label', { attrs: { for: 'connection' }, text: 'Connection string' }),
    input,
    h('p', { className: 'hint', attrs: { id: 'connection-hint' }, text: 'The string is cleared as soon as it is submitted.' }),
    h('div', { className: 'actions' }, [submit]),
  ]);
  form.addEventListener('submit', (event) => {
    event.preventDefault();
    const connection = input.value.trim();
    // Never keep the connection string in the page after it has been taken.
    input.value = '';
    if (busy) return;
    if (connection === '') {
      notice = { tone: 'danger', text: 'Paste the connection string first.' };
      render();
      return;
    }
    void pair(connection);
  });
  return form;
}

async function load(): Promise<void> {
  busy = true;
  render();
  try {
    view = await call('getPairing', {});
  } catch {
    view = { status: 'UNAVAILABLE', message: 'Ripple could not be reached. Try again.' };
  } finally {
    busy = false;
    render();
  }
}

async function pair(connection: string): Promise<void> {
  busy = true;
  notice = { tone: 'info', text: 'Pairing…' };
  render();
  try {
    const result = await call('pair', { connection });
    view = result.view;
    notice = { tone: result.ok ? 'ok' : 'danger', text: result.message };
  } catch {
    notice = { tone: 'danger', text: 'The pairing request could not be sent. Try again.' };
  } finally {
    busy = false;
    render();
  }
}

render();
void load();
