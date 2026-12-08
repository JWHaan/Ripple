/**
 * Reprobase's three capsule tools for agents: read a capsule, list capsules, rerun one on a build.
 *
 * Agents read and replay; they never write. No tool takes a condition, a proof or an outcome as
 * input: a rerun's result is computed here, by the same code the capsule panel uses. Capsules hold
 * redacted state only, so what a tool returns is what the panel shows.
 *
 * Who may see a capsule is whoever may see its issue (`CapsuleAccess`). Until that is settled the
 * only answers are "not found" and "try again", as in tools.ts.
 */
import {
  CAPSULE_TOOL_NAMES,
  MAX_LISTED_CAPSULES,
  err,
  errorMessage,
  getCapsuleInputSchema,
  getCapsuleOutputSchema,
  listCapsulesInputSchema,
  listCapsulesOutputSchema,
  ok,
  parseJiraIssueKey,
  rerunCapsuleInputSchema,
  rerunCapsuleOutputSchema,
  type CapsuleRecord,
  type CapsuleToolIo,
  type CapsuleToolName,
  type JiraIssueKey,
  type ListCapsulesInput,
  type McpToolError,
  type RerunCapsuleInput,
  type Result,
} from '@ripple/contracts';
import { capsuleIntact, type Capsule } from '@ripple/capsule';
import type { z } from 'zod';
import { capsuleSummary, rerunCapsule, type CapsuleDeps, type StoredCapsule } from '../capsules.ts';
import { SourceUnavailable } from '../live-source.ts';

/** Who is asking, and what they may see. */
export interface CapsuleAccess {
  /** For the log only: the agent's verified name, never one it gave itself. */
  readonly agent: string;
  /** May this caller see the issue? `false` must look exactly like "no such issue". */
  mayReadIssue(issueKey: JiraIssueKey): Promise<Result<boolean, string>>;
}

/**
 * A token over MCP: issued by a Jira admin, it may read and rerun any capsule on the site, as a
 * CLI token may. Capsules hold redacted state only, and the token was already checked.
 */
export const tokenCapsuleAccess = (principal: { readonly agent: string }): CapsuleAccess => ({ agent: principal.agent, mayReadIssue: async () => ok(true) });

export type CapsuleToolOutcome<N extends CapsuleToolName = CapsuleToolName> = Result<CapsuleToolIo[N]['output'], McpToolError>;

/** Validates `args` itself: callers pass whatever the agent sent. Never throws. */
export type CapsuleToolRunner = (access: CapsuleAccess, name: CapsuleToolName, args: unknown) => Promise<CapsuleToolOutcome>;

export const isCapsuleTool = (name: unknown): name is CapsuleToolName => CAPSULE_TOOL_NAMES.some((tool) => tool === name);

const toolError = (code: McpToolError['code'], message: string, retryable = false): McpToolError => ({ code, message, retryable });

/** One value for "no such issue" and "you may not see it". */
export const NO_SUCH_ISSUE = toolError('NOT_FOUND', 'There is no such issue, or you may not see it, or that could not be checked just now.');
const NO_CAPSULE = toolError('NO_CAPSULE', 'This issue has no Reprobase capsule yet. Someone has to press Reproduce in its capsule panel first.');
const TAMPERED = toolError('CAPSULE_TAMPERED', 'This capsule no longer matches its hash, so nothing in it can be trusted and Reprobase will not replay it.');
const SOURCE_DOWN = toolError('UPSTREAM_UNAVAILABLE', 'Reprobase could not reach the customer state it replays against. Try again in a minute.', true);
const INTERNAL = toolError('INTERNAL', 'Reprobase hit an internal error.');
const unknownBuild = (builds: readonly string[]): McpToolError =>
  toolError('INVALID_INPUT', builds.length === 0 ? 'build: no build can be replayed right now.' : `build: must be one of ${builds.join(', ')}.`);

/** Names the field and the rule, never the value: errors get read by models. */
function invalidArguments(issue: z.core.$ZodIssue | undefined): McpToolError {
  const field = issue?.path[0];
  if (issue === undefined || typeof field !== 'string') return toolError('INVALID_INPUT', 'arguments: must be an object with only the documented fields.');
  return toolError('INVALID_INPUT', `${field}: does not have the documented form.`);
}

/** The capsule as an agent sees it: the panel's summary, in the tool's own field names. */
export function capsuleRecord(issueKey: JiraIssueKey, capsule: Capsule, builds: readonly string[]): CapsuleRecord {
  const summary = capsuleSummary(capsule, builds);
  return {
    capsule_id: summary.id,
    issue_key: issueKey,
    intact: summary.intact,
    status: summary.status,
    minimality: summary.minimality,
    customer: summary.tenant,
    scenario: summary.scenario,
    build: summary.build,
    failure: { error_class: summary.signature.errorClass, message: summary.signature.message, frame: summary.signature.frame },
    conditions: summary.conditions.map((condition) => ({ id: condition.id, kind: condition.kind, label: condition.label, baseline_label: condition.baselineLabel, requires: condition.requires })),
    differences: summary.differences,
    ruled_out: summary.ruledOut,
    proof: { holds: summary.proof.holds, rows: summary.proof.rows.map((row) => ({ label: row.label, removed: row.removed, outcome: row.outcome })) },
    exposure: summary.exposure,
    reruns: summary.reruns.map((entry) => ({ build: entry.build, commit: entry.commit, outcome: entry.outcome, at: entry.at })),
    builds: summary.builds,
    created_at: summary.createdAt,
    // A tampered capsule's text is not offered as something to act on.
    fix_prompt: summary.intact ? summary.fixPrompt : '',
  };
}

