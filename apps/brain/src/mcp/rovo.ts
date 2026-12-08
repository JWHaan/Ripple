/**
 * The agent tools as Rovo calls them: one Forge action per tool, acting for the person chatting.
 *
 * Who that is comes only from the Forge context. The payload is written by a model, so an account
 * id in it is just text, and everything but the tool's own inputs is left behind.
 */
import { createHash } from 'node:crypto';
import { decodeValue, err, errorMessage, ok, parseAccountId, type AccountId, type CapsuleToolIo, type CapsuleToolName, type JiraIssueKey, type McpToolError, type McpToolIo, type McpToolName, type Result, type SpaceKey } from '@ripple/contracts';
import { z } from 'zod';
import { isCapsuleTool, type CapsuleToolRunner } from './capsule-tools.ts';
import type { AgentPrincipal, ToolRunner } from './ports.ts';
import { INTERNAL, NOT_FOUND } from './tools.ts';

export const ROVO_AGENT = 'Atlassian Rovo';

export interface RovoPorts {
  /**
   * Can Jira be asked anything as the person chatting? Settled before a repository is looked for:
   * once it depends on the repository, the answer would say whether there is one.
   */
  canAskJira(): Promise<boolean>;
  /** May the person chatting browse this space? Asked as them. */
  mayBrowse(spaceKey: SpaceKey): Promise<Result<boolean, string>>;
  /** Counts one call against the caller; false = they have none left this minute. */
  allowCall(callerId: string): Promise<boolean>;
  /** The tools, reading the Teamwork Graph as `accountId`. */
  toolsFor(accountId: AccountId): Promise<Result<ToolRunner, string>>;
}

type Inputs = { readonly [N in McpToolName]: { readonly required: readonly (keyof McpToolIo[N]['input'])[]; readonly optional: readonly (keyof McpToolIo[N]['input'])[] } };
type CapsuleInputs = { readonly [N in CapsuleToolName]: { readonly required: readonly (keyof CapsuleToolIo[N]['input'])[]; readonly optional: readonly (keyof CapsuleToolIo[N]['input'])[] } };

const INPUTS: Inputs = {
  ripple_get_blocking_policies: { required: ['pr_id', 'repo_slug', 'workspace'], optional: [] },
  ripple_simulate_impact: { required: ['repo_slug', 'workspace', 'diff'], optional: [] },
  ripple_petition_consent: { required: ['pr_id', 'downstream_space', 'justification'], optional: ['migration_strategy', 'automated_test_evidence_url'] },
};

const CAPSULE_INPUTS: CapsuleInputs = {
  reprobase_get_capsule: { required: ['issue_key'], optional: [] },
  reprobase_list_capsules: { required: [], optional: ['status'] },
  reprobase_rerun_capsule: { required: ['issue_key', 'build'], optional: [] },
};

const RATE_LIMITED: McpToolError = { code: 'RATE_LIMITED', message: 'Too many calls. Wait a minute and try again.', retryable: true };
const UNAVAILABLE: McpToolError = { code: 'UPSTREAM_UNAVAILABLE', message: 'Ripple could not read its configuration. Try again in a minute.', retryable: true };

const CANNOT_ASK: McpToolError = { code: 'UPSTREAM_UNAVAILABLE', message: 'Ripple could not ask Jira what you may see. Try again in a minute.', retryable: true };

const invocation = z.object({ principal: z.object({ accountId: z.string() }) });

/** Pure: the person Forge says is chatting; null when it names nobody. */
export function rovoCaller(context: unknown): AccountId | null {
  const decoded = decodeValue(invocation, context);
  return decoded.ok ? parseAccountId(decoded.value.principal.accountId) : null;
}

/** Pure: the tool's own inputs and nothing else. An optional input sent empty counts as left out. */
export function rovoArguments(name: McpToolName | CapsuleToolName, payload: unknown): Record<string, unknown> {
  if (typeof payload !== 'object' || payload === null) return {};
  const read = (field: string): unknown => (Object.hasOwn(payload, field) ? Reflect.get(payload, field) : undefined);
  const { required, optional }: { readonly required: readonly string[]; readonly optional: readonly string[] } = isCapsuleTool(name) ? CAPSULE_INPUTS[name] : INPUTS[name];
  const present = [...required, ...optional.filter((field) => read(field) !== '')].filter((field) => read(field) !== undefined);
  return Object.fromEntries(present.map((field) => [field, read(field)]));
}

