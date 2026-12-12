/**
 * Demo Lab mode: customers come from Ledgerly, the seeded demo SaaS, and from the Tenant Builder.
 *
 * - Seed demo opens one Jira issue per seeded escalation in a project the judge picks, each already
 *   linked to its customer, so the capsule panel is one press away.
 * - The Tenant Builder starts from a healthy customer; the judge changes settings and picks
 *   triggers, and runs a bug's scenario. A failing run on 1.4 escalates by itself: a Jira issue,
 *   linked to the customer, listing the differences from a healthy customer with personal data
 *   removed. Reproduce then has to find which of them matter.
 * - A store order (Track A's screen calls `placeOrder`) escalates the same way, through the
 *   StoreRunner. Until the store lands, Ledgerly is the store.
 * - Escalations store ids only (the builder's setup, or a customer id and trigger ids). The state is
 *   rebuilt when someone presses Reproduce, and redacted before anything about it is written.
 * - Reset clears every Demo Lab issue's run and capsule, so the demo can be replayed. It deletes no
 *   Jira issue and no customer.
 *
 * No Forge imports: `forge/demo-lab-store.ts`, `forge/demo-jira.ts` and the resolver are the adapters.
 */
import { createHash } from 'node:crypto';
import { adapterOf, conditionDelta, isTrigger, normaliseMessage, redactState, storeExposure, type ConditionChange, type CustomerState, type StateAdapter, type StoreRunner } from '@ripple/capsule';
import { stableJson, type AccountId, type JiraIssueKey, type Result } from '@ripple/contracts';
import {
  BUG_IDS,
  BUGS,
  buildCase,
  BUILDER_MAX_SEED,
  builderConditions,
  escalation,
  escalationProfiles,
  exportState,
  generatePopulation,
  ledgerlyAdapter,
  normaliseOverrides,
  RECORD_FIELDS,
  runBuilder,
  surpriseOverrides,
  type BugId,
  type Escalation,
  type RawTenant,
} from '@ripple/demo-saas';
import { BUILD_VERSIONS, bugInfo as storeBugInfo, bugOfFailure, ledgerlyPayStore, patchedBuild, storeCustomer, type BugId as BugIdOfStore } from '@ripple/store';
import { adfBullets, adfDocument, adfParagraph, adfText } from './adf.ts';
import { CAPSULE_JOB_STALE_MS, type CapsuleCase, type CapsuleDeps, type CapsuleSource } from './capsules.ts';
import type { AdfBlock, AdfDocument } from './types.ts';
import type { BuilderRun, BuilderRunResult, BuilderState, BuilderView, CapsuleTenantOption, DemoIssueView, DemoLabResult, DemoLabView, DemoProject, OrderResult, ReprobaseMode, StoreCheckout, StoreResult, StoreTicketView, StoreView } from './ui-contract.ts';

interface DemoCase {
  readonly id: string;
  readonly bug: BugId;
  readonly seed: number;
}

export const DEMO_CASES: readonly DemoCase[] = [
  { id: 'ledgerly-bug1-1', bug: 'bug1', seed: 1 },
  { id: 'ledgerly-bug1-2', bug: 'bug1', seed: 2 },
  { id: 'ledgerly-bug2-1', bug: 'bug2', seed: 1 },
  { id: 'ledgerly-bug2-2', bug: 'bug2', seed: 2 },
  { id: 'ledgerly-bug3-1', bug: 'bug3', seed: 1 },
  { id: 'ledgerly-bug3-2', bug: 'bug3', seed: 2 },
];

export const DEMO_LABEL = 'reprobase-demo';
export const DEMO_LAB_STORAGE = {
  tenant: (id: string) => `demolab:tenant:${id}`,
  tenantPrefix: 'demolab:tenant:',
  issue: (issueKey: string) => `demolab:issue:${issueKey}`,
  issuePrefix: 'demolab:issue:',
  seed: (projectKey: string) => `demolab:seed:${projectKey}`,
  shipped: 'demolab:shipped',
  engineer: 'demolab:engineer',
} as const;

/**
 * Who is signed in to the Demo Lab, for the demo only: a junior engineer can break the store,
 * reproduce tickets and see which runs pass and fail, but only the lead, the code owner, can ship a
 * fix to production. Checked on the server by shipFix for the page and the terminal alike.
 */
export interface DemoEngineer {
  readonly id: string;
  readonly name: string;
  readonly role: string;
  readonly canShip: boolean;
}

