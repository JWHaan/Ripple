/**
 * The capsule check's reads from Bitbucket: the guard file and the Pipelines run of a commit.
 * Needs `read:pipeline:bitbucket` on top of Gate's existing scopes.
 *
 * Pipelines' own commit filter misses pull request builds when given a full hash (BCLOUD-23160),
 * so runs are listed newest first and matched here instead.
 */
import api, { route, type APIResponse } from '@forge/api';
import { decodeValue, err, errorMessage, ok, type CommitSha, type Result } from '@ripple/contracts';
import { z } from 'zod';
import { CAPSULE_GUARD_PATH, MAX_LOG_CHARS, sameCommit, type CapsulePort, type PipelineResultName, type PipelineRun, type PipelineStateName, type PipelineStep } from '../capsule-gate.ts';
import type { BitbucketError, BitbucketPort, RepoRef } from '../ports.ts';

/** How many of the newest runs are searched for the head commit. */
const RUNS_SCANNED = 50;

const STATES: readonly PipelineStateName[] = ['PENDING', 'IN_PROGRESS', 'COMPLETED', 'PAUSED', 'HALTED'];
const RESULTS: readonly PipelineResultName[] = ['SUCCESSFUL', 'FAILED', 'ERROR', 'STOPPED', 'EXPIRED', 'NOT_RUN', 'SKIPPED'];

const stateSchema = z.object({ name: z.string(), result: z.object({ name: z.string() }).nullish() });

const runsSchema = z.object({
  values: z.array(
    z.object({
      uuid: z.string(),
      build_number: z.number().int(),
      created_on: z.string(),
      state: stateSchema,
      target: z.object({ commit: z.object({ hash: z.string() }).nullish() }).nullish(),
    }),
  ),
});

const stepsSchema = z.object({
  values: z.array(z.object({ uuid: z.string(), name: z.string().nullish(), state: stateSchema })),
});

const BRACED_UUID = /^\{[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\}$/i;

const stateOf = (name: string): PipelineStateName => (STATES as readonly string[]).includes(name) ? (name as PipelineStateName) : 'UNKNOWN';
const resultOf = (state: z.infer<typeof stateSchema>): PipelineResultName | null => {
  const name = state.result?.name;
  if (name === undefined) return null;
  return (RESULTS as readonly string[]).includes(name) ? (name as PipelineResultName) : 'UNKNOWN';
};

function failure(status: number, what: string): BitbucketError {
  const kind = status === 404 ? 'NOT_FOUND' : status === 403 || status === 401 ? 'FORBIDDEN' : status === 429 ? 'RATE_LIMITED' : 'UPSTREAM';
  return { kind, message: `${what}: HTTP ${status}` };
}

async function call(request: () => Promise<APIResponse>, what: string): Promise<Result<APIResponse, BitbucketError>> {
  try {
    return ok(await request());
  } catch (cause) {
    return err({ kind: 'UPSTREAM', message: `${what}: ${errorMessage(cause)}` });
  }
}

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

const wrap = (uuid: string): string => `{${uuid}}`;

export function capsulePort(bitbucket: BitbucketPort): CapsulePort {
  return {
    guardFile: (repo: RepoRef, commit: string) => bitbucket.getFile(repo, commit, CAPSULE_GUARD_PATH),

    async runsAt(repo: RepoRef, headSha: CommitSha): Promise<Result<readonly PipelineRun[], BitbucketError>> {
      const ws = wrap(repo.workspaceUuid);
      const rp = wrap(repo.repoUuid);
      const listed = await readJson(
        () => api.asApp().requestBitbucket(route`/2.0/repositories/${ws}/${rp}/pipelines/?sort=-created_on&pagelen=${RUNS_SCANNED}`),
        runsSchema,
        'list pipelines',
      );
      if (!listed.ok) return listed;
      const runs = listed.value.values
        .filter((run) => BRACED_UUID.test(run.uuid) && run.target?.commit?.hash !== undefined && sameCommit(run.target.commit.hash, headSha))
        .map((run): PipelineRun => ({
          uuid: run.uuid,
          buildNumber: run.build_number,
          commit: run.target?.commit?.hash ?? '',
          state: stateOf(run.state.name),
          result: resultOf(run.state),
          createdOn: run.created_on,
        }))
        .sort((a, b) => b.buildNumber - a.buildNumber);
      return ok(runs);
    },

    async steps(repo: RepoRef, runUuid: string): Promise<Result<readonly PipelineStep[], BitbucketError>> {
      if (!BRACED_UUID.test(runUuid)) return err({ kind: 'MALFORMED', message: 'read pipeline steps: not a pipeline id' });
      const ws = wrap(repo.workspaceUuid);
      const rp = wrap(repo.repoUuid);
      const listed = await readJson(
        () => api.asApp().requestBitbucket(route`/2.0/repositories/${ws}/${rp}/pipelines/${runUuid}/steps/?pagelen=100`),
        stepsSchema,
        'read pipeline steps',
      );
      if (!listed.ok) return listed;
      return ok(
        listed.value.values
          .filter((step) => BRACED_UUID.test(step.uuid))
          .map((step): PipelineStep => ({ uuid: step.uuid, name: step.name ?? '', state: stateOf(step.state.name), result: resultOf(step.state) })),
      );
    },

    async stepLog(repo: RepoRef, runUuid: string, stepUuid: string): Promise<Result<string, BitbucketError>> {
      if (!BRACED_UUID.test(runUuid) || !BRACED_UUID.test(stepUuid)) return err({ kind: 'MALFORMED', message: 'read step log: not a step id' });
      const ws = wrap(repo.workspaceUuid);
      const rp = wrap(repo.repoUuid);
      const path = route`/2.0/repositories/${ws}/${rp}/pipelines/${runUuid}/steps/${stepUuid}/log`;
      // The tail is where the result lines are; the endpoint supports Range requests.
      let response = await call(() => api.asApp().requestBitbucket(path, { headers: { Range: `bytes=-${MAX_LOG_CHARS}` } }), 'read step log');
      if (response.ok && response.value.status === 416) response = await call(() => api.asApp().requestBitbucket(path), 'read step log');
      if (!response.ok) return response;
      if (!response.value.ok) return err(failure(response.value.status, 'read step log'));
      const text = await response.value.text();
      return ok(text.length > MAX_LOG_CHARS ? text.slice(-MAX_LOG_CHARS) : text);
    },
  };
}
