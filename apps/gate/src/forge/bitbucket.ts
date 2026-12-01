/** Bitbucket Cloud REST adapter (workspace scopes only). */
import api, { assumeTrustedRoute, route, type APIResponse } from '@forge/api';
import {
  decodeValue,
  err,
  errorMessage,
  ok,
  parseAccountId,
  parseCommitSha,
  parseRepoUuid,
  parseWorkspaceUuid,
  type CommitSha,
  type PrRef,
  type RepoUuid,
  type Result,
  type WorkspaceUuid,
} from '@ripple/contracts';
import { z } from 'zod';
import { contributorsOf, type RawCommit } from '../contributors.ts';
import type { BitbucketError, BitbucketPort, Contributors, RepoRef, RepositoryFacts } from '../ports.ts';
import type { PullRequestSnapshot } from '../types.ts';

const pullRequestSchema = z.object({
  title: z.string(),
  state: z.enum(['OPEN', 'MERGED', 'DECLINED', 'SUPERSEDED']),
  author: z.object({ account_id: z.string().optional(), display_name: z.string().optional() }).nullish(),
  source: z.object({ branch: z.object({ name: z.string() }), commit: z.object({ hash: z.string() }) }),
  destination: z.object({
    branch: z.object({ name: z.string() }),
    commit: z.object({ hash: z.string() }),
    repository: z.object({
      full_name: z.string(),
      links: z.object({ html: z.object({ href: z.string() }) }),
    }),
  }),
  links: z.object({ html: z.object({ href: z.string() }) }),
});

const commitSchema = z.object({ hash: z.string() });

const MAX_COMMIT_PAGES = 10;

/** Where the next page starts, taken from its link: only these two values, and never the link itself. */
function cursorOf(link: string): { readonly page: string; readonly ctx: string } | null {
  if (!URL.canParse(link)) return null;
  const { searchParams } = new URL(link);
  const page = searchParams.get('page') ?? '';
  return page === '' ? null : { page, ctx: searchParams.get('ctx') ?? '' };
}

const commitsPageSchema = z.object({
  values: z.array(
    z.object({
      message: z.string(),
      author: z
        .object({
          raw: z.string().optional(),
          user: z.object({ account_id: z.string().optional(), display_name: z.string().optional() }).optional(),
        })
        .nullish(),
    }),
  ),
  next: z.string().optional(),
});

const repositorySchema = z.object({
  uuid: z.string(),
  full_name: z.string(),
  workspace: z.object({ uuid: z.string(), slug: z.string() }),
  mainbranch: z.object({ name: z.string() }).nullish(),
});

/** What `src` says a path is. A third kind would be something nobody here knows how to read. */
const entrySchema = z.object({ type: z.enum(['commit_file', 'commit_directory']) });

const branchSchema = z.object({ name: z.string(), target: z.object({ hash: z.string() }) });

/** 401 is this app failing to sign in: unlike 403 and 404 it says nothing about what was asked for, and passes. */
function failure(status: number, what: string): BitbucketError {
  const kind =
    status === 404 ? 'NOT_FOUND' : status === 403 ? 'FORBIDDEN' : status === 429 ? 'RATE_LIMITED' : 'UPSTREAM';
  return { kind, message: `${what}: HTTP ${status}` };
}

async function call(request: () => Promise<APIResponse>, what: string): Promise<Result<APIResponse, BitbucketError>> {
  try {
    return ok(await request());
  } catch (cause) {
    return err({ kind: 'UPSTREAM', message: `${what}: ${errorMessage(cause)}` });
  }
}

/** One GET, decoded. A body that is not the expected JSON is an error, never an exception. */
async function readJson<T>(request: () => Promise<APIResponse>, schema: z.ZodType<T>, what: string): Promise<Result<T, BitbucketError>> {
  const response = await call(request, what);
  if (!response.ok) return response;
  if (!response.value.ok) return err(failure(response.value.status, what));
  let body: unknown;
  try {
    body = await response.value.json();
  } catch {
    return err({ kind: 'MALFORMED', message: `${what}: the response is not JSON` });
  }
  const decoded = decodeValue(schema, body);
  return decoded.ok ? decoded : err({ kind: 'MALFORMED', message: `${what}: ${decoded.error.message}` });
}

/** Encodes each segment and keeps the slashes: `route` refuses a parameter that contains one. */
const pathRoute = (path: string) => assumeTrustedRoute(path.split('/').map(encodeURIComponent).join('/'));

/**
 * A slug or branch that could name some other resource. `..` is refused wherever it stands: git
 * allows it in no branch name, and `route` in no parameter.
 */