export const DEMO_ENGINEERS: readonly DemoEngineer[] = [
  { id: 'junior', name: 'Jamie', role: 'Junior engineer', canShip: false },
  { id: 'lead', name: 'Alex', role: 'Lead engineer, code owner', canShip: true },
];
const LEAD = DEMO_ENGINEERS.find((engineer) => engineer.canShip) as DemoEngineer;
/** Before anyone picks, the lead is signed in, so a fix can ship exactly as before. */
const DEFAULT_ENGINEER = LEAD;

export async function signedInEngineer(lab: DemoLabStore): Promise<DemoEngineer> {
  const id = await lab.getEngineer();
  return DEMO_ENGINEERS.find((engineer) => engineer.id === id) ?? DEFAULT_ENGINEER;
}

/** A store fix shipped on top of 1.4: the same trouble stops breaking until the store is reset. */
export interface ShippedFix {
  readonly bug: BugIdOfStore;
  readonly issueKey: string;
  readonly via: 'terminal' | 'page';
  readonly at: string;
}

/** A customer made in the Tenant Builder: a healthy Ledgerly customer plus the judge's changes. */
export interface BuiltTenant {
  readonly id: string;
  readonly kind?: 'builder';
  readonly bug: BugId;
  readonly seed: number;
  readonly overrides: Readonly<Record<string, number>>;
  readonly customer: string;
  readonly createdBy: AccountId;
  readonly createdAt: string;
}

/** A store customer and the triggers picked for the failing order. Ids only: the state is rebuilt from the store. */
export interface StoreTenant {
  readonly id: string;
  readonly kind: 'store';
  readonly customer: string;
  readonly triggers: readonly string[];
  readonly build: string;
  /** What the customer picker showed, e.g. "Northwind Freight (enterprise)". */
  readonly label: string;
  readonly createdBy: AccountId;
  readonly createdAt: string;
}

export type DemoTenant = BuiltTenant | StoreTenant;
const isStoreTenant = (tenant: DemoTenant): tenant is StoreTenant => tenant.kind === 'store';

export interface DemoIssue {
  readonly issueKey: JiraIssueKey;
  readonly url: string;
  readonly summary: string;
  readonly customer: string;
  readonly tenantId: string;
  readonly source: 'seed' | 'builder' | 'store';
  readonly createdAt: string;
}

export interface DemoLabStore {
  listTenants(): Promise<readonly DemoTenant[]>;
  getTenant(id: string): Promise<DemoTenant | null>;
  putTenant(tenant: DemoTenant): Promise<void>;
  listIssues(): Promise<readonly DemoIssue[]>;
  putIssue(issue: DemoIssue): Promise<void>;
  /** True for the first caller only. */
  claimSeed(projectKey: string, by: AccountId): Promise<boolean>;
  releaseSeed(projectKey: string): Promise<void>;
  /** Fixes shipped to the store since the last reset, oldest first. */
  getShipped(): Promise<readonly ShippedFix[]>;
  putShipped(fixes: readonly ShippedFix[]): Promise<void>;
  /** Which demo engineer is signed in (an id from DEMO_ENGINEERS), or null before anyone picked. */
  getEngineer(): Promise<string | null>;
  putEngineer(id: string): Promise<void>;
}

export interface NewIssue {
  readonly projectKey: string;
  readonly summary: string;
  readonly description: AdfDocument;
  readonly labels: readonly string[];
}

/** Jira, as the viewer: they only see and create what Jira lets them. */
export interface DemoJira {
  projects(): Promise<Result<readonly DemoProject[], string>>;
  createIssue(issue: NewIssue): Promise<Result<{ readonly issueKey: JiraIssueKey; readonly url: string }, string>>;
}

export interface DemoLabDeps {
  readonly capsules: CapsuleDeps;
  readonly lab: DemoLabStore;
  readonly jira: DemoJira;
  /** Where store orders run: Ledgerly Pay. */
  readonly store: StoreRunner;
  /** The checkout details the Break the store page shows for a customer. */
  readonly checkout?: (customer: string) => StoreCheckout | null;
  /** Local preview only: the terminal command that reruns a ticket's capsule and ships the fix. */
  readonly fixCommand?: (issueKey: string) => string;
  /** In Live mode the capsule panel reads the site's export, so new demo issues would not reproduce. */
  readonly mode: ReprobaseMode;
  /** In [0, 1). Only picks Surprise me seeds. */
  random(): number;
}

// --- customers -----------------------------------------------------------------------------------

function bugTitle(bug: BugId): string {
  return BUGS.get(bug)?.title ?? bug;
}

function seededOption(demo: DemoCase, esc: Escalation): CapsuleTenantOption {
  return { id: demo.id, label: `${esc.failing.name} (${esc.failing.plan})`, summary: esc.title };
}

