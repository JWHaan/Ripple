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

// --- Reprobase capsule panel (src/ui/capsule) ------------------------------------------------

export type CapsulePhase = 'capture' | 'strip' | 'confirm' | 'shrink' | 'prove' | 'exposure' | 'done';

/** A customer an issue can be linked to. In Demo Lab mode, one of Ledgerly's escalations. */
export interface CapsuleTenantOption {
  readonly id: string;
  readonly label: string;
  readonly summary: string;
}

/** Why a Reproduce run ended without a capsule. Each is an honest answer, not an error. */
export type CapsuleRunFailure = 'not_reproducible' | 'baseline_fails' | 'redaction_sensitive' | 'plan_mismatch' | 'source_unavailable' | 'timed_out' | 'internal_error';

export interface CapsuleConditionView {
  readonly id: string;
  readonly kind: string;
  readonly source: CapsuleConditionSource;
  readonly label: string;
  /** What a healthy customer on the same plan has instead. */
  readonly baselineLabel: string | null;
  /** Labels of other minimal conditions this one needs. */
  readonly requires: readonly string[];
}

/** Where a condition came from: the customer's hidden setup, or a (simulated) trigger picked for the run. */
export type CapsuleConditionSource = 'setup' | 'trigger';

export interface CapsuleProofRow {
  readonly label: string;
  readonly source: CapsuleConditionSource;
  /** Labels removed for this probe: the condition, and anything that needs it. */
  readonly removed: readonly string[];
  readonly outcome: 'passes' | 'fails_same' | 'fails_other';
}

export interface CapsuleRerunView {
  readonly build: string;
  readonly commit: string | null;
  readonly outcome: 'passes' | 'fails_same' | 'fails_other';
  readonly at: string;
}

export interface CapsuleSummary {
  readonly id: string;
  readonly hash: string;
  readonly intact: boolean;
  readonly status: 'failing' | 'fixed' | 'regressed';
  readonly minimality: 'minimal' | 'exhausted';
  readonly tenant: string;
  readonly scenario: string;
  readonly build: string;
  readonly signature: { readonly errorClass: string; readonly message: string; readonly frame: string };
  readonly conditions: readonly CapsuleConditionView[];
  readonly differences: number;
  readonly ruledOut: number;
  readonly probes: number;
  readonly proof: { readonly holds: boolean; readonly rows: readonly CapsuleProofRow[]; readonly flakeRuns: number; readonly flakeFailures: number };
  readonly exposure: { readonly matched: number; readonly scanned: number } | null;
  readonly redaction: { readonly secretsRemoved: number; readonly piiReplaced: number; readonly fields: number };
  readonly secondFailures: number;
  readonly reruns: readonly CapsuleRerunView[];
  readonly builds: readonly string[];
  readonly createdAt: string;
  readonly durationMs: number;
  /** Ready to paste into a coding agent. Built from the capsule only. */
  readonly fixPrompt: string;
  readonly cliCommand: string;
}

export interface CapsuleLinkView {
  readonly tenantId: string;
  readonly tenantLabel: string;
  readonly summary: string;
}

export type CapsulePanelView =
  | { readonly status: 'UNAVAILABLE'; readonly message: string }
  | { readonly status: 'UNLINKED'; readonly tenants: readonly CapsuleTenantOption[] }
  | { readonly status: 'READY'; readonly link: CapsuleLinkView; readonly lastFailure: CapsuleRunFailure | null }
  | {
      readonly status: 'RUNNING';
      readonly link: CapsuleLinkView;
      readonly phase: CapsulePhase;
      readonly probes: number;
      readonly startedAt: string;
      /** Null until the shrink starts. */
      readonly differences: number | null;
      /** Each smaller set of differences seen to fail the same way, e.g. [38, 19, 7, 3]. */
      readonly trail: readonly number[];
    }
  | { readonly status: 'CAPSULE'; readonly link: CapsuleLinkView; readonly capsule: CapsuleSummary };

export type CapsuleResult = { readonly ok: boolean; readonly message: string; readonly view: CapsulePanelView };

