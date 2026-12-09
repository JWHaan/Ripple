// Stand-in for @forge/bridge in the local preview. Every invoke goes to the preview server, which
// runs the same resolver logic as the app, with Jira and Forge storage kept in memory.
const params = new URLSearchParams(location.search);
const page = location.pathname.split('/').filter(Boolean)[0] ?? 'demo-lab';

export async function invoke(method, payload) {
  const response = await fetch('/invoke', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ page, issue: params.get('issue'), method, payload: payload ?? {} }),
  });
  if (!response.ok) throw new Error(`preview: ${method} failed with ${response.status}`);
  return response.json();
}

export const router = {
  open: async (url) => {
    (window.top ?? window).location.href = url;
  },
  navigate: async (url) => {
    (window.top ?? window).location.href = url;
  },
};

export const view = { getContext: async () => ({ extension: { issue: { key: params.get('issue') } } }) };