let seededOptions: readonly CapsuleTenantOption[] | null = null;
function seededCustomers(): readonly CapsuleTenantOption[] {
  seededOptions ??= DEMO_CASES.map((demo) => seededOption(demo, escalation(demo.bug, demo.seed)));
  return seededOptions;
}

let rawPopulation: readonly RawTenant[] | null = null;
let population: readonly CustomerState[] | null = null;
function seededPopulation(): readonly CustomerState[] {
  rawPopulation ??= generatePopulation();
  population ??= rawPopulation.map(exportState);
  return population;
}

let store: StoreRunner | null = null;
/** Ledgerly Pay, Track A's checkout, as the store, over the same seeded population. */
export function demoStore(): StoreRunner {
  rawPopulation ??= generatePopulation();
  store ??= ledgerlyPayStore(rawPopulation);
  return store;
}

let checkouts: ReadonlyMap<string, StoreCheckout> | null = null;
/** What the Break the store page shows of a seeded customer: currency, seats, checkout settings and the invoice. */
export function demoCheckout(customer: string): StoreCheckout | null {
  rawPopulation ??= generatePopulation();
  checkouts ??= new Map(rawPopulation.map((tenant) => {
    const view = storeCustomer(tenant);
    return [tenant.id, { currency: view.currency, seats: view.seats, flags: view.flags, invoice: view.invoice }];
  }));
  return checkouts.get(customer) ?? null;
}

/** Ledgerly's own scenarios run on Ledgerly; the store's one scenario runs on the store. */
export function demoAdapter(runner: StoreRunner): StateAdapter {
  const onStore = adapterOf(runner);
  return {
    builds: [...new Set([...ledgerlyAdapter.builds, ...runner.builds])],
    run: (state, scenario, build) => (scenario.id === runner.scenario.id ? onStore.run(state, scenario, build) : ledgerlyAdapter.run(state, scenario, build)),
  };
}

const overridesOf = (record: Readonly<Record<string, number>>): Map<string, number> => new Map(Object.entries(record));

const plural = (count: number, word: string): string => `${count} ${word}${count === 1 ? '' : 's'}`;

function builtOption(tenant: DemoTenant, runner: StoreRunner): CapsuleTenantOption {
  if (isStoreTenant(tenant)) return { id: tenant.id, label: `${tenant.label} · Ledgerly Pay`, summary: `${runner.scenario.title} · ${plural(tenant.triggers.length, 'trigger')}` };
  return { id: tenant.id, label: `${tenant.customer} (built)`, summary: `${bugTitle(tenant.bug)} · ${plural(Object.keys(tenant.overrides).length, 'setting')} changed` };
}

/** Seeded escalations first, then the Tenant Builder's customers and store orders. */
export function demoLabSource(lab: DemoLabStore, runner: StoreRunner = demoStore()): CapsuleSource {
  return {
    adapter: demoAdapter(runner),
    recordFields: RECORD_FIELDS,
    async tenants() {
      return [...seededCustomers(), ...(await lab.listTenants()).map((tenant) => builtOption(tenant, runner))];
    },
    async load(tenantId: string): Promise<CapsuleCase | null> {
      const demo = DEMO_CASES.find((entry) => entry.id === tenantId);
      if (demo !== undefined) {
        const esc = escalation(demo.bug, demo.seed);
        return { failing: exportState(esc.failing), baseline: exportState(esc.baseline), population: seededPopulation, scenario: esc.scenario, build: esc.build };
      }
      const built = await lab.getTenant(tenantId);
      if (built === null) return null;
      if (isStoreTenant(built)) {
        const failing = await runner.snapshot(built.customer, built.triggers);
        const baseline = failing === null ? null : await runner.baseline(failing.plan);
        if (failing === null || baseline === null) return null;
        return { failing, baseline, exposure: storeExposure(runner, built.customer), scenario: runner.scenario, build: built.build };
      }
      const made = buildCase({ bug: built.bug, seed: built.seed, overrides: overridesOf(built.overrides) }, built.id);
      return { failing: exportState(made.failing), baseline: exportState(made.baseline), population: seededPopulation, scenario: made.scenario, build: made.build };
    },
  };
}

// --- the page ------------------------------------------------------------------------------------

const PROJECT_KEY = /^[A-Z][A-Z0-9_]{1,9}$/;

function issueView(issue: DemoIssue): DemoIssueView {
  return { issueKey: issue.issueKey, url: issue.url, summary: issue.summary, customer: issue.customer, source: issue.source };
}

