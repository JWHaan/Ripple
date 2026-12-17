/**
 * Reprobase on a Jira issue: link the issue to a customer, press Reproduce, get a capsule.
 *
 *   link -> reproduce (queued) -> consumer runs the pipeline -> capsule stored -> reruns
 *
 * No Forge imports: `forge/capsule-store.ts` and `forge/capsule-resolver.ts` supply the adapters,
 * the tests supply fakes. Raw customer state comes from the case source, goes straight into
 * `reproduce` and is never stored or logged; only the redacted capsule is kept.
 */
import {
  capsuleIntact,
  reproduce,
  rerun,
  type Capsule,
  type ConditionChange,
  type ConditionKind,
  type CustomerState,
  type Exposure,
  type Phase,
  type PhaseEvent,
  type RedactionPolicy,
  type Scenario,
  type StateAdapter,
} from '@ripple/capsule';
import { err, errorMessage, ok, type AccountId, type JiraIssueKey, type Result } from '@ripple/contracts';
import { SourceUnavailable } from './live-source.ts';
import type {
  CapsuleLinkView,
  CapsulePanelView,
  CapsuleResult,
  CapsuleRunFailure,
  CapsuleConditionSource,
  CapsuleSummary,
  CapsuleTenantOption,
} from './ui-contract.ts';

/** Forge consumers stop at 300 s. A job not updated for longer than this is dead. */
export const CAPSULE_JOB_STALE_MS = 330_000;
export const CAPSULE_QUEUE = 'reprobase-capsules';

export const CAPSULE_STORAGE = {
  link: (issueKey: string) => `capsule:link:${issueKey}`,
  job: (issueKey: string) => `capsule:job:${issueKey}`,
  capsule: (issueKey: string) => `capsule:issue:${issueKey}`,
  /** capsule id -> issue key, for the CLI. */
  byId: (capsuleId: string) => `capsule:id:${capsuleId}`,
  /** A Forge secret: the HMAC key every redaction on this site uses. Generated once. */
  redactionKey: 'reprobase:redaction-key',
} as const;

export interface CapsuleLink {
  readonly issueKey: JiraIssueKey;
  readonly tenantId: string;
  readonly linkedBy: AccountId;
  readonly linkedAt: string;
}

export interface CapsuleJob {
  readonly issueKey: JiraIssueKey;
  readonly jobId: string;
  readonly tenantId: string;
  readonly state: 'QUEUED' | 'RUNNING' | 'FAILED' | 'DONE';
  readonly phase: Phase;
  readonly probes: number;
  /** Set once the shrink starts: how many conditions differ from the healthy baseline. */
  readonly differences?: number;
  /** The shrink's progress: each smaller set of differences seen to fail the same way, largest first. */
  readonly trail?: readonly number[];
  readonly requestedBy: AccountId;
  readonly startedAt: string;
  readonly updatedAt: string;
  readonly failure: CapsuleRunFailure | null;
}

export interface CapsuleStore {
  getLink(issueKey: JiraIssueKey): Promise<CapsuleLink | null>;
  putLink(link: CapsuleLink): Promise<void>;
  deleteLink(issueKey: JiraIssueKey): Promise<void>;
  getJob(issueKey: JiraIssueKey): Promise<CapsuleJob | null>;
  putJob(job: CapsuleJob): Promise<void>;
  getCapsule(issueKey: JiraIssueKey): Promise<Capsule | null>;
  /** Also indexes the capsule by id. */
  putCapsule(issueKey: JiraIssueKey, capsule: Capsule): Promise<void>;
  findCapsule(capsuleId: string): Promise<Capsule | null>;
  /** Capsules still held by their issue, in no particular order. Reads at most `MAX_SCANNED_CAPSULES` ids. */
  listCapsules(): Promise<readonly StoredCapsule[]>;
  /** Demo Lab reset: the issue goes back to ready. The link stays. */
  clearRun(issueKey: JiraIssueKey): Promise<void>;
}

export interface StoredCapsule {
  readonly issueKey: JiraIssueKey;
  readonly capsule: Capsule;
}

