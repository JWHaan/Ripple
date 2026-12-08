/**
 * Ledgerly's State Adapter: the reference implementation of the Reprobase customer state format.
 *
 *   exportState  a tenant's setup as a CustomerState (every catalog condition, every trigger, the records)
 *   runScenario  one scenario against one state on one build, as an Outcome
 *
 * Scenario vocabulary:
 *   approve_invoice              { invoice, actor }   replays the picked triggers around the approval
 *   expect_invoice_status        { invoice, status }
 *   export_invoices              { actor }
 *   expect_export_within_entity  { actor }
 */
import { failureFromError, type Condition, type CustomerState, type JsonValue, type Outcome, type Scenario, type ScenarioStep, type StateAdapter } from '@ripple/capsule';
import { CATALOG, TRIGGERS } from './catalog.ts';
import { approveInvoice, BUILDS, expectExportWithinEntity, exportInvoices, isBuild, LedgerlyError, materialize, type Build, type Tenant } from './ledgerly.ts';
import { deriveFacts, toJsonRecords, type LedgerlyRecords } from './records.ts';

/** A tenant as Ledgerly stores it: raw, with real-looking personal data and secrets. */
export interface RawTenant {
  readonly id: string;
  readonly name: string;
  readonly plan: 'starter' | 'growth' | 'enterprise';
  /** Values of non-derived catalog conditions; anything missing has its default. */
  readonly profile: ReadonlyMap<string, JsonValue>;
  readonly records: LedgerlyRecords;
  /** Triggers picked for the next run. Not stored setup: a store's customer has none until a judge picks them. */
  readonly triggers?: readonly string[];
}

/** The tenant's picked triggers are true in the state, every other trigger false. */
export function exportState(tenant: RawTenant): CustomerState {
  const facts = deriveFacts(tenant.records);
  const picked = new Set(tenant.triggers ?? []);
  const conditions = [...CATALOG, ...TRIGGERS].map((def): Condition => {
    const value = def.kind === 'trigger' ? picked.has(def.id) : (facts.get(def.id) ?? tenant.profile.get(def.id) ?? def.values[0] ?? null);
    const condition = { id: def.id as Condition['id'], kind: def.kind, value, label: def.label(value), sensitivity: def.sensitivity };
    return def.requires === undefined ? condition : { ...condition, requires: def.requires as Condition['id'][] };
  });
  return { tenant: tenant.id, plan: tenant.plan, conditions, records: toJsonRecords(tenant.records) };
}

function text(step: ScenarioStep, name: string): string {
  const value = step.args[name];
  if (typeof value !== 'string') throw new LedgerlyError('BadScenario', `Step ${step.op} needs a text argument ${name}`);
  return value;
}

function runStep(tenant: Tenant, build: Build, step: ScenarioStep): void {
  switch (step.op) {
    case 'approve_invoice': {
      const invoice = text(step, 'invoice');
      const actor = text(step, 'actor');
      // Simulated: the approver signs in again and carries on, or approves from the app. Neither changes the outcome.
      if (tenant.triggers.sessionExpired) tenant.events.push(`session_renewed:${actor}`);
      if (tenant.triggers.fromMobile) tenant.events.push(`via_mobile:${actor}`);
      approveInvoice(tenant, build, invoice, actor);
      if (tenant.triggers.approveDoubleClick) approveInvoice(tenant, build, invoice, actor, { repeat: true });
      return;
    }
    case 'expect_invoice_status': {
      const invoice = tenant.invoices.find((candidate) => candidate.id === text(step, 'invoice'));
      const expected = text(step, 'status');
      if (invoice?.status !== expected) {
        throw new LedgerlyError('ExpectationFailed', `Invoice ${text(step, 'invoice')} is ${invoice?.status ?? 'missing'}, expected ${expected}`);
      }
      return;
    }
    case 'export_invoices':
      exportInvoices(tenant, build, text(step, 'actor'));
      return;
    case 'expect_export_within_entity':
      expectExportWithinEntity(tenant, text(step, 'actor'));
      return;
    default:
      throw new LedgerlyError('BadScenario', `Unknown step ${step.op}`);
  }
}

export function runScenario(state: CustomerState, scenario: Scenario, build: string): Outcome {
  if (!isBuild(build)) return { ok: false, failure: { errorClass: 'UnknownBuild', message: `No Ledgerly build ${build}`, frames: [] } };
  try {
    const tenant = materialize(state);
    for (const step of scenario.steps) runStep(tenant, build, step);
    return { ok: true };
  } catch (cause) {
    return { ok: false, failure: failureFromError(cause) };
  }
}

export const ledgerlyAdapter: StateAdapter = { builds: BUILDS, run: runScenario };