export async function labView(deps: DemoLabDeps): Promise<DemoLabView> {
  const [projects, issues] = await Promise.all([deps.jira.projects(), deps.lab.listIssues()]);
  return {
    status: 'READY',
    mode: deps.mode,
    projects: projects.ok ? projects.value : [],
    projectsError: projects.ok ? null : 'Jira did not list the projects you can create issues in.',
    issues: [...issues].sort((a, b) => a.createdAt.localeCompare(b.createdAt)).map(issueView),
    bugs: BUG_IDS.map((id) => ({ id, title: bugTitle(id) })),
    builds: ledgerlyAdapter.builds,
  };
}

async function answer(deps: DemoLabDeps, ok: boolean, message: string): Promise<DemoLabResult> {
  return { ok, message, view: await labView(deps) };
}

/** What the customer wrote in. Plain words, no customer data. */
export const REPORTS: Readonly<Record<BugId, string>> = {
  bug1: 'Our first approver cannot approve invoice INV-1042 (12,500.00): they get an error page every time. Smaller invoices go through, and nothing changed on our side that we know of.',
  bug2: 'Our external auditor exported the invoices of one legal entity, and the file includes invoices from our other entity. This is a compliance problem for us.',
  bug3: 'Invoice INV-1042 (12,500.00) was approved by one person, but our policy needs two approvers. The approver says they only clicked Approve.',
};

/** The differences between a failing customer and a healthy one, as the capsule panel will label them. */
export interface StrippedDifferences {
  readonly setup: readonly string[];
  readonly triggers: readonly string[];
}

/**
 * Raw states go in and only redacted labels come out: both sides are redacted with the capsule's
 * own policy before they are compared, so secrets are gone and personal values are fake.
 */
export async function strippedDifferences(deps: DemoLabDeps, failing: CustomerState, baseline: CustomerState): Promise<StrippedDifferences> {
  const policy = { key: await deps.capsules.redactionKey(), recordFields: deps.capsules.source.recordFields };
  const delta = conditionDelta(redactState(failing, policy).state, redactState(baseline, policy).state);
  const line = (change: ConditionChange): string => {
    if (change.to === null) return `${change.from?.label ?? change.id} (absent)`;
    if (change.from === null) return change.to.label;
    // Personal values are masked on both sides, so their labels can match while the values differ.
    if (change.to.label === change.from.label) return `${change.to.label} (differs from a healthy customer; personal data removed)`;
    return `${change.to.label} (healthy: ${change.from.label})`;
  };
  return { setup: delta.filter((change) => !isTrigger(change)).map(line), triggers: delta.filter(isTrigger).map(line) };
}

interface IssueText {
  readonly customer: string;
  readonly report: string;
  /** e.g. "ExpectationFailed: Invoice <id> is approved, expected pending", ids and numbers replaced. */
  readonly failure: string | null;
  readonly build: string;
  readonly differences: StrippedDifferences;
}

function description(text: IssueText): AdfDocument {
  const { setup, triggers } = text.differences;
  const total = setup.length + triggers.length;
  const list = (title: string, lines: readonly string[]): AdfBlock[] => (lines.length === 0 ? [] : [adfParagraph(adfText(`${title} (${lines.length})`, true)), adfBullets(lines.map((line) => [adfText(line)]))]);
  return adfDocument([
    adfParagraph(adfText('Customer: ', true), adfText(text.customer)),
    adfParagraph(adfText(text.report)),
    ...(text.failure === null ? [] : [adfParagraph(adfText(`Fails on build ${text.build}: `, true), adfText(text.failure))]),
    adfParagraph(adfText(`${plural(total, 'difference')} from a healthy customer, personal data removed. Reprobase finds which of them matter.`)),
    ...list('Hidden setup', setup),
    ...list('Triggers, simulated', triggers),
    adfParagraph(adfText('Reprobase Demo Lab: ', true), adfText('open the Reprobase capsule panel on this issue and press Reproduce.')),
  ]);
}

const failureLine = (failure: { readonly errorClass: string; readonly message: string }): string => `${failure.errorClass}: ${normaliseMessage(failure.message)}`;

async function openIssue(deps: DemoLabDeps, projectKey: string, input: { readonly tenantId: string; readonly customer: string; readonly summary: string; readonly source: DemoIssue['source']; readonly text: IssueText }, viewer: AccountId): Promise<Result<DemoIssue, string>> {
  const created = await deps.jira.createIssue({ projectKey, summary: input.summary, description: description(input.text), labels: [DEMO_LABEL] });
  if (!created.ok) return created;
  const at = deps.capsules.now().toISOString();
  await deps.capsules.store.putLink({ issueKey: created.value.issueKey, tenantId: input.tenantId, linkedBy: viewer, linkedAt: at });
  const issue: DemoIssue = { issueKey: created.value.issueKey, url: created.value.url, summary: input.summary, customer: input.customer, tenantId: input.tenantId, source: input.source, createdAt: at };
  await deps.lab.putIssue(issue);
  return { ok: true, value: issue };
}