const callerId = (accountId: AccountId): string => `rovo-${createHash('sha256').update(accountId, 'utf8').digest('hex').slice(0, 16)}`;

function principalFor(ports: RovoPorts, accountId: AccountId): AgentPrincipal {
  return {
    kind: 'ROVO',
    agent: ROVO_AGENT,
    onBehalfOf: accountId,
    credential: 'Rovo',
    repositories: null,
    // Reading a service is not reading the owners of everything it names.
    maySeeSpace: (spaceKey) => ports.mayBrowse(spaceKey),
    // A repository that no Jira space owns is nobody's to ask about here.
    mayAccess: async ({ serviceSpace }) => (serviceSpace === null ? ok(false) : ports.mayBrowse(serviceSpace)),
  };
}

async function outcomeOf(ports: RovoPorts, name: McpToolName, payload: unknown, context: unknown): Promise<Result<object, McpToolError>> {
  const accountId = rovoCaller(context);
  if (accountId === null) return err(NOT_FOUND);
  if (!(await ports.allowCall(callerId(accountId)))) return err(RATE_LIMITED);
  if (!(await ports.canAskJira())) return err(CANNOT_ASK);
  const run = await ports.toolsFor(accountId);
  if (!run.ok) {
    console.error(`rovo ${name}: ${run.error}`);
    return err(UNAVAILABLE);
  }
  return run.value(principalFor(ports, accountId), name, rovoArguments(name, payload));
}

/** Answers one action. Never throws: Rovo would show the person whatever the failure said. */
export async function runRovoAction(ports: RovoPorts, name: McpToolName, payload: unknown, context: unknown): Promise<object> {
  try {
    const outcome = await outcomeOf(ports, name, payload, context);
    console.log(`rovo ${name}: ${outcome.ok ? 'ok' : outcome.error.code}`);
    return outcome.ok ? outcome.value : { error: outcome.error };
  } catch (cause) {
    console.error(`rovo ${name} failed: ${errorMessage(cause)}`);
    return { error: INTERNAL };
  }
}

// --- Reprobase capsule actions ------------------------------------------------------------

export interface RovoCapsulePorts {
  /** Can Jira be asked anything as the person chatting? */
  canAskJira(): Promise<boolean>;
  /** May the person chatting see this issue? Asked as them. */
  mayReadIssue(issueKey: JiraIssueKey): Promise<Result<boolean, string>>;
  allowCall(callerId: string): Promise<boolean>;
  /** The capsule tools. They need no Bitbucket pairing. */
  capsules(): Promise<CapsuleToolRunner>;
}

async function capsuleOutcomeOf(ports: RovoCapsulePorts, name: CapsuleToolName, payload: unknown, context: unknown): Promise<Result<object, McpToolError>> {
  const accountId = rovoCaller(context);
  if (accountId === null) return err(NOT_FOUND);
  if (!(await ports.allowCall(callerId(accountId)))) return err(RATE_LIMITED);
  if (!(await ports.canAskJira())) return err(CANNOT_ASK);
  const run = await ports.capsules();
  return run({ agent: ROVO_AGENT, mayReadIssue: (issueKey) => ports.mayReadIssue(issueKey) }, name, rovoArguments(name, payload));
}

/** Answers one capsule action. Never throws. */
export async function runRovoCapsuleAction(ports: RovoCapsulePorts, name: CapsuleToolName, payload: unknown, context: unknown): Promise<object> {
  try {
    const outcome = await capsuleOutcomeOf(ports, name, payload, context);
    console.log(`rovo ${name}: ${outcome.ok ? 'ok' : outcome.error.code}`);
    return outcome.ok ? outcome.value : { error: outcome.error };
  } catch (cause) {
    console.error(`rovo ${name} failed: ${errorMessage(cause)}`);
    return { error: INTERNAL };
  }
}
