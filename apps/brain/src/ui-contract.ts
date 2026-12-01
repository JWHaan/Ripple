/** Page <-> resolver contracts for Brain (apps/brain/src/ui). */
export interface AdminSettings {
  /** Jira project that receives override requests. Empty = not set. */
  readonly riskProjectKey: string;
  /** Issue type for override requests and consent tasks. */
  readonly issueType: string;
  /** Name of the Jira status that means a risk officer accepted the risk. */
  readonly overrideStatus: string;
  /** Account ids allowed to make that transition. Empty = nobody can override. */
  readonly riskOfficers: readonly string[];
}

export type AdminView =
  | { readonly status: 'FORBIDDEN' | 'UNAVAILABLE'; readonly message: string }
  | {
      readonly status: 'READY';
      readonly pairing: { readonly status: 'UNPAIRED' | 'PENDING' | 'ACTIVE'; readonly workspaceUuid: string | null; readonly pairedAt: string | null };
      readonly settings: AdminSettings;
    };

export type AdminResult = { readonly ok: boolean; readonly message: string; readonly view: AdminView };

export interface AdminResolverApi {
  readonly getAdmin: { readonly payload: Record<string, never>; readonly result: AdminView };
  /** `connection` is shown once and never stored in readable form. */
  readonly generateCode: {
    readonly payload: Record<string, never>;
    readonly result: { readonly ok: true; readonly connection: string; readonly expiresAt: string } | { readonly ok: false; readonly message: string };
  };
  readonly unpair: { readonly payload: { readonly force: boolean }; readonly result: AdminResult };
  readonly saveSettings: { readonly payload: AdminSettings; readonly result: AdminResult };
}

/** A credential for an agent outside Atlassian, as the admin page lists it. Never the secret. */
export interface AgentTokenView {
  readonly id: string;
  readonly label: string;
  readonly issuedBy: string;
  readonly repositories: readonly string[];
  readonly issuedAt: string;
  readonly expiresAt: string;
  readonly status: 'ACTIVE' | 'EXPIRED' | 'REVOKED';
}

export type AgentAccessView =
  | { readonly status: 'FORBIDDEN' | 'UNAVAILABLE'; readonly message: string }
  | { readonly status: 'READY'; readonly endpoint: string; readonly tokens: readonly AgentTokenView[] };

/** Same resolver as AdminResolverApi; kept apart because it has its own section on the page. */
export interface AgentAccessResolverApi {
  readonly getAgentAccess: { readonly payload: Record<string, never>; readonly result: AgentAccessView };
  /** `token` is returned exactly once; only its hash is stored. */
  readonly issueAgentToken: {
    readonly payload: { readonly label: string; readonly repositories: readonly string[]; readonly days: number };
    readonly result: { readonly ok: boolean; readonly message: string; readonly token: string | null; readonly view: AgentAccessView };
  };
  readonly revokeAgentToken: { readonly payload: { readonly id: string }; readonly result: { readonly ok: boolean; readonly message: string; readonly view: AgentAccessView } };
}

/** An agent's petition for exactly the commit the card shows. Everything but `agent` is untrusted text. */
export interface PetitionView {
  readonly id: string;
  readonly agent: string;
  readonly onBehalfOf: string;
  readonly justification: string;
  readonly migrationStrategy: string | null;
  readonly evidenceUrl: string | null;
  readonly petitionedAt: string;
}

export type ConsentView =
  /** This issue is not a Ripple consent task. */
  | { readonly status: 'NOT_A_TASK' }
  | { readonly status: 'UNAVAILABLE'; readonly message: string }
  | {
      readonly status: 'READY';
      readonly headSha: string;
      readonly spaceKey: string;
      readonly service: string;
      readonly pullRequest: { readonly title: string; readonly url: string; readonly author: string };
      readonly repository: string;
      readonly affectedServices: readonly { readonly spaceKey: string; readonly name: string }[];
      readonly findings: readonly { readonly severity: string; readonly statement: string; readonly filePath: string }[];
      readonly signoffs: readonly { readonly spaceKey: string; readonly needed: number; readonly signers: readonly string[]; readonly verifiable: boolean }[];
      /** Null when no agent petitioned for this commit, including when it did for an earlier one. */
      readonly petition: PetitionView | null;
      readonly gateState: string;
      /** A newer commit replaced this one; nothing here can be signed. */
      readonly stale: boolean;
      /** Why the viewer cannot sign, or null when they can. Re-checked on approve. */
      readonly blockedReason: string | null;
    };

export interface ConsentResolverApi {
  readonly getConsent: { readonly payload: Record<string, never>; readonly result: ConsentView };
  readonly approve: { readonly payload: { readonly headSha: string }; readonly result: { readonly ok: boolean; readonly message: string; readonly view: ConsentView } };
}
