import { invoke, router } from '@forge/bridge';
import type { ConsentResolverApi, ConsentView, PetitionView } from '../../ui-contract.ts';
import { fact, formatDate, h, shortSha, type Notice } from '../dom.ts';

type Ready = Extract<ConsentView, { readonly status: 'READY' }>;
type Signoff = Ready['signoffs'][number];

/** Only Bitbucket pull request pages are opened from here. */
const BITBUCKET_PREFIX = 'https://bitbucket.org/';

const GATE_STATE: Readonly<Record<string, string>> = {
  NO_SENSITIVE_SURFACE: 'Not applicable',
  ANALYSIS_PENDING: 'Analyzing',
  ANALYSIS_FAILED: 'Analysis failed',
  NOT_IN_CATALOG: 'Not in catalog',
  SIGNOFF_REQUIRED: 'Sign-off required',
  CLEARED: 'Cleared',
  RISK_ACCEPTED: 'Risk accepted',
};

/** Typed wrapper: only the methods declared in ConsentResolverApi can be called. */
async function call<M extends keyof ConsentResolverApi>(method: M, payload: ConsentResolverApi[M]['payload']): Promise<ConsentResolverApi[M]['result']> {
  // The resolver returns exactly the contract's result type (apps/brain/src/ui-contract.ts).
  const response: unknown = await invoke(method, payload);
  return response as ConsentResolverApi[M]['result'];
}

function requireElement(id: string): HTMLElement {
  const element = document.getElementById(id);
  if (element === null) throw new Error(`page has no #${id} element`);
  return element;
}

const root = requireElement('app');

let view: ConsentView | null = null;
let notice: Notice | null = null;
let busy = false;

function render(): void {
  const children: Node[] = [h('h1', { text: 'Ripple consent' })];
  if (view === null) {
    children.push(h('p', { className: 'lede', text: 'Loading the impact card…', attrs: { role: 'status' } }));
  } else if (view.status === 'NOT_A_TASK') {
    children.push(h('section', { className: 'card' }, [h('p', { text: 'This issue is not a Ripple consent task.' })]));
  } else if (view.status === 'UNAVAILABLE') {
    const retry = h('button', { className: 'secondary', text: 'Retry', attrs: { type: 'button' } });
    retry.disabled = busy;
    retry.addEventListener('click', () => void load());
    children.push(h('section', { className: 'card' }, [h('h2', { text: 'Ripple is unavailable' }), h('p', { text: view.message }), retry]));
  } else {
    children.push(impactCard(view));
  }
  if (notice !== null) {
    children.push(h('p', { className: 'notice', text: notice.text, attrs: { role: 'status', 'data-tone': notice.tone } }));
  }
  root.replaceChildren(h('main', { className: 'page' }, children));
}

function impactCard(current: Ready): HTMLElement {
  const nodes: Node[] = [
    h('div', { className: 'row' }, [
      h('h2', { text: 'PR Diff Impact' }),
      h('span', { className: 'faint', text: `Gate: ${GATE_STATE[current.gateState] ?? current.gateState}` }),
    ]),
  ];

  if (current.stale) {
    nodes.push(h('p', { className: 'notice stale', text: 'A newer commit replaced this one. Nothing here can be signed.', attrs: { role: 'status', 'data-tone': 'warn' } }));
  }

  nodes.push(pullRequestBlock(current));
  nodes.push(
    h('dl', { className: 'facts' }, [
      fact('Author', current.pullRequest.author),
      fact('Repository', current.repository),
      fact('Commit', shortSha(current.headSha)),
      fact('Service', `${current.service} (${current.spaceKey})`),
    ]),
  );

  nodes.push(h('h3', { text: 'Affected services' }));
  nodes.push(
    current.affectedServices.length === 0
      ? h('p', { className: 'hint', text: 'No downstream service is affected.' })
      : h(
          'ul',
          { className: 'list' },
          current.affectedServices.map((service) => h('li', {}, [h('span', { className: 'mono', text: service.spaceKey }), h('span', { text: service.name })])),
        ),
  );

  nodes.push(h('h3', { text: 'Findings' }));
  nodes.push(
    current.findings.length === 0
      ? h('p', { className: 'hint', text: 'No cross-cutting surface was detected.' })
      : h(
          'ul',
          { className: 'list' },
          current.findings.map((finding) =>
            h('li', {}, [h('span', { className: 'mono', text: `${finding.severity.toLowerCase()} · ${finding.filePath}` }), h('span', { text: finding.statement })]),
          ),
        ),
  );

  if (current.petition !== null) nodes.push(petitionBlock(current.petition));

  nodes.push(h('h3', { text: 'Sign-off progress' }));
  nodes.push(
    current.signoffs.length === 0
      ? h('p', { className: 'hint', text: 'No downstream space needs a sign-off for this change.' })
      : h('ul', { className: 'list progress' }, current.signoffs.map(signoffLine)),
  );

  nodes.push(approveFooter(current));
  return h('section', { className: 'card' }, nodes);
}