/** A bound on what listing reads; agents see the newest few of these. */
export const MAX_SCANNED_CAPSULES = 100;

export interface CapsuleQueue {
  enqueue(job: { readonly issueKey: JiraIssueKey; readonly jobId: string }): Promise<Result<void, string>>;
}

/** Everything needed to reproduce one customer's report. Raw: handle only inside `runCapsuleJob`. */
export interface CapsuleCase {
  readonly failing: CustomerState;
  readonly baseline: CustomerState;
  /** Every customer's raw state, for exposure. */
  readonly population?: () => Iterable<CustomerState>;
  /** Or the source counts exposure itself (a StoreRunner does). */
  readonly exposure?: (setup: readonly ConditionChange[]) => Promise<Exposure>;
  readonly scenario: Scenario;
  readonly build: string;
}

/** Where customers come from. Demo Lab mode reads Ledgerly; live mode will call the customer's adapter. */
export interface CapsuleSource {
  readonly adapter: StateAdapter;
  readonly recordFields: RedactionPolicy['recordFields'];
  tenants(): Promise<readonly CapsuleTenantOption[]>;
  load(tenantId: string): Promise<CapsuleCase | null>;
}

export interface CapsuleDeps {
  readonly store: CapsuleStore;
  readonly queue: CapsuleQueue;
  readonly source: CapsuleSource;
  redactionKey(): Promise<string>;
  newId(): string;
  now(): Date;
}

const NO_ISSUE = 'Open this panel from a Jira issue.';

/** The customer list only names the linked customer: a source that is down must not hide the issue's capsule or job. */
async function linkView(deps: CapsuleDeps, link: CapsuleLink): Promise<CapsuleLinkView> {
  let tenants: readonly CapsuleTenantOption[] = [];
  try {
    tenants = await deps.source.tenants();
  } catch (cause) {
    if (!(cause instanceof SourceUnavailable)) throw cause;
  }
  const option = tenants.find((tenant) => tenant.id === link.tenantId);
  return { tenantId: link.tenantId, tenantLabel: option?.label ?? link.tenantId, summary: option?.summary ?? '' };
}

function isLive(job: CapsuleJob | null, now: Date): job is CapsuleJob {
  return job !== null && (job.state === 'QUEUED' || job.state === 'RUNNING') && now.getTime() - Date.parse(job.updatedAt) <= CAPSULE_JOB_STALE_MS;
}

function lastFailure(job: CapsuleJob | null, now: Date): CapsuleRunFailure | null {
  if (job === null) return null;
  if (job.state === 'FAILED') return job.failure ?? 'internal_error';
  if ((job.state === 'QUEUED' || job.state === 'RUNNING') && !isLive(job, now)) return 'timed_out';
  return null;
}

export const CLI_PACKAGE = 'reprobase';

/** Paste-ready text for a coding agent. Built from the capsule alone, never from a model. */
export function fixPrompt(capsule: Capsule): string {
  const lines = [
    `Fix the failure captured in Reprobase capsule ${capsule.id} (${capsule.issueKey}).`,
    '',
    `Scenario: ${capsule.scenario.title}`,
    ...capsule.scenario.steps.map((step, index) => `  ${index + 1}. ${step.op} ${JSON.stringify(step.args)}`),
    '',
    `Fails on build ${capsule.build} with ${capsule.signature.errorClass}: ${capsule.signature.message}`,
    `First in-app frame: ${capsule.signature.frame}`,
    '',
    `It fails this way only when all ${capsule.conditions.length} of these hold. Without any one of them this failure does not happen, though the build may fail another way:`,
    ...capsule.conditions.map((condition) => `  - ${condition.label}${condition.baseline === null ? '' : ` (healthy customers: ${condition.baseline.label})`}`),
    '',
    `${capsule.stats.ruledOut} other differences from a healthy customer were ruled out.`,
    `Done when \`npx ${CLI_PACKAGE} run ${capsule.id} --build local\` passes.`,
  ];
  return lines.join('\n');
}

