/**
 * Small DOM builder. Every string reaches the page through textContent or setAttribute,
 * never through markup, because all of it can come from another user's data.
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

/** One label/value pair in a definition list. */
export function fact(label: string, value: string): HTMLDivElement {
  return h('div', {}, [h('dt', { text: label }), h('dd', { className: 'mono', text: value })]);
}

/** Viewer-local date and time; falls back to the raw text when it is not a date. */
export function formatDate(iso: string): string {
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? iso : date.toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
}
