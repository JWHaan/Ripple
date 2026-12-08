/**
 * Demo Lab mode: customers come from Ledgerly, the seeded demo SaaS, and from the Tenant Builder.
 *
 * - Seed demo opens one Jira issue per seeded escalation in a project the judge picks, each already
 *   linked to its customer, so the capsule panel is one press away.
 * - The Tenant Builder starts from a healthy customer; the judge changes settings, runs a bug's
 *   scenario, and files the result as a Jira issue when it fails. Reproduce then has to find which
 *   of the judge's changes matter.
 * - Reset clears every Demo Lab issue's run and capsule, so the demo can be replayed. It deletes no
 *   Jira issue and no customer.
 *
 * No Forge imports: `forge/demo-lab-store.ts`, `forge/demo-jira.ts` and the resolver are the adapters.
 */
import type { CustomerState } from '@ripple/capsule';
import { type AccountId, type JiraIssueKey, type Result } from '@ripple/contracts';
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
} from '@ripple/demo-saas';
import { adfDocument, adfParagraph, adfText } from './adf.ts';
import { CAPSULE_JOB_STALE_MS, type CapsuleCase, type CapsuleDeps, type CapsuleSource } from './capsules.ts';
import type { AdfDocument } from './types.ts';
import type { BuilderRun, BuilderState, BuilderView, CapsuleTenantOption, DemoIssueView, DemoLabResult, DemoLabView, DemoProject, ReprobaseMode } from './ui-contract.ts';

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
} as const;

/** A customer made in the Tenant Builder: a healthy Ledgerly customer plus the judge's changes. */
export interface BuiltTenant {
  readonly id: string;
  readonly bug: BugId;
  readonly seed: number;
  readonly overrides: Readonly<Record<string, number>>;
  readonly customer: string;
  readonly createdBy: AccountId;
  readonly createdAt: string;
}

export interface DemoIssue {
  readonly issueKey: JiraIssueKey;
  readonly url: string;
  readonly summary: string;
  readonly customer: string;
  readonly tenantId: string;
  readonly source: 'seed' | 'builder';
  readonly createdAt: string;
}