/** A trigger is an event the judge picked (simulated); everything else is the customer's hidden setup. */
const sourceOf = (kind: ConditionKind): CapsuleConditionSource => (kind === 'trigger' ? 'trigger' : 'setup');

export function capsuleSummary(capsule: Capsule, builds: readonly string[]): CapsuleSummary {
  const labels = new Map<string, string>(capsule.conditions.map((condition) => [condition.id, condition.label]));
  const kinds = new Map<string, ConditionKind>(capsule.conditions.map((condition) => [condition.id, condition.kind]));
  const label = (id: string): string => labels.get(id) ?? id;
  return {
    id: capsule.id,
    hash: capsule.hash,
    intact: capsuleIntact(capsule),
    status: capsule.status,
    minimality: capsule.minimality,
    tenant: capsule.tenant,
    scenario: capsule.scenario.title,
    build: capsule.build,
    signature: { errorClass: capsule.signature.errorClass, message: capsule.signature.message, frame: capsule.signature.frame },
    conditions: capsule.conditions.map((condition) => ({
      id: condition.id,
      kind: condition.kind,
      source: sourceOf(condition.kind),
      label: condition.label,
      baselineLabel: condition.baseline?.label ?? null,
      requires: condition.requires.map(label),
    })),
    differences: capsule.stats.differences,
    ruledOut: capsule.stats.ruledOut,
    probes: capsule.stats.probes,
    proof: {
      holds: capsule.proof.holds,
      rows: capsule.proof.matrix.map((row) => ({ label: label(row.id), source: sourceOf(kinds.get(row.id) ?? 'setting'), removed: row.removed.map(label), outcome: row.outcome })),
      flakeRuns: capsule.proof.flake.runs,
      flakeFailures: capsule.proof.flake.failures,
    },
    exposure: capsule.exposure,
    redaction: { secretsRemoved: capsule.redaction.secretsRemoved, piiReplaced: capsule.redaction.piiReplaced, fields: Object.keys(capsule.redaction.fields).length },
    secondFailures: capsule.secondFailures.length,
    reruns: capsule.reruns.map((entry) => ({ build: entry.build, commit: entry.commit, outcome: entry.outcome, at: entry.at })),
    builds,
    createdAt: capsule.createdAt,
    durationMs: capsule.durationMs,
    fixPrompt: fixPrompt(capsule),
    cliCommand: `npx ${CLI_PACKAGE} run ${capsule.id} --build local`,
  };
}

export async function panelView(deps: CapsuleDeps, issueKey: JiraIssueKey | null): Promise<CapsulePanelView> {
  if (issueKey === null) return { status: 'UNAVAILABLE', message: NO_ISSUE };
  const [link, job, capsule] = await Promise.all([deps.store.getLink(issueKey), deps.store.getJob(issueKey), deps.store.getCapsule(issueKey)]);
  if (link === null) return { status: 'UNLINKED', tenants: await deps.source.tenants() };
  const now = deps.now();
  const view = await linkView(deps, link);
  if (isLive(job, now)) return { status: 'RUNNING', link: view, phase: job.phase, probes: job.probes, startedAt: job.startedAt, differences: job.differences ?? null, trail: job.trail ?? [] };
  if (capsule !== null) return { status: 'CAPSULE', link: view, capsule: capsuleSummary(capsule, deps.source.adapter.builds) };
  return { status: 'READY', link: view, lastFailure: lastFailure(job, now) };
}

async function answer(deps: CapsuleDeps, issueKey: JiraIssueKey, ok: boolean, message: string): Promise<CapsuleResult> {
  return { ok, message, view: await panelView(deps, issueKey) };
}

const noIssue = (): CapsuleResult => ({ ok: false, message: NO_ISSUE, view: { status: 'UNAVAILABLE', message: NO_ISSUE } });