/** One issue per seeded escalation, each linked to its customer. Once per project. */
const LIVE_REFUSAL = 'Reprobase is in Live mode, so demo issues would not reproduce. Switch to Demo Lab mode on the admin page first.';

export async function seedDemo(deps: DemoLabDeps, projectKey: string, viewer: AccountId): Promise<DemoLabResult> {
  if (deps.mode === 'LIVE') return answer(deps, false, LIVE_REFUSAL);
  if (!PROJECT_KEY.test(projectKey)) return answer(deps, false, 'Pick a project.');
  if (!(await deps.lab.claimSeed(projectKey, viewer))) return answer(deps, false, `${projectKey} already has the demo issues.`);
  const customers = seededCustomers();
  let opened = 0;
  for (const demo of DEMO_CASES) {
    const customer = customers.find((option) => option.id === demo.id)?.label ?? demo.id;
    const summary = `${customer}: ${bugTitle(demo.bug)}`;
    const esc = escalation(demo.bug, demo.seed);
    const failing = exportState(esc.failing);
    const outcome = ledgerlyAdapter.run(failing, esc.scenario, esc.build);
    const failure = outcome instanceof Promise || outcome.ok ? null : failureLine(outcome.failure);
    const differences = await strippedDifferences(deps, failing, exportState(esc.baseline));
    const text: IssueText = { customer, report: REPORTS[demo.bug], failure, build: esc.build, differences };
    const issue = await openIssue(deps, projectKey, { tenantId: demo.id, customer, summary, source: 'seed', text }, viewer);
    if (!issue.ok) {
      // Nothing opened yet: let the next try start clean. Otherwise keep the claim, so no issue is doubled.
      if (opened === 0) await deps.lab.releaseSeed(projectKey);
      return answer(deps, false, opened === 0 ? `Jira refused the demo issue: ${issue.error}` : `Opened ${opened} of ${DEMO_CASES.length} demo issues; Jira refused the next: ${issue.error}`);
    }
    opened += 1;
  }
  return answer(deps, true, `Opened ${opened} demo issues in ${projectKey}.`);
}

/** Every Demo Lab issue goes back to ready to Reproduce. Runs still in progress are left alone. */
export async function resetDemo(deps: DemoLabDeps): Promise<DemoLabResult> {
  const issues = await deps.lab.listIssues();
  const now = deps.capsules.now().getTime();
  let cleared = 0;
  let running = 0;
  for (const issue of issues) {
    const job = await deps.capsules.store.getJob(issue.issueKey);
    const live = job !== null && (job.state === 'QUEUED' || job.state === 'RUNNING') && now - Date.parse(job.updatedAt) <= CAPSULE_JOB_STALE_MS;
    if (live) {
      running += 1;
      continue;
    }
    await deps.capsules.store.clearRun(issue.issueKey);
    cleared += 1;
  }
  const shipped = (await deps.lab.getShipped()).length;
  await deps.lab.putShipped([]);
  const tail = running === 0 ? '' : ` ${running} still running ${running === 1 ? 'was' : 'were'} left alone.`;
  const fixes = shipped === 0 ? '' : ` The store is back on ${BUILD_VERSIONS.buggy}: ${shipped} shipped fix${shipped === 1 ? ' was' : 'es were'} taken out.`;
  return answer(deps, true, `Reset ${cleared} demo issue${cleared === 1 ? '' : 's'} to ready.${fixes}${tail}`);
}

// --- the Tenant Builder --------------------------------------------------------------------------

function setupOf(state: BuilderState): { readonly bug: BugId; readonly seed: number; readonly overrides: Map<string, number> } {
  return { bug: state.bug, seed: state.seed, overrides: normaliseOverrides(state.bug, state.seed, overridesOf(state.overrides)) };
}

export function builderView(state: BuilderState): BuilderView {
  const setup = setupOf(state);
  const profiles = escalationProfiles(setup.bug, setup.seed);
  const def = BUGS.get(setup.bug);
  return {
    state: { bug: setup.bug, seed: setup.seed, overrides: Object.fromEntries(setup.overrides) },
    customer: `${profiles.company} (${profiles.plan})`,
    bugTitle: bugTitle(setup.bug),
    scenario: def?.scenario.title ?? '',
    conditions: builderConditions(setup),
    changed: setup.overrides.size,
  };
}

export function surprise(deps: DemoLabDeps, bug: BugId): BuilderView {
  const seed = 1 + Math.floor(deps.random() * BUILDER_MAX_SEED);
  return builderView({ bug, seed, overrides: Object.fromEntries(surpriseOverrides(bug, seed)) });
}

