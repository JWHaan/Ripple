# Customer state format (the State Adapter contract)

Reprobase does not work on any SaaS. It works on any SaaS that can do two things:

1. **Export** a customer's setup as a `CustomerState`.
2. **Run** a scenario against a `CustomerState` on a named build, and say whether it failed and how.

The types and the decoder are in [`packages/capsule/src/state.ts`](../packages/capsule/src/state.ts).
Ledgerly, the Demo Lab app in [`packages/demo-saas`](../packages/demo-saas), is the reference
implementation.

## CustomerState

```ts
interface CustomerState {
  tenant: string;                       // opaque id, pseudonymised before storage
  plan: string;                         // shrinking compares a customer only with a baseline on the same plan
  conditions: Condition[];              // flat list of atomic facts
  records: Record<string, JsonValue[]>; // only the records a scenario touches
}

interface Condition {
  id: string;            // stable, `kind-ish:name`, e.g. "flag:legacy_approval_chain"
  kind: 'flag' | 'setting' | 'role' | 'permission' | 'integration' | 'job_state' | 'data_shape' | 'plan';
  value: JsonValue;
  label: string;         // plain words for the UI chip, e.g. "Legacy approval chain on"
  sensitivity: 'public' | 'internal' | 'secret' | 'pii';
  requires?: string[];   // conditions that only make sense together with this one
}
```

`parseCustomerState` refuses anything else: unknown fields, ids outside
`^[a-z][a-z0-9_]*:[a-z0-9_./-]{1,120}$`, duplicate ids, non-finite numbers, and a `requires` that names
a condition the state does not have.

### Rules an adapter must follow

- **Export every condition, every time, including defaults.** A condition that is missing on one side
  shows up as a difference.
- **Conditions are atomic.** Reprobase switches them one at a time, so each one must make sense to
  switch alone, or declare `requires` for the conditions it cannot do without. Switching a condition
  on also switches on everything it requires that differs from the baseline.
- **Data facts are conditions.** Anything about the records that might matter (for example "an
  approver in the chain was deprovisioned by SCIM") is a `data_shape` condition, derived from the
  records when exporting. When a probe switches it off, the adapter decides what that means for the
  records. Ledgerly turns the users it describes back into ordinary active users. Records are never
  mixed between customers: every probe runs over the failing customer's records.
- **Label in plain words.** The label is what an engineer reads on the capsule.
- **Mark sensitivity honestly.** `secret` values are removed before anything is stored. `pii` values are
  replaced with consistent fake values of the same shape. Personal data inside records is declared per
  field by the adapter (Ledgerly: `PII_FIELDS` in `records.ts`).

## Scenario

A scenario is data: steps from the adapter's own small vocabulary. It is expected to succeed, so a
failure is the bug.

```ts
interface Scenario {
  id: string;
  title: string;
  steps: { op: string; args: Record<string, JsonValue> }[];
}
```

Ledgerly's vocabulary is `approve_invoice { invoice, actor }` and
`expect_invoice_status { invoice, status }`.

## Outcome and failure signature

```ts
type Outcome = { ok: true } | { ok: false; failure: { errorClass: string; message: string; frames: string[] } };
```

`frames` are the application's own function names, innermost first (`failureFromError` extracts them
from a V8 stack and drops built-ins, `node:` internals and dependencies). The **failure signature**
(`signature.ts`) is a hash of the error class, the message with ids, numbers, emails and timestamps
replaced by placeholders, and the top frame. Shrinking keeps the original signature. A probe that fails
some other way counts as a pass, and is reported as a second failure found.

## StateAdapter

```ts
interface StateAdapter {
  builds: string[];  // e.g. ["1.4", "1.5"]
  run(state: CustomerState, scenario: Scenario, build: string): Outcome | Promise<Outcome>;
}
```