/** Null = the caller may see this issue. */
async function hidden(access: CapsuleAccess, issueKey: JiraIssueKey): Promise<McpToolError | null> {
  const allowed = await access.mayReadIssue(issueKey);
  if (!allowed.ok) {
    console.error(`capsule tools: access to ${issueKey} could not be checked: ${allowed.error}`);
    return NO_SUCH_ISSUE;
  }
  return allowed.value ? null : NO_SUCH_ISSUE;
}

/** The capsule on an issue the caller may see. */
async function visibleCapsule(deps: CapsuleDeps, access: CapsuleAccess, raw: string): Promise<Result<{ readonly issueKey: JiraIssueKey; readonly capsule: Capsule }, McpToolError>> {
  const issueKey = parseJiraIssueKey(raw);
  if (issueKey === null) return err(toolError('INVALID_INPUT', 'issue_key: does not have the documented form.'));
  const refused = await hidden(access, issueKey);
  if (refused !== null) return err(refused);
  const capsule = await deps.store.getCapsule(issueKey);
  return capsule === null ? err(NO_CAPSULE) : ok({ issueKey, capsule });
}

async function getCapsule(deps: CapsuleDeps, access: CapsuleAccess, input: { readonly issue_key: string }): Promise<CapsuleToolOutcome<'reprobase_get_capsule'>> {
  const found = await visibleCapsule(deps, access, input.issue_key);
  if (!found.ok) return found;
  return ok({ capsule: capsuleRecord(found.value.issueKey, found.value.capsule, deps.source.adapter.builds) });
}

/** Newest first; access is asked only until enough are found, so a long list costs few lookups. */
async function listCapsules(deps: CapsuleDeps, access: CapsuleAccess, input: ListCapsulesInput): Promise<CapsuleToolOutcome<'reprobase_list_capsules'>> {
  const stored = (await deps.store.listCapsules())
    .filter(({ capsule }) => input.status === undefined || capsule.status === input.status)
    .sort((a, b) => b.capsule.createdAt.localeCompare(a.capsule.createdAt));
  const shown: StoredCapsule[] = [];
  for (const entry of stored) {
    if (shown.length >= MAX_LISTED_CAPSULES) break;
    if ((await hidden(access, entry.issueKey)) === null) shown.push(entry);
  }
  return ok({
    capsules: shown.map(({ issueKey, capsule }) => ({
      capsule_id: capsule.id,
      issue_key: issueKey,
      intact: capsuleIntact(capsule),
      status: capsule.status,
      scenario: capsule.scenario.title,
      conditions: capsule.conditions.length,
      created_at: capsule.createdAt,
    })),
  });
}

async function rerun(deps: CapsuleDeps, access: CapsuleAccess, input: RerunCapsuleInput): Promise<CapsuleToolOutcome<'reprobase_rerun_capsule'>> {
  const found = await visibleCapsule(deps, access, input.issue_key);
  if (!found.ok) return found;
  const { issueKey, capsule } = found.value;
  if (!capsuleIntact(capsule)) return err(TAMPERED);
  const builds = deps.source.adapter.builds;
  if (!builds.includes(input.build)) return err(unknownBuild(builds));
  try {
    const result = await rerunCapsule(deps, issueKey, input.build);
    if (!result.ok) {
      console.error(`capsule tools: rerun of ${issueKey} refused: ${result.message}`);
      return err(INTERNAL);
    }
  } catch (cause) {
    if (cause instanceof SourceUnavailable) return err(SOURCE_DOWN);
    throw cause;
  }
  const updated = await deps.store.getCapsule(issueKey);
  const last = updated?.reruns.at(-1);
  if (updated === null || last === undefined || last.build !== input.build) return err(INTERNAL);
  console.log(`capsule tools: ${access.agent} reran ${updated.id} on ${input.build}: ${last.outcome}`);
  return ok({ capsule_id: updated.id, issue_key: issueKey, build: last.build, outcome: last.outcome, status: updated.status, at: last.at });
}

async function validated<I, O>(input: z.ZodType<I>, output: z.ZodType<O>, args: unknown, tool: (input: I) => Promise<Result<O, McpToolError>>): Promise<Result<O, McpToolError>> {
  const decoded = input.safeParse(args);
  if (!decoded.success) return err(invalidArguments(decoded.error.issues[0]));
  const outcome = await tool(decoded.data);
  if (!outcome.ok) return outcome;
  const checked = output.safeParse(outcome.value);
  if (!checked.success) throw new Error(`output does not match its schema: ${errorMessage(checked.error)}`);
  return ok(checked.data);
}

export function capsuleToolRunner(deps: CapsuleDeps): CapsuleToolRunner {
  return async (access, name, args): Promise<CapsuleToolOutcome> => {
    try {
      switch (name) {
        case 'reprobase_get_capsule':
          return await validated(getCapsuleInputSchema, getCapsuleOutputSchema, args, (input) => getCapsule(deps, access, input));
        case 'reprobase_list_capsules':
          return await validated(listCapsulesInputSchema, listCapsulesOutputSchema, args, (input) => listCapsules(deps, access, input));
        case 'reprobase_rerun_capsule':
          return await validated(rerunCapsuleInputSchema, rerunCapsuleOutputSchema, args, (input) => rerun(deps, access, input));
      }
    } catch (cause) {
      console.error(`${name} failed: ${errorMessage(cause)}`);
      return err(INTERNAL);
    }
  };
}
