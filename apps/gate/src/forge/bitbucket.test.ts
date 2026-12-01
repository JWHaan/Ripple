/** The Bitbucket adapter's agent lookups, over a stand-in for the fetch that Forge injects. */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { FakeBitbucket, SHA_A, TEST_PR } from '../testing/fakes.ts';
import { bitbucket } from './bitbucket.ts';

interface Reply {
  readonly status: number;
  readonly body?: unknown;
}

const forge = globalThis as unknown as { __forge_fetch__: (options: unknown, path: string) => Promise<Response> };

/** Answers every request with `reply` and reports what was asked. */
function bitbucketAnswers(reply: Reply | ((path: string) => Reply)): string[] {
  const asked: string[] = [];
  forge.__forge_fetch__ = async (_options, path) => {
    asked.push(path);
    const { status, body } = typeof reply === 'function' ? reply(path) : reply;
    return new Response(typeof body === 'string' ? body : JSON.stringify(body ?? {}), { status });
  };
  return asked;
}

const { workspaceUuid, repoUuid } = TEST_PR;
const REPOSITORY = {
  uuid: `{${repoUuid}}`,
  full_name: 'acme/auth-service',
  workspace: { uuid: `{${workspaceUuid}}`, slug: 'acme' },
  mainbranch: { type: 'branch', name: 'main' },
};
const find = (slug = 'auth-service') => bitbucket.findRepository(workspaceUuid, slug);
const head = (branch: string) => bitbucket.branchHead(workspaceUuid, repoUuid, branch);
const kindOf = (result: Awaited<ReturnType<typeof find>> | Awaited<ReturnType<typeof head>>) => (result.ok ? 'ok' : result.error.kind);

test('findRepository asks inside the paired workspace by uuid and unwraps what comes back', async () => {
  const asked = bitbucketAnswers({ status: 200, body: REPOSITORY });
  const expected = { workspaceUuid, repoUuid, workspaceSlug: 'acme', fullName: 'acme/auth-service', mainBranch: 'main' };
  assert.deepEqual(await find(), { ok: true, value: expected });
  assert.deepEqual(asked, [`/2.0/repositories/{${workspaceUuid}}/auth-service`]);
  bitbucketAnswers({ status: 200, body: { ...REPOSITORY, mainbranch: null } });
  assert.deepEqual(await find(), { ok: true, value: { ...expected, mainBranch: null } });
});

test('findRepository: reports the workspace that answered, even when it is not the one asked', async () => {
  const other = '33333333-3333-4333-8333-333333333333';
  bitbucketAnswers({ status: 200, body: { ...REPOSITORY, workspace: { uuid: `{${other}}`, slug: 'globex' } } });
  const result = await find();
  assert.ok(result.ok);
  assert.deepEqual([result.value.workspaceUuid, result.value.workspaceSlug], [other, 'globex']);
});

test('findRepository: 404 and 403 say "not found" to the route, everything else does not', async () => {
  const kinds: Record<number, string> = { 404: 'NOT_FOUND', 403: 'FORBIDDEN', 401: 'UPSTREAM', 429: 'RATE_LIMITED', 500: 'UPSTREAM', 503: 'UPSTREAM' };
  for (const [status, kind] of Object.entries(kinds)) {
    bitbucketAnswers({ status: Number(status) });
    assert.equal(kindOf(await find()), kind, status);
  }
  for (const body of ['<html>', {}, { ...REPOSITORY, uuid: 'nope' }, { ...REPOSITORY, workspace: { slug: 'acme' } }, { ...REPOSITORY, workspace: { uuid: '', slug: 'acme' } }, { values: [REPOSITORY] }]) {
    bitbucketAnswers({ status: 200, body });
    assert.equal(kindOf(await find()), 'MALFORMED', JSON.stringify(body));
  }
  forge.__forge_fetch__ = async () => Promise.reject(new Error('socket closed'));
  assert.equal(kindOf(await find()), 'UPSTREAM');
});

test('findRepository: a slug that could move the path is never sent', async () => {
  const asked = bitbucketAnswers({ status: 200, body: REPOSITORY });
  for (const slug of ['', '.', '..', 'a..b', '../x', 'a/b', 'a?b', 'a#b']) assert.equal((await find(slug)).ok, false, slug);
  assert.deepEqual(asked, []);
});

test('branchHead resolves a branch by name, slashes included, to its full commit', async () => {
  for (const [branch, path] of [['main', 'main'], ['release/2026/main', 'release/2026/main'], ['fix#1 ?', 'fix%231%20%3F'], ['a%2e', 'a%252e']] as const) {
    const asked = bitbucketAnswers({ status: 200, body: { name: branch, target: { hash: SHA_A } } });
    assert.deepEqual(await head(branch), { ok: true, value: SHA_A });
    assert.deepEqual(asked, [`/2.0/repositories/{${workspaceUuid}}/{${repoUuid}}/refs/branches/${path}?fields=name,target.hash`]);
  }
});

