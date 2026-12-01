/**
 * Small DOM builder shared by the Brain pages. Every string reaches the page through
 * textContent or setAttribute, never through markup: all of it can come from another user.
 */
export type Child = Node | string;

export interface Options {
  readonly className?: string;
  readonly text?: string;
  readonly attrs?: Readonly<Record<string, string>>;
}

export function h<K extends keyof HTMLElementTagNameMap>(tag: K, options: Options = {}, children: readonly Child[] = []): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (options.className !== undefined) node.className = options.className;
  if (options.text !== undefined) node.textContent = options.text;
  for (const [name, value] of Object.entries(options.attrs ?? {})) node.setAttribute(name, value);
  node.append(...children);
  return node;
}

/** What the page last did for its viewer, shown in a role=status line. */
export interface Notice {
  readonly tone: 'ok' | 'danger' | 'info';
  readonly text: string;
}

/** `type="button"`, so that it never submits a form it happens to be in. */
export function button(label: string, onClick: () => void, className: string, disabled: boolean): HTMLButtonElement {
  const node = h('button', { className, text: label, attrs: { type: 'button' } });
  node.disabled = disabled;
  node.addEventListener('click', onClick);
  return node;
}

/** A labelled control with its hint. The control names `${id}-hint` in aria-describedby. */
export function field(id: string, label: string, hint: string, control: HTMLElement): HTMLElement {
  return h('div', { className: 'field' }, [h('label', { attrs: { for: id }, text: label }), control, h('p', { className: 'hint', attrs: { id: `${id}-hint` }, text: hint })]);
}

/** A read-only value with a copy button. Focusing it selects it, for when the clipboard is blocked. */
export function copyRow(id: string, value: string, what: string, describedBy: string, copy: (text: string, what: string) => void): HTMLDivElement {
  const input = h('input', { attrs: { id, type: 'text', readonly: '', spellcheck: 'false', autocomplete: 'off', 'aria-describedby': describedBy } });
  input.value = value;
  input.addEventListener('focus', () => input.select());
  const action = button('Copy', () => copy(value, what), 'secondary', false);
  action.setAttribute('aria-label', `Copy the ${what}`);
  return h('div', { className: 'row copy' }, [input, action]);
}

/** One label/value pair in a definition list. */
export function fact(label: string, value: string): HTMLDivElement {
  return h('div', {}, [h('dt', { text: label }), h('dd', { text: value })]);
}

/** Viewer-local date and time; falls back to the raw text when it is not a date. */
export function formatDate(iso: string): string {
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? iso : date.toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
}

export const shortSha = (sha: string): string => sha.slice(0, 12);
