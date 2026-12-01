/**
 * The seam between how an agent reaches Ripple (a token over MCP, or Rovo) and what it may do.
 * The transports produce a principal and call `ToolRunner`; they hold no other authority.
 */
import type { AccountId, McpToolError, McpToolIo, McpToolName, Result, SpaceKey } from '@ripple/contracts';

/** Who is calling. Every field comes from a verified credential or the Forge context. */
export interface AgentPrincipal {
  readonly kind: 'TOKEN' | 'ROVO';
  /** What the audit trail and the reviewers see. Never the client's self-reported name. */
  readonly agent: string;
  /** The person the agent acts for. They can neither sign nor override a commit it petitions for. */
  readonly onBehalfOf: AccountId;
  /** Which credential this is, for the record: labels are not unique. */
  readonly credential: string;
  /** The repositories it lists; null when access is decided by what the person can see. */
  readonly repositories: readonly string[] | null;
  /** May this principal be told who owns this space, and write to its card? */
  maySeeSpace(spaceKey: SpaceKey): Promise<Result<boolean, string>>;
  /**
   * May this principal know about this repository? `serviceSpace` is the Jira space that owns it,
   * null when none is declared. `false` must look exactly like "does not exist" to the caller.
   */
  mayAccess(repository: { readonly fullName: string; readonly serviceSpace: SpaceKey | null }): Promise<Result<boolean, string>>;
}

export type ToolOutcome<N extends McpToolName = McpToolName> = Result<McpToolIo[N]['output'], McpToolError>;

/** Validates `args` itself: callers pass whatever the agent sent. Never throws. */
export type ToolRunner = (principal: AgentPrincipal, name: McpToolName, args: unknown) => Promise<ToolOutcome>;