test('branchHead: a missing branch is NOT_FOUND; an answer about something else is refused', async () => {
  bitbucketAnswers({ status: 404 });
  assert.equal(kindOf(await head('main')), 'NOT_FOUND');
  for (const body of [{ name: 'other', target: { hash: SHA_A } }, { name: 'main', target: { hash: 'abc123' } }, { name: 'main' }, { values: [] }, 'nope']) {
    bitbucketAnswers({ status: 200, body });
    assert.equal(kindOf(await head('main')), 'MALFORMED', JSON.stringify(body));
  }
  const asked = bitbucketAnswers({ status: 200, body: { name: '', target: { hash: SHA_A } } });
  for (const branch of ['', '/', 'a//b', '..', 'a/../b', 'a/./b', 'a/']) assert.equal(kindOf(await head(branch)), 'MALFORMED', branch);
  assert.deepEqual(asked, []);
});

test('getPullRequest: only the pull request itself can be NOT_FOUND, not the commit it points at', async () => {
  const branch = (name: string) => ({ branch: { name }, commit: { hash: 'abc123' } });
  const pullRequest = {
    title: 't',
    state: 'OPEN',
    author: null,
    source: branch('feature'),
    destination: { ...branch('main'), repository: { full_name: 'acme/auth-service', links: { html: { href: 'https://bitbucket.org/acme/auth-service' } } } },
    links: { html: { href: 'https://bitbucket.org/acme/auth-service/pull-requests/7' } },
  };
  bitbucketAnswers({ status: 404 });
  const missing = await bitbucket.getPullRequest(TEST_PR);
  assert.ok(!missing.ok && missing.error.kind === 'NOT_FOUND');
  bitbucketAnswers((path) => (path.includes('/commit/') ? { status: 404 } : { status: 200, body: pullRequest }));
  const commitless = await bitbucket.getPullRequest(TEST_PR);
  assert.ok(!commitless.ok && commitless.error.kind === 'UPSTREAM');
});

const commit = (account_id: string, message = 'work') => ({ message, author: { raw: `${account_id} <x@example.invalid>`, user: { account_id: `712020:${account_id}`, display_name: account_id } } });
const snapshot = () => new FakeBitbucket().snapshot(TEST_PR);

test('getContributors reads the commits between the two ends that were analysed, whatever the pull request holds by then', async () => {
  const { headSha, destinationCommit } = snapshot();
  const asked = bitbucketAnswers((path) => (path.includes('/pullrequests/') ? { status: 200, body: { values: [commit('author')] } } : { status: 200, body: { values: [commit('author'), commit('mo', 'half of it\n\nCo-authored-by: Mia Dev <mia@example.invalid>')] } }));
  assert.deepEqual(await bitbucket.getContributors(snapshot()), { ok: true, value: { accountIds: ['712020:author', '712020:mo'], names: ['Mia Dev'] } });
  assert.deepEqual(asked, [`/2.0/repositories/{${workspaceUuid}}/{${repoUuid}}/commits/${headSha}?exclude=${destinationCommit}&pagelen=50&page=1`]);
});

test('getContributors follows every page, by number or by cursor, and never the link itself', async () => {
  for (const ctx of ['', 'c3Vic2V0']) {
    let page = 0;
    const asked = bitbucketAnswers(() => {
      page += 1;
      const next = page < 3 ? { next: `https://elsewhere.example/2.0/x?${ctx === '' ? '' : `ctx=${ctx}&`}page=${page + 1}&pagelen=1` } : {};
      return { status: 200, body: { values: [commit(`dev-${page}`)], ...next } };
    });
    const result = await bitbucket.getContributors(snapshot());
    assert.deepEqual(result.ok && result.value.accountIds, ['712020:dev-1', '712020:dev-2', '712020:dev-3']);
    assert.deepEqual(asked.map((path) => /page=(\d+)(?:&ctx=(\w+))?$/.exec(path)?.slice(1)), [['1', undefined], ['2', ctx || undefined], ['3', ctx || undefined]]);
    assert.ok(asked.every((path) => path.startsWith('/2.0/repositories/') && !path.includes('elsewhere')));
  }
});

test('getContributors: an incomplete list is an error, so nobody signs for their own change unnoticed', async () => {
  const cases: [string, Reply | ((path: string) => Reply)][] = [
    ['HTTP 404', { status: 404 }],
    ['HTTP 429', { status: 429 }],
    ['not a page', { status: 200, body: {} }],
    ['a next page that cannot be told', { status: 200, body: { values: [commit('a')], next: 'nonsense' } }],
    ['a next page without a number', { status: 200, body: { values: [commit('a')], next: 'https://api.bitbucket.org/2.0/x?pagelen=50' } }],
    ['more pages than are read', { status: 200, body: { values: [commit('a')], next: 'https://api.bitbucket.org/2.0/x?page=2' } }],
    ['a commit by nobody', { status: 200, body: { values: [{ message: 'x', author: null }] } }],
  ];
  for (const [label, reply] of cases) {
    bitbucketAnswers(reply);
    assert.equal((await bitbucket.getContributors(snapshot())).ok, false, label);
  }
});