export interface DemoLabStore {
  listTenants(): Promise<readonly BuiltTenant[]>;
  getTenant(id: string): Promise<BuiltTenant | null>;
  putTenant(tenant: BuiltTenant): Promise<void>;
  listIssues(): Promise<readonly DemoIssue[]>;
  putIssue(issue: DemoIssue): Promise<void>;
  /** True for the first caller only. */
  claimSeed(projectKey: string, by: AccountId): Promise<boolean>;
  releaseSeed(projectKey: string): Promise<void>;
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

let population: readonly CustomerState[] | null = null;
function seededPopulation(): readonly CustomerState[] {
  population ??= generatePopulation().map(exportState);
  return population;
}

const overridesOf = (record: Readonly<Record<string, number>>): Map<string, number> => new Map(Object.entries(record));

function builtOption(tenant: BuiltTenant): CapsuleTenantOption {
  const changed = Object.keys(tenant.overrides).length;
  return { id: tenant.id, label: `${tenant.customer} (built)`, summary: `${bugTitle(tenant.bug)} · ${changed} setting${changed === 1 ? '' : 's'} changed` };
}

/** Seeded escalations first, then the Tenant Builder's customers. */
export function demoLabSource(lab: DemoLabStore): CapsuleSource {
  return {
    adapter: ledgerlyAdapter,
    recordFields: RECORD_FIELDS,
    async tenants() {
      return [...seededCustomers(), ...(await lab.listTenants()).map(builtOption)];
    },
    async load(tenantId: string): Promise<CapsuleCase | null> {
      const demo = DEMO_CASES.find((entry) => entry.id === tenantId);
      if (demo !== undefined) {
        const esc = escalation(demo.bug, demo.seed);
        return { failing: exportState(esc.failing), baseline: exportState(esc.baseline), population: seededPopulation, scenario: esc.scenario, build: esc.build };
      }
      const built = await lab.getTenant(tenantId);
      if (built === null) return null;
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
const REPORTS: Readonly<Record<BugId, string>> = {
  bug1: 'Our first approver cannot sign off invoice INV-1042 (12,500.00): they get an error page every time. Smaller invoices go through, and nothing changed on our side that we know of.',
  bug2: 'Our external auditor exported the invoices of one legal entity, and the file includes invoices from our other entity. This is a compliance problem for us.',
  bug3: 'Invoice INV-1042 (12,500.00) was approved by one person, but our policy needs two approvers. The approver says they only clicked Approve.',
};

function description(customer: string, bug: BugId, extra: readonly string[]): AdfDocument {
  return adfDocument([
    adfParagraph(adfText('Customer: ', true), adfText(customer)),
    adfParagraph(adfText(REPORTS[bug])),
    ...extra.map((line) => adfParagraph(adfText(line))),
    adfParagraph(adfText('Reprobase Demo Lab: ', true), adfText('open the Reprobase capsule panel on this issue and press Reproduce.')),
  ]);
}

async function openIssue(deps: DemoLabDeps, projectKey: string, input: { readonly tenantId: string; readonly customer: string; readonly summary: string; readonly bug: BugId; readonly source: DemoIssue['source']; readonly extra: readonly string[] }, viewer: AccountId): Promise<Result<DemoIssue, string>> {
  const created = await deps.jira.createIssue({ projectKey, summary: input.summary, description: description(input.customer, input.bug, input.extra), labels: [DEMO_LABEL] });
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
    const issue = await openIssue(deps, projectKey, { tenantId: demo.id, customer, summary, bug: demo.bug, source: 'seed', extra: [] }, viewer);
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
  const tail = running === 0 ? '' : ` ${running} still running ${running === 1 ? 'was' : 'were'} left alone.`;
  return answer(deps, true, `Reset ${cleared} demo issue${cleared === 1 ? '' : 's'} to ready.${tail}`);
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

/** Files the built customer as a Jira issue, linked and ready to Reproduce. Only when it fails. */
export async function fileBug(deps: DemoLabDeps, state: BuilderState, projectKey: string, viewer: AccountId): Promise<DemoLabResult> {
  if (deps.mode === 'LIVE') return answer(deps, false, LIVE_REFUSAL);
  if (!PROJECT_KEY.test(projectKey)) return answer(deps, false, 'Pick a project.');
  const setup = setupOf(state);
  const build = '1.4';
  const outcome = runBuilder(setup, build);
  if (outcome.ok) return answer(deps, false, `This customer passes on ${build}, so there is no bug to file.`);

  const profiles = escalationProfiles(setup.bug, setup.seed);
  const id = `built-${deps.capsules.newId().replace(/[^a-z0-9]/gi, '').slice(0, 12).toLowerCase()}`;
  const customer = `${profiles.company} (${profiles.plan})`;
  const tenant: BuiltTenant = { id, bug: setup.bug, seed: setup.seed, overrides: Object.fromEntries(setup.overrides), customer, createdBy: viewer, createdAt: deps.capsules.now().toISOString() };
  const changed = setup.overrides.size;
  const extra = [`Fails on build ${build} with ${outcome.failure.errorClass}. Built in the Tenant Builder with ${changed} setting${changed === 1 ? '' : 's'} changed from a healthy customer.`];
  // Stored before the issue, so the panel can resolve the link the moment the issue exists.
  await deps.lab.putTenant(tenant);
  const issue = await openIssue(deps, projectKey, { tenantId: id, customer: `${customer}, built`, summary: `${customer}: ${bugTitle(setup.bug)}`, bug: setup.bug, source: 'builder', extra }, viewer);
  if (!issue.ok) return answer(deps, false, `Jira refused the issue: ${issue.error}`);
  return answer(deps, true, `Filed ${issue.value.issueKey}. Open it and press Reproduce.`);
}