export interface CapsuleResolverApi {
  readonly getCapsule: { readonly payload: Record<string, never>; readonly result: CapsulePanelView };
  readonly linkTenant: { readonly payload: { readonly tenantId: string }; readonly result: CapsuleResult };
  readonly unlinkTenant: { readonly payload: Record<string, never>; readonly result: CapsuleResult };
  readonly reproduce: { readonly payload: Record<string, never>; readonly result: CapsuleResult };
  readonly rerun: { readonly payload: { readonly build: string }; readonly result: CapsuleResult };
}

// --- Reprobase Demo Lab (src/ui/demo-lab) -----------------------------------------------------

export type DemoBug = 'bug1' | 'bug2' | 'bug3';

/** The Tenant Builder's state. The page holds it; the resolver checks it on every call. */
export interface BuilderState {
  readonly bug: DemoBug;
  readonly seed: number;
  /** Condition id -> index into that condition's options. */
  readonly overrides: Readonly<Record<string, number>>;
}

export interface BuilderConditionView {
  readonly id: string;
  readonly area: string;
  readonly name: string;
  readonly label: string;
  readonly options: readonly string[];
  readonly value: number;
  readonly baseline: number;
  readonly derived: boolean;
  /** A simulated event during the run (a double click), not stored setup. */
  readonly trigger: boolean;
}

export interface BuilderView {
  readonly state: BuilderState;
  readonly customer: string;
  readonly bugTitle: string;
  readonly scenario: string;
  readonly conditions: readonly BuilderConditionView[];
  readonly changed: number;
}

export interface BuilderRun {
  readonly build: string;
  readonly ok: boolean;
  readonly failure: { readonly errorClass: string; readonly message: string } | null;
}

export interface DemoProject {
  readonly key: string;
  readonly name: string;
}

export interface DemoIssueView {
  readonly issueKey: string;
  readonly url: string;
  readonly summary: string;
  readonly customer: string;
  readonly source: 'seed' | 'builder' | 'store';
}

export type DemoLabView =
  | { readonly status: 'UNAVAILABLE'; readonly message: string }
  | {
      readonly status: 'READY';
      readonly mode: ReprobaseMode;
      /** Projects the viewer can create issues in. Empty with a reason when Jira would not say. */
      readonly projects: readonly DemoProject[];
      readonly projectsError: string | null;
      readonly issues: readonly DemoIssueView[];
      readonly bugs: readonly { readonly id: DemoBug; readonly title: string }[];
      readonly builds: readonly string[];
    };

export type DemoLabResult = { readonly ok: boolean; readonly message: string; readonly view: DemoLabView };

/** A builder run, and the escalation it caused when it failed on the customers' build. */
export interface BuilderRunResult {
  readonly run: BuilderRun;
  readonly escalation: DemoLabResult | null;
}

/** What a "Break the store" screen shows: the customers, the trigger menu (all simulated), the builds. */
/** A store customer's checkout, as the Break the store page draws it and runs it locally. */
export interface StoreCheckout {
  readonly currency: string;
  readonly seats: number;
  readonly flags: { readonly offline_queue: boolean; readonly multi_currency: boolean };
  readonly invoice: { readonly number: string; readonly lines: readonly { readonly label: string; readonly usdCents: number }[] };
}

/** A demo engineer the Demo Lab can be signed in as. Only one who canShip may ship a fix. */
export interface EngineerView {
  readonly id: string;
  readonly name: string;
  readonly role: string;
  readonly canShip: boolean;
}

export interface StoreView {
  readonly engineers: readonly EngineerView[];
  /** The id of the engineer signed in now. */
  readonly signedInAs: string;
  readonly scenario: string;
  readonly customers: readonly { readonly id: string; readonly label: string; readonly plan: string; readonly checkout?: StoreCheckout }[];
  readonly triggers: readonly { readonly id: string; readonly label: string }[];
  readonly builds: readonly string[];
  /** What the store runs now: 1.4 plus every fix shipped since the last reset. */
  readonly live: StoreLiveView;
  /** Tickets filed from the store, newest first, and whether their fix can ship. */
  readonly tickets: readonly StoreTicketView[];
}

export interface StoreLiveView {
  readonly build: string;
  readonly fixes: readonly ShippedFixView[];
}

export interface ShippedFixView {
  readonly bug: string;
  readonly title: string;
  readonly issueKey: string;
  /** terminal: `npm run demo:fix` passed on the checkout; page: the Ship button. */
  readonly via: 'terminal' | 'page';
  readonly at: string;
}

