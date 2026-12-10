const as = new URLSearchParams(location.search).get('as');
export async function invoke(method, payload) {
  const r = await fetch('/gate/invoke', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ as, method, payload: payload ?? {} }) });
  return r.json();
}
export const router = { open: async (url) => { window.open(url, '_blank'); } };
export const view = { getContext: async () => ({}) };
export const events = { on: () => ({ unsubscribe() {} }) };