const escapes = (path: string): boolean => path.split('/').some((segment) => segment === '' || segment === '.' || segment.includes('..'));

/** Bitbucket accepts `{uuid}` wherever a workspace or repository slug is expected. */
const wrap = (uuid: string): string => `{${uuid}}`;

export const bitbucket: BitbucketPort = {
  async getPullRequest(pr: PrRef): Promise<Result<PullRequestSnapshot, BitbucketError>> {
    const ws = wrap(pr.workspaceUuid);
    const repo = wrap(pr.repoUuid);
    const response = await call(
      () => api.asApp().requestBitbucket(route`/2.0/repositories/${ws}/${repo}/pullrequests/${pr.prId}`),
      'read pull request',
    );
    if (!response.ok) return response;
    if (!response.value.ok) return err(failure(response.value.status, 'read pull request'));
    const body: unknown = await response.value.json();
    const decoded = decodeValue(pullRequestSchema, body);
    if (!decoded.ok) return err({ kind: 'MALFORMED', message: `pull request payload: ${decoded.error.message}` });
    const data = decoded.value;

    // Pull request payloads carry an abbreviated hash; Ripple only ever stores full SHAs.
    let headSha: CommitSha | null = parseCommitSha(data.source.commit.hash);
    if (headSha === null) {
      const commit = await call(
        () => api.asApp().requestBitbucket(route`/2.0/repositories/${ws}/${repo}/commit/${data.source.commit.hash}`),
        'resolve head commit',
      );
      if (!commit.ok) return commit;
      // NOT_FOUND is reserved for the pull request itself: this one exists, its commit is what is missing.
      if (commit.value.status === 404) return err({ kind: 'UPSTREAM', message: 'resolve head commit: HTTP 404' });
      if (!commit.value.ok) return err(failure(commit.value.status, 'resolve head commit'));
      const commitBody: unknown = await commit.value.json();
      const resolved = decodeValue(commitSchema, commitBody);
      headSha = resolved.ok ? parseCommitSha(resolved.value.hash) : null;
      if (headSha === null) return err({ kind: 'MALFORMED', message: 'head commit did not resolve to a 40-character SHA' });
    }

    const author = data.author?.account_id;
    return ok({
      ref: pr,
      headSha,
      destinationCommit: data.destination.commit.hash,
      state: data.state,
      repo: { fullName: data.destination.repository.full_name, url: data.destination.repository.links.html.href },
      descriptor: {
        title: data.title,
        url: data.links.html.href,
        authorAccountId: author === undefined ? null : parseAccountId(author),
        sourceBranch: data.source.branch.name,
        destinationBranch: data.destination.branch.name,
      },
      authorDisplayName: data.author?.display_name ?? null,
    });
  },

  async getDiff(snapshot: PullRequestSnapshot): Promise<Result<string, BitbucketError>> {
    const ws = wrap(snapshot.ref.workspaceUuid);
    const repo = wrap(snapshot.ref.repoUuid);
    // Pinned to the head SHA (not "the PR's current diff") so the result cannot drift mid-evaluation.
    // The `..` must stay in the template literal: `route` rejects any interpolated value
    // containing `..` as a path manipulation attempt.
    const head = snapshot.headSha;
    const base = snapshot.destinationCommit;
    const response = await call(
      () => api.asApp().requestBitbucket(route`/2.0/repositories/${ws}/${repo}/diff/${head}..${base}`),
      'read diff',
    );
    if (!response.ok) return response;
    if (!response.value.ok) return err(failure(response.value.status, 'read diff'));
    return ok(await response.value.text());
  },

  async getFile({ workspaceUuid, repoUuid }: RepoRef, commit: string, path: string): Promise<Result<string | null, BitbucketError>> {
    const ws = wrap(workspaceUuid);
    const repo = wrap(repoUuid);
    const encodedPath = pathRoute(path);
    // Asked for a directory, Bitbucket answers with a listing of it, which must not be read as a file's text.
    const entry = await readJson(
      () => api.asApp().requestBitbucket(route`/2.0/repositories/${ws}/${repo}/src/${commit}/${encodedPath}?format=meta`),
      entrySchema,
      'read file',
    );
    if (!entry.ok) return entry.error.kind === 'NOT_FOUND' ? ok(null) : entry;
    if (entry.value.type === 'commit_directory') return ok(null);
    const response = await call(
      () => api.asApp().requestBitbucket(route`/2.0/repositories/${ws}/${repo}/src/${commit}/${encodedPath}`),
      'read file',
    );
    if (!response.ok) return response;
    if (response.value.status === 404) return err({ kind: 'UPSTREAM', message: 'read file: listed, but HTTP 404' });
    if (!response.value.ok) return err(failure(response.value.status, 'read file'));
    return ok(await response.value.text());
  },

  async everTouched({ workspaceUuid, repoUuid }: RepoRef, commit: CommitSha, path: string): Promise<Result<boolean, BitbucketError>> {
    const ws = wrap(workspaceUuid);
    const repo = wrap(repoUuid);
    const found = await readJson(
      () => api.asApp().requestBitbucket(route`/2.0/repositories/${ws}/${repo}/commits/${commit}?path=${path}&pagelen=1`),
      z.object({ values: z.array(commitSchema) }),
      'read history',
    );
    return found.ok ? ok(found.value.values.length > 0) : found;
  },

  async getContributors(snapshot: PullRequestSnapshot): Promise<Result<Contributors, BitbucketError>> {
    const ws = wrap(snapshot.ref.workspaceUuid);
    const repo = wrap(snapshot.ref.repoUuid);
    const commits: RawCommit[] = [];
    // The commits of exactly what was analysed, by its two ends: what the pull request holds while this
    // runs may be something else for a moment, and then whoever wrote part of this could sign it.
    let next: { readonly page: string; readonly ctx: string } | null = { page: '1', ctx: '' };
    for (let page = 1; next !== null; page += 1) {
      if (page > MAX_COMMIT_PAGES) return err({ kind: 'TOO_MANY_PAGES', message: `pull request has more than ${MAX_COMMIT_PAGES} pages of commits` });
      const at: { readonly page: string; readonly ctx: string } = next;
      const base = route`/2.0/repositories/${ws}/${repo}/commits/${snapshot.headSha}?exclude=${snapshot.destinationCommit}&pagelen=50&page=${at.page}`;
      const response = await call(() => api.asApp().requestBitbucket(at.ctx === '' ? base : route`/2.0/repositories/${ws}/${repo}/commits/${snapshot.headSha}?exclude=${snapshot.destinationCommit}&pagelen=50&page=${at.page}&ctx=${at.ctx}`), 'read commits');
      if (!response.ok) return response;
      if (!response.value.ok) return err(failure(response.value.status, 'read commits'));
      const body: unknown = await response.value.json();
      const decoded = decodeValue(commitsPageSchema, body);
      if (!decoded.ok) return err({ kind: 'MALFORMED', message: `commits payload: ${decoded.error.message}` });
      commits.push(...decoded.value.values);
      next = decoded.value.next === undefined ? null : cursorOf(decoded.value.next);
      if (decoded.value.next !== undefined && next === null) return err({ kind: 'MALFORMED', message: 'commits payload: unusable next page' });
    }
    const folded = contributorsOf(commits);
    if (!folded.ok) return err({ kind: 'MALFORMED', message: folded.error });
    return ok(folded.value);
  },

  async findRepository(workspaceUuid: WorkspaceUuid, repoSlug: string): Promise<Result<RepositoryFacts, BitbucketError>> {
    if (escapes(repoSlug)) return err({ kind: 'NOT_FOUND', message: 'find repository: not a slug' });
    const ws = wrap(workspaceUuid);
    const found = await readJson(() => api.asApp().requestBitbucket(route`/2.0/repositories/${ws}/${repoSlug}`), repositorySchema, 'find repository');
    if (!found.ok) return found;
    const { uuid, full_name: fullName, workspace, mainbranch } = found.value;
    const repoUuid = parseRepoUuid(uuid);
    const answeredBy = parseWorkspaceUuid(workspace.uuid);
    if (repoUuid === null || answeredBy === null) return err({ kind: 'MALFORMED', message: 'find repository: unusable uuid' });
    return ok({ workspaceUuid: answeredBy, workspaceSlug: workspace.slug, repoUuid, fullName, mainBranch: mainbranch?.name ?? null });
  },

  async branchHead(workspaceUuid: WorkspaceUuid, repoUuid: RepoUuid, branch: string): Promise<Result<CommitSha, BitbucketError>> {
    if (escapes(branch)) return err({ kind: 'MALFORMED', message: 'read branch: not a branch name' });
    const ws = wrap(workspaceUuid);
    const repo = wrap(repoUuid);
    const name = pathRoute(branch);
    const found = await readJson(
      () => api.asApp().requestBitbucket(route`/2.0/repositories/${ws}/${repo}/refs/branches/${name}?fields=name,target.hash`),
      branchSchema,
      'read branch',
    );
    if (!found.ok) return found;
    const sha = found.value.name === branch ? parseCommitSha(found.value.target.hash) : null;
    return sha === null ? err({ kind: 'MALFORMED', message: 'read branch: no 40-character SHA for this branch' }) : ok(sha);
  },
};
