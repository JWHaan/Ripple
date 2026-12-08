/**
 * The Tenant Builder: a judge starts from a healthy Ledgerly customer, changes settings, picks
 * triggers (simulated events such as a double click), and runs a bug's scenario as that customer. Settings travel as indices into each condition's values, so no
 * value (secret, personal or otherwise) ever has to cross the wire.
 */
import type { Failure, JsonValue, Scenario } from '@ripple/capsule';
import { exportState, runScenario, type RawTenant } from './adapter.ts';
import { CATALOG, CATALOG_BY_ID, DERIVED, TRIGGER_BY_ID, TRIGGERS, type ConditionDef } from './catalog.ts';
import type { Build } from './ledgerly.ts';
import { BUGS, escalationProfiles, tenantFromProfile, type BugId } from './tenants.ts';

export interface BuilderSetup {
  readonly bug: BugId;
  /** Picks the healthy customer the builder starts from. */
  readonly seed: number;
  /** Condition id -> index into its values. Entries equal to the baseline mean nothing. */
  readonly overrides: ReadonlyMap<string, number>;
}

export interface BuiltCase {
  readonly company: string;
  readonly plan: RawTenant['plan'];
  readonly title: string;
  readonly failing: RawTenant;
  readonly baseline: RawTenant;
  readonly scenario: Scenario;
  readonly build: Build;
}

export interface BuilderCondition {
  readonly id: string;
  readonly area: ConditionDef['area'];
  /** Readable name, e.g. "Legacy approval chain". */
  readonly name: string;
  /** What it is set to now, e.g. "SSO enforced on". */
  readonly label: string;
  readonly options: readonly string[];
  readonly value: number;
  readonly baseline: number;
  /** Set by shaping the customer's records rather than by a switch. */
  readonly derived: boolean;
  /** A simulated event during the run, not stored setup. */
  readonly trigger: boolean;
}

export const BUILDER_MAX_SEED = 1_000_000;

/** "flag:legacy_approval_chain" -> "Legacy approval chain". */
export function conditionName(id: string): string {
  const words = id.slice(id.indexOf(':') + 1).replace(/[._]+/g, ' ').trim();
  return words.charAt(0).toUpperCase() + words.slice(1);
}

function indexOf(def: ConditionDef, value: JsonValue | undefined): number {
  const index = def.values.findIndex((candidate) => JSON.stringify(candidate) === JSON.stringify(value ?? def.values[0] ?? null));
  return Math.max(0, index);
}

const defOf = (id: string): ConditionDef | undefined => CATALOG_BY_ID.get(id) ?? TRIGGER_BY_ID.get(id);

/** Triggers start off: the healthy customer just places the order. */
const baselineIndex = (def: ConditionDef, baseline: ReadonlyMap<string, JsonValue>): number => (def.kind === 'trigger' ? 0 : indexOf(def, baseline.get(def.id)));

/** The triggers switched on, in menu order. */
function triggersOf(overrides: ReadonlyMap<string, number>): string[] {
  return TRIGGERS.filter((def) => overrides.get(def.id) === 1).map((def) => def.id);
}

function profileWith(base: ReadonlyMap<string, JsonValue>, overrides: ReadonlyMap<string, number>): Map<string, JsonValue> {
  const profile = new Map(base);
  for (const [id, index] of overrides) {
    const def = CATALOG_BY_ID.get(id);
    const value = def?.values[index];
    if (def !== undefined && value !== undefined) profile.set(id, value);
  }
  return profile;
}

/** Keeps only overrides that name a real condition and value and differ from the baseline. */
export function normaliseOverrides(bug: BugId, seed: number, overrides: ReadonlyMap<string, number>): Map<string, number> {
  const { baseline } = escalationProfiles(bug, seed);
  const kept = new Map<string, number>();
  for (const [id, index] of overrides) {
    const def = defOf(id);
    if (def === undefined || !Number.isInteger(index) || index < 0 || index >= def.values.length) continue;
    if (index !== baselineIndex(def, baseline)) kept.set(id, index);
  }
  return kept;
}

export function builderConditions(setup: BuilderSetup): BuilderCondition[] {
  const { baseline } = escalationProfiles(setup.bug, setup.seed);
  const profile = profileWith(baseline, setup.overrides);
  const picked = new Set(triggersOf(setup.overrides));
  return [...CATALOG, ...TRIGGERS].map((def) => {
    const value = def.kind === 'trigger' ? picked.has(def.id) : (profile.get(def.id) ?? def.values[0] ?? null);
    return {
      id: def.id,
      area: def.area,
      name: conditionName(def.id),
      label: def.label(value),
      options: def.values.map((option) => def.label(option)),
      value: indexOf(def, value),
      baseline: baselineIndex(def, baseline),
      derived: DERIVED.has(def.id),
      trigger: def.kind === 'trigger',
    };
  });
}

/** The customer the builder describes, and the healthy one it started from. */
export function buildCase(setup: BuilderSetup, id: string): BuiltCase {
  const def = BUGS.get(setup.bug);
  if (def === undefined) throw new Error(`unknown bug ${setup.bug}`);
  const { company, plan, baseline, recordSeed } = escalationProfiles(setup.bug, setup.seed);
  return {
    company,
    plan,
    title: def.title,
    failing: tenantFromProfile(`${id}_a`, company, plan, profileWith(baseline, setup.overrides), recordSeed, triggersOf(setup.overrides)),
    baseline: tenantFromProfile(`${id}_b`, `${company} (healthy)`, plan, baseline, recordSeed),
    scenario: def.scenario,
    build: '1.4',
  };
}

/** Surprise me: the changes behind a fresh escalation, so the judge does not know which ones matter. */
export function surpriseOverrides(bug: BugId, seed: number): Map<string, number> {
  const { baseline, failing, triggers } = escalationProfiles(bug, seed);
  const overrides = new Map<string, number>(triggers.map((id) => [id, 1]));
  for (const [id, value] of failing) {
    const def = CATALOG_BY_ID.get(id);
    if (def !== undefined && JSON.stringify(value) !== JSON.stringify(baseline.get(id))) overrides.set(id, indexOf(def, value));
  }
  return overrides;
}

export type BuilderOutcome = { readonly ok: true } | { readonly ok: false; readonly failure: Pick<Failure, 'errorClass' | 'message'> };

/** Runs the bug's scenario as the built customer. */
export function runBuilder(setup: BuilderSetup, build: string): BuilderOutcome {
  const built = buildCase(setup, 't_builder');
  const outcome = runScenario(exportState(built.failing), built.scenario, build);
  return outcome.ok ? { ok: true } : { ok: false, failure: { errorClass: outcome.failure.errorClass, message: outcome.failure.message } };
}
