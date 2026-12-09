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
  kind: 'flag' | 'setting' | 'role' | 'permission' | 'integration' | 'job_state' | 'data_shape' | 'plan' | 'trigger';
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
- **Triggers are conditions too.** An event during the run (a double click, a dropped connection) is a
  `trigger` condition, `true` when it happens and `false` otherwise. Export every trigger, as `false`
  unless picked. Switching one off in a probe means the event does not happen. Exposure never counts
  triggers: other customers can do the same thing, but nobody *has* it.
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

## StoreRunner (Handoff 1: the store and the engine)

A store with one scenario (placing an order) implements `StoreRunner` instead of `StateAdapter`.
It is a thin layer on top: `adapterOf(store)` turns it into a `StateAdapter`, and
`reproduceFromStore` runs the whole pipeline from a customer id and the picked triggers. The types
are in [`packages/capsule/src/store.ts`](../packages/capsule/src/store.ts). Ledgerly implements it in
[`packages/demo-saas/src/store.ts`](../packages/demo-saas/src/store.ts) as the reference. The Demo
Lab's **Break the store** screen uses Ledgerly Pay,
[`packages/store/src/runner.ts`](../packages/store/src/runner.ts): the same 200 customers paying
their invoice, with simulated checkout triggers (wifi drop, double click, currency switch, expired
coupon, slow card network) and three payment bugs fixed in 1.5.

```ts
interface StoreRunner {
  builds: string[];                       // ["1.4", "1.5"]
  scenario: Scenario;                     // what run() does, as data, kept in the capsule
  triggers: { id: string; label: string }[];             // the trigger menu, all simulated
  customers(): { id: string; label: string; plan: string }[];
  snapshot(customer: string, triggers: string[]): CustomerState | null;  // raw: setup plus every trigger
  baseline(plan: string): CustomerState | null;          // a healthy store, every trigger false
  run(state: CustomerState, build: string): Outcome;     // the scenario; a failure is the bug
  countExposed(conditions: { id: string; value: JsonValue }[], except: string): number;
}
// Every method may also return a Promise.
```

Musts:

- **`snapshot` is deterministic.** Reprobase stores only the customer id and trigger ids, never a
  state, and calls `snapshot` again whenever someone presses Reproduce. Unknown customer or trigger:
  return `null`.
- **Triggers live in the state** as `trigger` conditions, and `run` reads them from there, so a probe
  that switches one off really skips that event.
- **`countExposed`** counts the *other* customers (never `except`) whose stored setup has every given
  condition with that value. It only ever gets public and internal setup: never triggers, secrets or
  personal data.
- **Label in plain words** and mark sensitivity: personal values (owner email, address) are `pii`,
  keys and tokens are `secret`.

Worked example (one store bug, hidden setup plus a trigger):

```text
snapshot("c_042", ["trigger:double_click_pay", "trigger:slow_network"])
  38 conditions differ from baseline("standard"): 35 hidden settings, 2 triggers, 1 data fact
run(state, "1.4")  ->  { ok: false, failure: { errorClass: "TypeError", ... } }
shrink             ->  3 conditions, each needed (proof matrix):
  setting:currency            = "JPY"   Hidden setup   "Prices in yen"
  setting:tax_mode            = "incl"  Hidden setup   "Prices include tax"
  trigger:double_click_pay    = true    Trigger        "Pay clicked twice" (simulated)
countExposed([currency=JPY, tax_mode=incl], "c_042")  ->  14 other customers share the setup
run(minimal, "1.5")  ->  { ok: true }   fixed
```

## Live mode protocol

In Live mode Brain reads customers from your own **state export** instead of Demo Lab, and runs
scenarios against your own code. A Jira administrator turns it on in the Ripple admin page
(Reprobase section) with the export's base URL and a shared secret. The secret is kept in Forge
secret storage; the page can only see whether one is set.

Every request carries `Authorization: Bearer <secret>` and `Accept: application/json`. Paths are
relative to the base URL, which must be `https://` with no user, password, query or fragment.
Answers larger than 8 MB are refused. Every answer is validated; one that does not match is shown
in the capsule panel as "source unavailable", never as a reproduction result.

| Request | Answer |
| --- | --- |
| `GET /reprobase/v1/manifest` | `{ "builds": ["1.4", "1.5"], "recordFields": { "<record type>": { "<field>": "secret" | "pii" } } }` |
| `GET /reprobase/v1/tenants` | `{ "tenants": [{ "id", "label", "summary" }] }`, at most 200 |
| `GET /reprobase/v1/tenants/{id}/case` | `{ "failing": CustomerState, "baseline": CustomerState, "scenario": Scenario, "build": "1.4" }`, or 404 for an unknown customer |
| `GET /reprobase/v1/population` | `{ "states": [CustomerState, …] }`, at most 5000. Optional: without it no exposure is counted |
| `POST /reprobase/v1/run` with `{ "state", "scenario", "build" }` | an `Outcome` |

`{id}` is URL-encoded. `baseline` is a healthy customer close to the failing one (for example the
same plan with default settings). `recordFields` names the fields Reprobase must redact, as in the
`RedactionPolicy`; redaction happens inside Brain before anything is stored or shown, so the raw
state never leaves the reproduce job. `run` must be deterministic and should answer within a few
seconds: a reproduction makes dozens of runs.

Live mode needs Brain's manifest to allow the export's host under `external.fetch.backend`. That is
a permission change for every install, so it ships only with the release that turns Live mode on
(see docs/platform-checks.md, 4.4).