const fileAt = (path: string) => bitbucket.getFile({ workspaceUuid, repoUuid }, SHA_A, path);
const srcOf = (path: string) => `/2.0/repositories/{${workspaceUuid}}/{${repoUuid}}/src/${SHA_A}/${path}`;

test('getFile: asks what the path is, and reads only a file', async () => {
  const file = bitbucketAnswers((path) => (path.endsWith('?format=meta') ? { status: 200, body: { type: 'commit_file', size: 3 } } : { status: 200, body: 'yml' }));
  assert.deepEqual(await fileAt('ripple.yml'), { ok: true, value: 'yml' });
  assert.deepEqual(file, [srcOf('ripple.yml?format=meta'), srcOf('ripple.yml')]);
  // Bitbucket answers a directory with a listing of it. As a file's text that would be a broken
  // declaration, and a broken one may be repaired by the pull request alone.
  const listing = { values: [{ path: 'ripple.yml/note.txt', type: 'commit_file' }], page: 1 };
  const directory = bitbucketAnswers((path) => ({ status: 200, body: path.endsWith('?format=meta') ? { type: 'commit_directory', path: 'ripple.yml' } : listing }));
  assert.deepEqual(await fileAt('ripple.yml'), { ok: true, value: null });
  assert.deepEqual(directory, [srcOf('ripple.yml?format=meta')]);
  bitbucketAnswers({ status: 404 });
  assert.deepEqual(await fileAt('ripple.yml'), { ok: true, value: null });
});

test('getFile: what is neither a file nor a directory is an error, and so is a file that cannot be read', async () => {
  for (const body of [{ type: 'commit_submodule' }, {}, 'no json', { values: [] }]) {
    bitbucketAnswers({ status: 200, body });
    const read = await fileAt('ripple.yml');
    assert.equal(read.ok ? 'ok' : read.error.kind, 'MALFORMED', JSON.stringify(body));
  }
  for (const [status, kind] of [[401, 'UPSTREAM'], [403, 'FORBIDDEN'], [404, 'UPSTREAM'], [503, 'UPSTREAM']] as const) {
    bitbucketAnswers((path) => (path.endsWith('?format=meta') ? { status: 200, body: { type: 'commit_file' } } : { status }));
    const read = await fileAt('ripple.yml');
    assert.equal(read.ok ? 'ok' : read.error.kind, kind, String(status));
    if (status === 404) continue;
    bitbucketAnswers({ status });
    const meta = await fileAt('ripple.yml');
    assert.equal(meta.ok ? 'ok' : meta.error.kind, kind, `meta ${status}`);
  }
});

test('a 401 says nothing about what was asked for, so it is worth another try everywhere', async () => {
  const snapshot = new FakeBitbucket().snapshot(TEST_PR);
  const reads = [
    () => bitbucket.getPullRequest(TEST_PR),
    () => bitbucket.getDiff(snapshot),
    () => bitbucket.getContributors(snapshot),
    () => bitbucket.everTouched(TEST_PR, SHA_A, 'ripple.yml'),
  ];
  for (const read of reads) {
    bitbucketAnswers({ status: 401 });
    const refused = await read();
    assert.equal(refused.ok ? 'ok' : refused.error.kind, 'UPSTREAM');
    bitbucketAnswers({ status: 403 });
    const forbidden = await read();
    assert.equal(forbidden.ok ? 'ok' : forbidden.error.kind, 'FORBIDDEN');
  }
});

test('everTouched asks for one commit of that path, from that commit back', async () => {
  const asked = bitbucketAnswers({ status: 200, body: { values: [{ hash: SHA_A }] } });
  assert.deepEqual(await bitbucket.everTouched(TEST_PR, SHA_A, 'ripple.yml'), { ok: true, value: true });
  assert.deepEqual(asked, [`/2.0/repositories/{${workspaceUuid}}/{${repoUuid}}/commits/${SHA_A}?path=ripple.yml&pagelen=1`]);
  bitbucketAnswers({ status: 200, body: { values: [] } });
  assert.deepEqual(await bitbucket.everTouched(TEST_PR, SHA_A, 'ripple.yml'), { ok: true, value: false });
  for (const body of [{}, { values: [{}] }, 'no json']) {
    bitbucketAnswers({ status: 200, body });
    const found = await bitbucket.everTouched(TEST_PR, SHA_A, 'ripple.yml');
    assert.equal(found.ok ? 'ok' : found.error.kind, 'MALFORMED');
  }
});