function pullRequestBlock(current: Ready): HTMLElement {
  const { url, title } = current.pullRequest;
  const link = h('button', { className: 'link', text: title, attrs: { type: 'button' } });
  link.addEventListener('click', () => void router.open(url));
  // Anything that is not a Bitbucket page is shown as text only, never as a link.
  const heading = url.startsWith(BITBUCKET_PREFIX) ? link : h('span', { text: title });
  return h('div', { className: 'subsection' }, [h('p', { className: 'hint', text: 'Pull request' }), heading]);
}

/**
 * What an agent asked, kept apart from everything Ripple says. The agent's words appear only inside
 * quotes with a notice before and after them, so that text written to look like this card ("Signed
 * by ...") still reads as a quote. Nothing in the block can be clicked.
 */
function petitionBlock(petition: PetitionView): HTMLElement {
  const said: Node[] = [h('h4', { attrs: { id: 'agent-words' }, text: 'What the agent says (not verified by Ripple)' }), quote('Justification', petition.justification)];
  if (petition.migrationStrategy !== null) said.push(quote('Migration strategy', petition.migrationStrategy));
  // Text, never a link: an address chosen by an agent must not be one click away from an approver.
  if (petition.evidenceUrl !== null) said.push(quote('Test evidence URL, not opened or checked by Ripple', petition.evidenceUrl));
  said.push(h('p', { className: 'agent-end', text: 'End of what the agent says' }));

  return h('section', { className: 'petition', attrs: { 'aria-labelledby': 'petition' } }, [
    h('div', { className: 'row' }, [h('h3', { attrs: { id: 'petition' }, text: 'AI agent petition' }), h('span', { className: 'tag', text: 'Request, not an approval' })]),
    h('p', { className: 'hint', text: 'Software asked for this review. It signed nothing, and it does not count towards the sign-offs below.' }),
    h('dl', { className: 'facts' }, [fact('Agent', petition.agent), fact('Acting for', petition.onBehalfOf), fact('Petitioned', formatDate(petition.petitionedAt))]),
    h('div', { className: 'agent-words', attrs: { role: 'group', 'aria-labelledby': 'agent-words' } }, said),
  ]);
}

function quote(label: string, text: string): HTMLElement {
  return h('figure', { className: 'quote' }, [h('figcaption', { text: label }), h('blockquote', { className: 'agent-text', text })]);
}

function signoffLine(progress: Signoff): HTMLElement {
  const names = progress.signers.length === 0 ? 'No one has signed yet.' : `Signed by ${progress.signers.join(', ')}.`;
  const nodes: Node[] = [
    h('span', { text: `${progress.spaceKey}: ${progress.signers.length} of ${progress.needed} signed` }),
    h('span', { className: 'hint', text: names }),
  ];
  if (!progress.verifiable) nodes.push(h('span', { className: 'hint', text: 'Ownership could not be verified, so nobody can sign.' }));
  return h('li', {}, nodes);
}

function approveFooter(current: Ready): HTMLElement {
  const blocked = current.blockedReason ?? (current.stale ? 'a newer commit replaced this one.' : null);
  const approve = h('button', { className: 'primary', text: busy ? 'Signing…' : 'Approve & Sign', attrs: { type: 'button' } });
  approve.disabled = busy || blocked !== null;
  approve.addEventListener('click', () => void approveHead(current.headSha));
  const nodes: Node[] = [];
  if (blocked !== null) {
    approve.setAttribute('aria-describedby', 'blocked-reason');
    nodes.push(h('p', { className: 'hint', attrs: { id: 'blocked-reason' }, text: `Cannot sign: ${blocked}` }));
  }
  nodes.push(approve);
  return h('div', { className: 'approve' }, nodes);
}

async function load(): Promise<void> {
  busy = true;
  render();
  try {
    view = await call('getConsent', {});
  } catch {
    view = { status: 'UNAVAILABLE', message: 'Ripple could not be reached. Try again.' };
  } finally {
    busy = false;
    render();
  }
}

async function approveHead(headSha: string): Promise<void> {
  busy = true;
  notice = { tone: 'info', text: 'Recording your sign-off…' };
  render();
  try {
    const result = await call('approve', { headSha });
    view = result.view;
    notice = { tone: result.ok ? 'ok' : 'danger', text: result.message };
  } catch {
    notice = { tone: 'danger', text: 'The sign-off could not be sent. Try again.' };
  } finally {
    busy = false;
    render();
  }
}

render();
void load();