/** A capsule is evidence: once an issue has one, its customer stays fixed. */
export async function linkTenant(deps: CapsuleDeps, issueKey: JiraIssueKey | null, tenantId: string, viewer: AccountId): Promise<CapsuleResult> {
  if (issueKey === null) return noIssue();
  if (!(await deps.source.tenants()).some((tenant) => tenant.id === tenantId)) return answer(deps, issueKey, false, 'That customer is not available.');
  if ((await deps.store.getCapsule(issueKey)) !== null) return answer(deps, issueKey, false, 'This issue already has a capsule; its customer cannot change.');
  if (isLive(await deps.store.getJob(issueKey), deps.now())) return answer(deps, issueKey, false, 'A reproduction is running.');
  await deps.store.putLink({ issueKey, tenantId, linkedBy: viewer, linkedAt: deps.now().toISOString() });
  return answer(deps, issueKey, true, 'Customer linked.');
}

export async function unlinkTenant(deps: CapsuleDeps, issueKey: JiraIssueKey | null): Promise<CapsuleResult> {
  if (issueKey === null) return noIssue();
  if ((await deps.store.getCapsule(issueKey)) !== null) return answer(deps, issueKey, false, 'This issue already has a capsule; its customer cannot change.');
  if (isLive(await deps.store.getJob(issueKey), deps.now())) return answer(deps, issueKey, false, 'A reproduction is running.');
  await deps.store.deleteLink(issueKey);
  return answer(deps, issueKey, true, 'Customer unlinked.');
}

/** Queues a run. A second press while one is live joins it instead of starting another. */
export async function startReproduce(deps: CapsuleDeps, issueKey: JiraIssueKey | null, viewer: AccountId): Promise<CapsuleResult> {
  if (issueKey === null) return noIssue();
  const link = await deps.store.getLink(issueKey);
  if (link === null) return answer(deps, issueKey, false, 'Link this issue to a customer first.');
  const now = deps.now();
  if (isLive(await deps.store.getJob(issueKey), now)) return answer(deps, issueKey, true, 'Already reproducing.');
  const job: CapsuleJob = {
    issueKey,
    jobId: deps.newId(),
    tenantId: link.tenantId,
    state: 'QUEUED',
    phase: 'capture',
    probes: 0,
    requestedBy: viewer,
    startedAt: now.toISOString(),
    updatedAt: now.toISOString(),
    failure: null,
  };
  await deps.store.putJob(job);
  const queued = await deps.queue.enqueue({ issueKey, jobId: job.jobId });
  if (!queued.ok) {
    await deps.store.putJob({ ...job, state: 'FAILED', failure: 'internal_error', updatedAt: deps.now().toISOString() });
    return answer(deps, issueKey, false, 'Reprobase could not queue the reproduction.');
  }
  return answer(deps, issueKey, true, 'Reproducing.');
}

export type CapsuleJobOutcome =
  | { readonly kind: 'SKIPPED'; readonly reason: string }
  | { readonly kind: 'CAPSULE'; readonly capsuleId: string; readonly conditions: number; readonly probes: number }
  | { readonly kind: 'FAILED'; readonly failure: CapsuleRunFailure; readonly probes: number };