export interface StoreTicketView {
  readonly issueKey: string;
  readonly url: string;
  readonly bug: string | null;
  readonly title: string;
  readonly capsuleId: string | null;
  readonly shipped: boolean;
  /** Local preview only: the terminal command that tests the fix and ships it when it passes. */
  readonly fixCommand: string | null;
}

export type StoreResult = { readonly ok: boolean; readonly message: string; readonly store: StoreView | null };

/** An order placed as a store customer; a failure is escalated and names the issue. */
export type OrderResult = DemoLabResult & { readonly run: BuilderRun | null; readonly issueKey: string | null };

export interface DemoLabResolverApi {
  readonly getLab: { readonly payload: Record<string, never>; readonly result: DemoLabView };
  readonly seed: { readonly payload: { readonly projectKey: string }; readonly result: DemoLabResult };
  readonly reset: { readonly payload: Record<string, never>; readonly result: DemoLabResult };
  readonly builder: { readonly payload: { readonly state: BuilderState }; readonly result: BuilderView | null };
  readonly surprise: { readonly payload: { readonly bug: DemoBug }; readonly result: BuilderView | null };
  /** A failing run on 1.4 escalates by itself when `projectKey` names a project (empty: just run). */
  readonly runScenario: { readonly payload: { readonly state: BuilderState; readonly build: string; readonly projectKey: string }; readonly result: BuilderRunResult | null };
  readonly fileBug: { readonly payload: { readonly state: BuilderState; readonly projectKey: string }; readonly result: DemoLabResult };
  readonly getStore: { readonly payload: Record<string, never>; readonly result: StoreView | null };
  readonly placeOrder: { readonly payload: { readonly customer: string; readonly triggers: readonly string[]; readonly projectKey: string }; readonly result: OrderResult };
  /** Ships the fix for a store ticket once its capsule passes on 1.5. */
  readonly shipFix: { readonly payload: { readonly issueKey: string }; readonly result: StoreResult };
  /** Signs the Demo Lab in as another demo engineer; only the code owner can ship. */
  readonly signInAs: { readonly payload: { readonly engineer: string }; readonly result: StoreResult };
  /** Takes every shipped fix back out: the store is on 1.4 again. */
  readonly resetStore: { readonly payload: Record<string, never>; readonly result: StoreResult };
}

// --- Reprobase admin (src/ui/admin, Reprobase section) ----------------------------------------

/** A Reprobase CLI token as the admin page lists it. Never the secret. */
export interface CapsuleTokenView {
  readonly id: string;
  readonly label: string;
  readonly issuedBy: string;
  readonly scopes: readonly ('read' | 'rerun')[];
  readonly issuedAt: string;
  readonly expiresAt: string;
  readonly status: 'ACTIVE' | 'EXPIRED' | 'REVOKED';
}

export type ReprobaseMode = 'DEMO_LAB' | 'LIVE';

export type ReprobaseAdminView =
  | { readonly status: 'FORBIDDEN' | 'UNAVAILABLE'; readonly message: string }
  | {
      readonly status: 'READY';
      readonly mode: ReprobaseMode;
      /** Live mode's state export base URL; empty when not set. */
      readonly exportUrl: string;
      /** Whether a Live mode secret is stored. The secret itself never leaves Forge secret storage. */
      readonly secretSet: boolean;
      /** Where the CLI fetches capsules. */
      readonly endpoint: string;
      readonly tokens: readonly CapsuleTokenView[];
    };

export type ReprobaseAdminResult = { readonly ok: boolean; readonly message: string; readonly view: ReprobaseAdminView };

export interface ReprobaseAdminResolverApi {
  readonly getReprobase: { readonly payload: Record<string, never>; readonly result: ReprobaseAdminView };
  /** `secret` null keeps the stored one. */
  readonly saveMode: { readonly payload: { readonly mode: ReprobaseMode; readonly exportUrl: string; readonly secret: string | null }; readonly result: ReprobaseAdminResult };
  /** `token` is returned exactly once; only its hash is stored. */
  readonly issueCliToken: {
    readonly payload: { readonly label: string; readonly days: number; readonly rerun: boolean };
    readonly result: ReprobaseAdminResult & { readonly token: string | null };
  };
  readonly revokeCliToken: { readonly payload: { readonly id: string }; readonly result: ReprobaseAdminResult };
}
