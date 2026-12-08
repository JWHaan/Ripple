/**
 * Capsules: the result of pressing Reproduce, stored on the Jira issue.
 *
 *   capture -> strip -> confirm -> shrink -> prove -> exposure
 *
 * Raw state goes in; only redacted state comes out. The raw failing state is run once, and only
 * when the redacted one no longer fails, to tell `redaction_sensitive` from `not_reproducible`; its
 * failure is discarded.
 *
 * A capsule's body (everything that is evidence) is canonical JSON and hashed, so it can be checked
 * with the same machinery Gate uses for verdicts. Reruns and status are history, outside the hash.
 */
import { createHash } from 'node:crypto';
import { stableJson } from '@ripple/contracts';
import { applyChanges, conditionDelta, isTrigger, requiresClosure, type ConditionChange } from './diff.ts';
import { exposure as countExposure, type Exposure } from './exposure.ts';
import { outcomeOf, prove, type ProbeOutcome, type Proof } from './prove.ts';
import { redactState, type RedactionPolicy, type RedactionReport } from './redact.ts';
import { shrink } from './shrink.ts';
import type { FailureSignature } from './signature.ts';
import type { ConditionId, ConditionKind, CustomerState, JsonValue, Scenario, StateAdapter } from './state.ts';

export const CAPSULE_VERSION = 1;

export type Phase = 'capture' | 'strip' | 'confirm' | 'shrink' | 'prove' | 'exposure' | 'done';
export const PHASES: readonly Phase[] = ['capture', 'strip', 'confirm', 'shrink', 'prove', 'exposure', 'done'];

export interface PhaseEvent {
  readonly phase: Phase;
  /** Scenario runs so far. */
  readonly probes: number;
  /** From the shrink on: how many conditions differ from the healthy baseline. */
  readonly differences?: number;
  /** From the shrink on: the smallest set of differences seen to fail the same way so far. */
  readonly remaining?: number;
}

export interface CapsuleCondition {
  readonly id: ConditionId;
  readonly kind: ConditionKind;
  /** The failing customer's chip text, e.g. "SSO enforced". */
  readonly label: string;
  readonly value: JsonValue;
  /** What the healthy baseline has instead; null when the baseline lacks the condition. */
  readonly baseline: { readonly value: JsonValue; readonly label: string } | null;
  /** Other minimal conditions this one needs. */
  readonly requires: readonly ConditionId[];
}

export type CapsuleStatus = 'failing' | 'fixed' | 'regressed';

export interface Rerun {
  readonly build: string;
  /** The commit the rerun ran on, when it ran in a pipeline. */
  readonly commit: string | null;
  readonly outcome: ProbeOutcome;
  readonly at: string;
}

/** The evidence. Hashed. */
export interface CapsuleBody {
  readonly v: typeof CAPSULE_VERSION;
  readonly issueKey: string;
  readonly tenant: string;
  readonly scenario: Scenario;
  readonly build: string;
  readonly signature: FailureSignature;
  readonly minimality: 'minimal' | 'exhausted';
  readonly conditions: readonly CapsuleCondition[];
  readonly proof: Proof;
  /** The minimal failing state: baseline conditions plus the minimal ones, over fake records. */
  readonly state: CustomerState;
  readonly stats: { readonly differences: number; readonly ruledOut: number; readonly probes: number };
  readonly redaction: RedactionReport;
  readonly exposure: Exposure | null;
  readonly secondFailures: readonly FailureSignature[];
}

export interface Capsule extends CapsuleBody {
  readonly id: string;
  readonly hash: string;
  readonly createdAt: string;
  readonly durationMs: number;
  readonly reruns: readonly Rerun[];
  readonly status: CapsuleStatus;
}

export function bodyOf(capsule: CapsuleBody): CapsuleBody {
  const { v, issueKey, tenant, scenario, build, signature, minimality, conditions, proof, state, stats, redaction, exposure, secondFailures } = capsule;
  return { v, issueKey, tenant, scenario, build, signature, minimality, conditions, proof, state, stats, redaction, exposure, secondFailures };
}

export function capsuleHash(body: CapsuleBody): string {
  return createHash('sha256').update(`reprobase/capsule/v1\n${stableJson(bodyOf(body))}`, 'utf8').digest('hex');
}

/** True when the capsule's evidence is exactly what its hash and id were computed from. */
export function capsuleIntact(capsule: Capsule): boolean {
  const hash = capsuleHash(capsule);
  return capsule.hash === hash && capsule.id === `cap_${hash.slice(0, 16)}`;
}

export function statusOf(reruns: readonly Rerun[]): CapsuleStatus {
  let status: CapsuleStatus = 'failing';
  for (const rerun of reruns) {
    if (rerun.outcome === 'passes') status = 'fixed';
    else status = status === 'failing' ? 'failing' : 'regressed';
  }
  return status;
}

export interface ReproduceInput {
  readonly issueKey: string;
  /** Raw states. They never leave this call. */
  readonly failing: CustomerState;
  readonly baseline: CustomerState;
  /** Raw states of every tenant, for exposure. */
  readonly population?: Iterable<CustomerState>;
  /** Counts exposure itself instead (a StoreRunner does). Given the minimal setup, triggers left out. */
  readonly exposure?: (setup: readonly ConditionChange[]) => Exposure | Promise<Exposure>;
  readonly scenario: Scenario;
  readonly build: string;
  readonly adapter: StateAdapter;
  readonly redaction: RedactionPolicy;
  readonly maxProbes?: number;
  readonly now?: () => Date;
  readonly onPhase?: (event: PhaseEvent) => void;
}