export function runScenario(state: BuilderState, build: string): BuilderRun | null {
  if (!ledgerlyAdapter.builds.includes(build)) return null;
  const outcome = runBuilder(setupOf(state), build);
  return outcome.ok ? { build, ok: true, failure: null } : { build, ok: false, failure: outcome.failure };
}

// --- escalation ----------------------------------------------------------------------------------

/** The build customers are on. A failing run on it escalates; the other build is the fix. */
export const ESCALATION_BUILD = '1.4';

/** The same setup always gets the same id, so escalating it again finds the issue already open. */
function escalationId(prefix: 'built' | 'store', identity: unknown): string {
  return `${prefix}-${createHash('sha256').update(`reprobase/escalation/v1\n${stableJson(identity)}`, 'utf8').digest('hex').slice(0, 12)}`;
}

interface EscalationInput {
  readonly tenant: DemoTenant;
  readonly summary: string;
  readonly source: DemoIssue['source'];
  readonly text: Omit<IssueText, 'differences'>;
  /** Raw. Only redacted labels of their differences are written anywhere. */
  readonly failing: CustomerState;
  readonly baseline: CustomerState;
}

type Escalated = { readonly issue: DemoIssue; readonly created: boolean };

async function escalate(deps: DemoLabDeps, projectKey: string, input: EscalationInput, viewer: AccountId): Promise<Result<Escalated, string>> {
  const open = (await deps.lab.listIssues()).find((issue) => issue.tenantId === input.tenant.id);
  if (open !== undefined) return { ok: true, value: { issue: open, created: false } };
  const differences = await strippedDifferences(deps, input.failing, input.baseline);
  // Stored before the issue, so the panel can resolve the link the moment the issue exists.
  await deps.lab.putTenant(input.tenant);
  const issue = await openIssue(deps, projectKey, { tenantId: input.tenant.id, customer: input.text.customer, summary: input.summary, source: input.source, text: { ...input.text, differences } }, viewer);
  return issue.ok ? { ok: true, value: { issue: issue.value, created: true } } : issue;
}

function escalatedMessage(escalated: Escalated): string {
  return escalated.created ? `Escalated as ${escalated.issue.issueKey}. Open it and press Reproduce.` : `Already escalated as ${escalated.issue.issueKey}.`;
}

