/**
 * The customer state format: the "State Adapter" contract.
 *
 * Reprobase does not work on any SaaS. It works on any SaaS that can export a customer's setup in
 * this shape and rerun a scenario against it. See docs/state-format.md.
 *
 * A state is a flat list of atomic conditions (the things that can be switched off one at a time)
 * plus the records a scenario touches. A scenario is data: steps from the adapter's own small
 * vocabulary. The adapter decides what each condition means; this package only compares, toggles
 * and minimises them.
 */
import { z } from 'zod';
import { err, ok, type Result } from '@ripple/contracts';

export type JsonValue = string | number | boolean | null | readonly JsonValue[] | { readonly [field: string]: JsonValue };

/**
 * `trigger` is an event in the scenario run (a double click, a dropped connection), not stored
 * setup. A healthy store exports every trigger as false; switching one off in a probe means the
 * event does not happen. Exposure ignores triggers: they are what a customer does, not what they have.
 */
export const CONDITION_KINDS = ['flag', 'setting', 'role', 'permission', 'integration', 'job_state', 'data_shape', 'plan', 'trigger'] as const;
export type ConditionKind = (typeof CONDITION_KINDS)[number];

export const SENSITIVITIES = ['public', 'internal', 'secret', 'pii'] as const;
/**
 * public and internal values may be stored and shown. secret values are removed before storage.
 * pii values are replaced with consistent fake values of the same shape (redact.ts).
 */
export type Sensitivity = (typeof SENSITIVITIES)[number];

/** Stable id of one condition, e.g. `flag:legacy_approval_chain`. */
export type ConditionId = string & { readonly __brand: 'ConditionId' };

const CONDITION_ID = /^[a-z][a-z0-9_]*:[a-z0-9_./-]{1,120}$/;

export function parseConditionId(raw: string): ConditionId | null {
  return CONDITION_ID.test(raw) ? (raw as ConditionId) : null;
}

export interface Condition {
  readonly id: ConditionId;
  readonly kind: ConditionKind;
  readonly value: JsonValue;
  /** Plain words for the UI chip, e.g. "Legacy approval chain on". */
  readonly label: string;
  readonly sensitivity: Sensitivity;
  /** Conditions that only make sense together with this one: switching this on switches them on. */
  readonly requires?: readonly ConditionId[];
}

export interface CustomerState {
  /** Opaque tenant id. Pseudonymised before anything is stored. */
  readonly tenant: string;
  readonly plan: string;
  readonly conditions: readonly Condition[];
  /** Only the records a scenario touches, by collection name. */
  readonly records: { readonly [collection: string]: readonly JsonValue[] };
}

export interface ScenarioStep {
  /** A verb from the adapter's vocabulary, e.g. `approve_invoice`. */
  readonly op: string;
  readonly args: { readonly [name: string]: JsonValue };
}

/** A failing scenario, written as data. It is expected to succeed; a failure is the bug. */
export interface Scenario {
  readonly id: string;
  readonly title: string;
  readonly steps: readonly ScenarioStep[];
}

/** What a scenario run produced. A failure carries only what a signature needs. */
export type Outcome = { readonly ok: true } | { readonly ok: false; readonly failure: Failure };

export interface Failure {
  /** e.g. `TypeError`, or `ExpectationFailed` for a step whose result was wrong. */
  readonly errorClass: string;
  readonly message: string;
  /** In-app function names, innermost first. */
  readonly frames: readonly string[];
}

/** What a SaaS implements to be reproducible: run one scenario against one state on one build. */
export interface StateAdapter {
  readonly builds: readonly string[];
  run(state: CustomerState, scenario: Scenario, build: string): Outcome | Promise<Outcome>;
}

const MAX_CONDITIONS = 2000;
const MAX_LABEL_CHARS = 200;

// -0 becomes 0, because JSON cannot carry it: a decoded state must survive JSON unchanged.
const jsonNumber = z
  .number()
  .refine(Number.isFinite)
  .transform((value) => (value === 0 ? 0 : value));

const jsonValue: z.ZodType<JsonValue> = z.lazy(() =>
  z.union([z.string(), jsonNumber, z.boolean(), z.null(), z.array(jsonValue), z.record(z.string(), jsonValue)]),
);

const conditionId = z.string().transform((raw, ctx): ConditionId => {
  const id = parseConditionId(raw);
  if (id === null) {
    ctx.addIssue({ code: 'custom', message: 'invalid condition id' });
    return z.NEVER;
  }
  return id;
});

const conditionSchema = z
  .object({
    id: conditionId,
    kind: z.enum(CONDITION_KINDS),
    value: jsonValue,
    label: z.string().min(1).max(MAX_LABEL_CHARS),
    sensitivity: z.enum(SENSITIVITIES),
    requires: z.array(conditionId).max(32).optional(),
  })
  .strict();

const customerStateSchema = z
  .object({
    tenant: z.string().min(1).max(200),
    plan: z.string().min(1).max(100),
    conditions: z.array(conditionSchema).max(MAX_CONDITIONS),
    records: z.record(z.string(), z.array(jsonValue)),
  })
  .strict();

/** Decodes an exported state. Duplicate ids and requirements that name no condition are refused. */
export function parseCustomerState(raw: unknown): Result<CustomerState, string> {
  const decoded = customerStateSchema.safeParse(raw);
  if (!decoded.success) return err(decoded.error.issues[0]?.message ?? 'invalid customer state');
  const ids = new Set<string>();
  for (const condition of decoded.data.conditions) {
    if (ids.has(condition.id)) return err(`duplicate condition ${condition.id}`);
    ids.add(condition.id);
  }
  for (const condition of decoded.data.conditions) {
    for (const required of condition.requires ?? []) {
      if (!ids.has(required)) return err(`${condition.id} requires unknown condition ${required}`);
    }
  }
  return ok(withoutUndefined(decoded.data));
}

/** zod leaves `requires: undefined` out already; this only satisfies exactOptionalPropertyTypes. */
function withoutUndefined(state: z.infer<typeof customerStateSchema>): CustomerState {
  return {
    tenant: state.tenant,
    plan: state.plan,
    records: state.records,
    conditions: state.conditions.map(({ requires, ...rest }) => (requires === undefined ? rest : { ...rest, requires })),
  };
}