export type ReproduceResult =
  | { readonly status: 'capsule'; readonly capsule: Capsule }
  | { readonly status: 'plan_mismatch' | 'not_reproducible' | 'redaction_sensitive'; readonly probes: number }
  | { readonly status: 'baseline_fails'; readonly signature: FailureSignature; readonly probes: number };

function capsuleConditions(minimal: readonly ConditionChange[], delta: readonly ConditionChange[]): CapsuleCondition[] {
  return minimal.map((change) => {
    const shown = change.to ?? change.from;
    const requires = requiresClosure([change], delta).filter((other) => other.id !== change.id).map((other) => other.id);
    return {
      id: change.id,
      kind: shown?.kind ?? 'setting',
      label: change.to?.label ?? `${change.from?.label ?? change.id} (absent)`,
      value: change.to?.value ?? null,
      baseline: change.from === null ? null : { value: change.from.value, label: change.from.label },
      requires,
    };
  });
}

export async function reproduce(input: ReproduceInput): Promise<ReproduceResult> {
  const now = input.now ?? (() => new Date());
  const started = now().getTime();
  const { adapter, scenario, build } = input;
  let probes = 0;
  let progress: { differences: number; remaining: number } | null = null;
  const phase = (name: Phase): void => input.onPhase?.({ phase: name, probes, ...(progress === null ? {} : progress) });

  phase('capture');
  if (input.failing.plan !== input.baseline.plan) return { status: 'plan_mismatch', probes };

  phase('strip');
  const failing = redactState(input.failing, input.redaction);
  const baseline = redactState(input.baseline, input.redaction);

  phase('confirm');
  probes += 1;
  const confirmed = await adapter.run(failing.state, scenario, build);
  if (confirmed.ok) {
    probes += 1;
    const raw = await adapter.run(input.failing, scenario, build);
    return { status: raw.ok ? 'not_reproducible' : 'redaction_sensitive', probes };
  }

  const differences = conditionDelta(failing.state, baseline.state).length;
  progress = { differences, remaining: differences };
  phase('shrink');
  const shrinkProbesBefore = probes;
  const report = await shrink({
    failing: failing.state,
    baseline: baseline.state,
    scenario,
    build,
    adapter,
    ...(input.maxProbes === undefined ? {} : { maxProbes: input.maxProbes }),
    onProbe: (event) => {
      probes = shrinkProbesBefore + event.probes;
      if (progress !== null && event.phase === 'shrink' && event.fails) progress = { differences, remaining: Math.min(progress.remaining, event.size) };
      phase('shrink');
    },
  });
  probes = shrinkProbesBefore + report.probes;
  if (report.status === 'plan_mismatch' || report.status === 'not_reproducible') return { status: report.status, probes };
  if (report.status === 'baseline_fails') return { status: 'baseline_fails', signature: report.signature, probes };

  progress = { differences, remaining: report.minimal.length };
  phase('prove');
  const proof = await prove({ failing: failing.state, baseline: baseline.state, delta: report.delta, minimal: report.minimal, scenario, build, adapter, signature: report.signature });
  probes += proof.matrix.length + proof.flake.runs;

  phase('exposure');
  let exposure: Exposure | null = null;
  // Exposure is about stored setup: other customers cannot share a trigger, they can only do it.
  const setup = report.minimal.filter((change) => !isTrigger(change));
  if (input.exposure !== undefined) {
    exposure = await input.exposure(setup);
  } else if (input.population !== undefined) {
    const redacted = function* (population: Iterable<CustomerState>): Generator<CustomerState> {
      for (const state of population) yield redactState(state, input.redaction).state;
    };
    exposure = countExposure(setup, redacted(input.population), failing.state.tenant);
  }

  const body: CapsuleBody = {
    v: CAPSULE_VERSION,
    issueKey: input.issueKey,
    tenant: failing.state.tenant,
    scenario,
    build,
    signature: report.signature,
    minimality: report.status,
    conditions: capsuleConditions(report.minimal, report.delta),
    proof,
    state: applyChanges(failing.state, baseline.state, report.minimal),
    stats: { differences: report.delta.length, ruledOut: report.delta.length - report.minimal.length, probes },
    redaction: failing.report,
    exposure,
    secondFailures: report.secondFailures,
  };
  const hash = capsuleHash(body);
  phase('done');
  const finished = now();
  return {
    status: 'capsule',
    capsule: { ...body, id: `cap_${hash.slice(0, 16)}`, hash, createdAt: finished.toISOString(), durationMs: finished.getTime() - started, reruns: [], status: 'failing' },
  };
}

/** Reruns the capsule's minimal state on a build (or a commit's build) and records the outcome. */
export async function rerun(capsule: Capsule, adapter: StateAdapter, build: string, options: { readonly commit?: string; readonly now?: () => Date } = {}): Promise<Capsule> {
  const outcome = await outcomeOf(adapter, capsule.state, capsule.scenario, build, capsule.signature);
  const reruns = [...capsule.reruns, { build, commit: options.commit ?? null, outcome, at: (options.now ?? (() => new Date()))().toISOString() }];
  return { ...capsule, reruns, status: statusOf(reruns) };
}