/** Escalates the built customer: a Jira issue, linked and ready to Reproduce. Only when it fails. */
export async function fileBug(deps: DemoLabDeps, state: BuilderState, projectKey: string, viewer: AccountId): Promise<DemoLabResult> {
  if (deps.mode === 'LIVE') return answer(deps, false, LIVE_REFUSAL);
  if (!PROJECT_KEY.test(projectKey)) return answer(deps, false, 'Pick a project.');
  const setup = setupOf(state);
  const build = ESCALATION_BUILD;
  const outcome = runBuilder(setup, build);
  if (outcome.ok) return answer(deps, false, `This customer passes on ${build}, so there is nothing to escalate.`);

  const overrides = Object.fromEntries([...setup.overrides].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
  const id = escalationId('built', { bug: setup.bug, seed: setup.seed, overrides });
  const made = buildCase(setup, id);
  const customer = `${made.company} (${made.plan})`;
  const tenant: BuiltTenant = { id, bug: setup.bug, seed: setup.seed, overrides, customer, createdBy: viewer, createdAt: deps.capsules.now().toISOString() };
  const escalated = await escalate(deps, projectKey, {
    tenant,
    summary: `${customer}: ${bugTitle(setup.bug)}`,
    source: 'builder',
    text: { customer: `${customer}, built`, report: REPORTS[setup.bug], failure: failureLine(outcome.failure), build },
    failing: exportState(made.failing),
    baseline: exportState(made.baseline),
  }, viewer);
  if (!escalated.ok) return answer(deps, false, `Jira refused the issue: ${escalated.error}`);
  return answer(deps, true, escalatedMessage(escalated.value));
}

/** Runs the built customer; a failure on the customers' build escalates by itself when a project is picked. */
export async function runAndEscalate(deps: DemoLabDeps, state: BuilderState, build: string, projectKey: string, viewer: AccountId): Promise<BuilderRunResult | null> {
  const run = runScenario(state, build);
  if (run === null) return null;
  if (run.ok || build !== ESCALATION_BUILD || deps.mode === 'LIVE' || !PROJECT_KEY.test(projectKey)) return { run, escalation: null };
  return { run, escalation: await fileBug(deps, state, projectKey, viewer) };
}

// --- the store -----------------------------------------------------------------------------------

/** The build the store runs now: 1.4 plus every fix shipped since the last reset. */
export async function liveBuild(deps: DemoLabDeps): Promise<string> {
  return patchedBuild((await deps.lab.getShipped()).map((fix) => fix.bug));
}

/** The planted bug a store order hits on plain 1.4, from its stored customer and triggers. */
async function storeBugOf(deps: DemoLabDeps, tenant: StoreTenant): Promise<BugIdOfStore | null> {
  const state = await deps.store.snapshot(tenant.customer, tenant.triggers);
  if (state === null) return null;
  const outcome = await deps.store.run(state, BUILD_VERSIONS.buggy);
  return outcome.ok ? null : bugOfFailure(outcome.failure.errorClass);
}

async function storeTickets(deps: DemoLabDeps, shipped: readonly ShippedFix[]): Promise<StoreTicketView[]> {
  const issues = (await deps.lab.listIssues()).filter((issue) => issue.source === 'store').sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  const tickets: StoreTicketView[] = [];
  for (const issue of issues) {
    const tenant = await deps.lab.getTenant(issue.tenantId);
    const bug = tenant !== null && isStoreTenant(tenant) ? await storeBugOf(deps, tenant) : null;
    const capsule = await deps.capsules.store.getCapsule(issue.issueKey);
    tickets.push({
      issueKey: issue.issueKey,
      url: issue.url,
      bug,
      title: bug === null ? issue.summary : storeBugInfo(bug).title,
      capsuleId: capsule?.id ?? null,
      shipped: bug !== null && shipped.some((fix) => fix.bug === bug),
      fixCommand: deps.fixCommand?.(issue.issueKey) ?? null,
    });
  }
  return tickets;
}

/** What Track A's "Break the store" screen needs: customers, the trigger menu, the builds, what is live. */
export async function storeView(deps: DemoLabDeps): Promise<StoreView> {
  const shipped = await deps.lab.getShipped();
  const engineer = await signedInEngineer(deps.lab);
  return {
    engineers: DEMO_ENGINEERS.map(({ id, name, role, canShip }) => ({ id, name, role, canShip })),
    signedInAs: engineer.id,
    scenario: deps.store.scenario.title,
    customers: (await deps.store.customers()).map((customer) => {
      const checkout = deps.checkout?.(customer.id) ?? null;
      return checkout === null ? { id: customer.id, label: customer.label, plan: customer.plan } : { id: customer.id, label: customer.label, plan: customer.plan, checkout };
    }),
    triggers: deps.store.triggers.map((option) => ({ id: option.id, label: option.label })),
    builds: deps.store.builds,
    live: { build: patchedBuild(shipped.map((fix) => fix.bug)), fixes: shipped.map((fix) => ({ bug: fix.bug, title: storeBugInfo(fix.bug).title, issueKey: fix.issueKey, via: fix.via, at: fix.at })) },
    tickets: await storeTickets(deps, shipped),
  };
}

async function storeAnswer(deps: DemoLabDeps, ok: boolean, message: string): Promise<StoreResult> {
  return { ok, message, store: await storeView(deps) };
}

/**
 * Ships the fix for a ticket filed from the store. Only once the ticket has a capsule and that
 * capsule passes on 1.5: the fix is proven by the customer's own minimal failure, never assumed.
 * From then on the store runs with it, so the same trouble stops breaking, until a reset.
 */
export async function shipFix(deps: DemoLabDeps, issueKey: string, via: ShippedFix['via']): Promise<StoreResult> {
  if (deps.mode === 'LIVE') return storeAnswer(deps, false, LIVE_REFUSAL);
  const engineer = await signedInEngineer(deps.lab);
  if (!engineer.canShip) {
    return storeAnswer(deps, false, `${engineer.name} (${engineer.role.toLowerCase()}) can reproduce ${issueKey} and see which runs pass and fail, but cannot ship to production. Only ${LEAD.name}, the code owner, can ship. Sign in as ${LEAD.name} to ship the fix.`);
  }
  const issue = (await deps.lab.listIssues()).find((entry) => entry.issueKey === issueKey && entry.source === 'store');
  const tenant = issue === undefined ? null : await deps.lab.getTenant(issue.tenantId);
  if (issue === undefined || tenant === null || !isStoreTenant(tenant)) return storeAnswer(deps, false, `${issueKey} is not a ticket filed from the store.`);
  const bug = await storeBugOf(deps, tenant);
  if (bug === null) return storeAnswer(deps, false, `${issueKey} no longer fails on ${BUILD_VERSIONS.buggy}, so there is nothing to ship.`);
  const shipped = await deps.lab.getShipped();
  const title = storeBugInfo(bug).title;
  if (shipped.some((fix) => fix.bug === bug)) return storeAnswer(deps, true, `The fix for “${title}” is already live.`);
  const capsule = await deps.capsules.store.getCapsule(issue.issueKey);
  if (capsule === null) return storeAnswer(deps, false, `Press Reproduce on ${issueKey} first: a fix ships once its capsule proves it.`);
  const proof = await deps.store.run(capsule.state, BUILD_VERSIONS.fixed);
  if (!proof.ok) return storeAnswer(deps, false, `${capsule.id} still fails on ${BUILD_VERSIONS.fixed}, so the fix does not ship.`);
  const next = [...shipped, { bug, issueKey: issue.issueKey, via, at: deps.capsules.now().toISOString() }];
  await deps.lab.putShipped(next);
  return storeAnswer(deps, true, `Shipped the fix for “${title}” (${issueKey}). Ledgerly Pay now runs ${patchedBuild(next.map((fix) => fix.bug))}: the same trouble no longer breaks it until you reset the store.`);
}

/** Switches who is signed in to the Demo Lab. Shipping follows on the server, not just the button. */
export async function signInAs(deps: DemoLabDeps, engineerId: string): Promise<StoreResult> {
  const engineer = DEMO_ENGINEERS.find((entry) => entry.id === engineerId);
  if (engineer === undefined) return storeAnswer(deps, false, 'There is no such engineer in this demo.');
  await deps.lab.putEngineer(engineer.id);
  return storeAnswer(deps, true, engineer.canShip
    ? `Signed in as ${engineer.name} (${engineer.role}). ${engineer.name} can ship a fix once its capsule passes on ${BUILD_VERSIONS.fixed}.`
    : `Signed in as ${engineer.name} (${engineer.role}). ${engineer.name} can reproduce tickets and see which runs pass and fail, but cannot ship.`);
}

/** Takes every shipped fix back out: the store is on 1.4 again and every bug is back. */
export async function resetStore(deps: DemoLabDeps): Promise<StoreResult> {
  const count = (await deps.lab.getShipped()).length;
  await deps.lab.putShipped([]);
  return storeAnswer(deps, true, count === 0 ? `The store is on ${BUILD_VERSIONS.buggy} already.` : `The store is back on ${BUILD_VERSIONS.buggy}. Every bug is live again.`);
}

/**
 * Places an order as a store customer with the picked triggers, on the store's live build. A failure
 * escalates: a Jira issue linked to that customer, with the stripped differences. The issue stores
 * the customer id and trigger ids only.
 */
export async function placeOrder(deps: DemoLabDeps, input: { readonly customer: string; readonly triggers: readonly string[]; readonly projectKey: string }, viewer: AccountId): Promise<OrderResult> {
  const reply = async (ok: boolean, message: string, run: BuilderRun | null, issueKey: string | null): Promise<OrderResult> => ({ ...(await answer(deps, ok, message)), run, issueKey });
  if (deps.mode === 'LIVE') return reply(false, LIVE_REFUSAL, null, null);
  if (!PROJECT_KEY.test(input.projectKey)) return reply(false, 'Pick a project.', null, null);
  const triggers = [...new Set(input.triggers)].sort();
  const build = await liveBuild(deps);
  const failing = await deps.store.snapshot(input.customer, triggers);
  if (failing === null) return reply(false, 'The store does not know that customer or trigger.', null, null);
  const outcome = await deps.store.run(failing, build);
  if (outcome.ok) return reply(true, `The order went through on ${build}.`, { build, ok: true, failure: null }, null);
  const run: BuilderRun = { build, ok: false, failure: { errorClass: outcome.failure.errorClass, message: outcome.failure.message } };
  const baseline = await deps.store.baseline(failing.plan);
  if (baseline === null) return reply(false, `The store has no healthy customer on the ${failing.plan} plan to compare with.`, run, null);

  const listed = (await deps.store.customers()).find((customer) => customer.id === input.customer);
  const label = listed === undefined ? input.customer : `${listed.label} (${listed.plan})`;
  const tenant: StoreTenant = { id: escalationId('store', { customer: input.customer, triggers, build }), kind: 'store', customer: input.customer, triggers, build, label, createdBy: viewer, createdAt: deps.capsules.now().toISOString() };
  const escalated = await escalate(deps, input.projectKey, {
    tenant,
    summary: `${label}: "${deps.store.scenario.title}" failed`,
    source: 'store',
    text: { customer: label, report: `"${deps.store.scenario.title}" failed for this customer.`, failure: failureLine(outcome.failure), build },
    failing,
    baseline,
  }, viewer);
  if (!escalated.ok) return reply(false, `The order failed, but Jira refused the issue: ${escalated.error}`, run, null);
  return reply(true, escalatedMessage(escalated.value), run, escalated.value.issue.issueKey);
}