/** The queue consumer's work. Only the job named by the latest press runs; older ones are dropped. */
export async function runCapsuleJob(deps: CapsuleDeps, issueKey: JiraIssueKey, jobId: string): Promise<CapsuleJobOutcome> {
  const queued = await deps.store.getJob(issueKey);
  if (queued === null || queued.jobId !== jobId) return { kind: 'SKIPPED', reason: 'superseded' };
  if (queued.state !== 'QUEUED') return { kind: 'SKIPPED', reason: `already ${queued.state.toLowerCase()}` };

  let job: CapsuleJob = { ...queued, state: 'RUNNING', updatedAt: deps.now().toISOString() };
  await deps.store.putJob(job);
  const finish = async (failure: CapsuleRunFailure, probes: number): Promise<CapsuleJobOutcome> => {
    job = { ...job, state: 'FAILED', failure, probes, updatedAt: deps.now().toISOString() };
    await deps.store.putJob(job);
    return { kind: 'FAILED', failure, probes };
  };

  let source: CapsuleCase | null;
  try {
    source = await deps.source.load(job.tenantId);
  } catch (cause) {
    console.error(`capsule source failed for ${issueKey}: ${errorMessage(cause)}`);
    return finish(cause instanceof SourceUnavailable ? 'source_unavailable' : 'internal_error', 0);
  }
  if (source === null) return finish('internal_error', 0);

  // Writes are awaited in order and only when the phase changes or the shrink finds a smaller failing
  // set (a handful of times), so they cannot race the final write.
  let writes: Promise<void> = Promise.resolve();
  const onPhase = (event: PhaseEvent): void => {
    const trail = job.trail ?? [];
    const smaller = event.remaining !== undefined && (trail.length === 0 || event.remaining < (trail.at(-1) ?? Infinity));
    if (event.phase === job.phase && event.phase !== 'capture' && !smaller) return;
    job = {
      ...job,
      phase: event.phase,
      probes: event.probes,
      ...(event.differences === undefined ? {} : { differences: event.differences }),
      ...(smaller && event.remaining !== undefined ? { trail: [...trail, event.remaining] } : {}),
      updatedAt: deps.now().toISOString(),
    };
    const snapshot = job;
    writes = writes.then(() => deps.store.putJob(snapshot));
  };

  let result: Awaited<ReturnType<typeof reproduce>>;
  try {
    result = await reproduce({
      issueKey,
      failing: source.failing,
      baseline: source.baseline,
      ...(source.exposure !== undefined ? { exposure: source.exposure } : source.population !== undefined ? { population: source.population() } : {}),
      scenario: source.scenario,
      build: source.build,
      adapter: deps.source.adapter,
      redaction: { key: await deps.redactionKey(), recordFields: deps.source.recordFields },
      now: () => deps.now(),
      onPhase,
    });
  } catch (cause) {
    // The message only: it may come from the source, but never holds state.
    console.error(`capsule run failed for ${issueKey}: ${errorMessage(cause)}`);
    await writes.catch(() => undefined);
    return finish(cause instanceof SourceUnavailable ? 'source_unavailable' : 'internal_error', job.probes);
  }
  await writes;

  if (result.status !== 'capsule') return finish(result.status, result.probes);
  await deps.store.putCapsule(issueKey, result.capsule);
  job = { ...job, state: 'DONE', phase: 'done', probes: result.capsule.stats.probes, updatedAt: deps.now().toISOString() };
  await deps.store.putJob(job);
  return { kind: 'CAPSULE', capsuleId: result.capsule.id, conditions: result.capsule.conditions.length, probes: result.capsule.stats.probes };
}

/** Reruns the stored capsule on a build. Fast enough to run inside the resolver call. */
export async function rerunCapsule(deps: CapsuleDeps, issueKey: JiraIssueKey | null, build: string): Promise<CapsuleResult> {
  if (issueKey === null) return noIssue();
  const capsule = await deps.store.getCapsule(issueKey);
  if (capsule === null) return answer(deps, issueKey, false, 'This issue has no capsule yet.');
  if (!deps.source.adapter.builds.includes(build)) return answer(deps, issueKey, false, `Unknown build ${build}.`);
  if (!capsuleIntact(capsule)) return answer(deps, issueKey, false, 'This capsule no longer matches its hash, so Reprobase will not rerun it.');
  const updated = await rerun(capsule, deps.source.adapter, build, { now: () => deps.now() });
  await deps.store.putCapsule(issueKey, updated);
  const last = updated.reruns.at(-1);
  const message = last?.outcome === 'passes' ? `Passes on ${build}.` : last?.outcome === 'fails_other' ? `Fails differently on ${build}.` : `Still fails on ${build}.`;
  return answer(deps, issueKey, true, message);
}

/** Decodes a stored redaction key; anything shorter than the minimum is refused, never padded. */
export function redactionKeyFrom(stored: unknown, minLength: number): Result<string, string> {
  return typeof stored === 'string' && stored.length >= minLength ? ok(stored) : err('redaction key missing or too short');
}
