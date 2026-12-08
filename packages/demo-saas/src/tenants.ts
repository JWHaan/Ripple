/**
 * The seeded Demo Lab: about 200 Ledgerly tenants, and the escalations Reprobase is asked to
 * reproduce. Everything is deterministic for a seed.
 *
 * An escalation pairs a failing tenant with a healthy baseline on the same plan. The failing
 * tenant differs from it by 25 to 45 harmless conditions, near misses in the same feature area
 * included, plus the few planted conditions that cause the bug.
 */
import type { JsonValue, Scenario } from '@ripple/capsule';
import type { RawTenant } from './adapter.ts';
import {
  AUDITOR_ROLE,
  BULK_EXPORT_V2,
  CATALOG,
  CATALOG_BY_ID,
  ENTITY_COUNT,
  EXPORT_REQUIRES_ADMIN,
  LEGACY_APPROVAL_CHAIN,
  MANUALLY_DEACTIVATED_APPROVER,
  SCIM,
  SCIM_DEPROVISIONED_APPROVER,
  SSO_ENFORCED,
  SSO_IDP,
  type ConditionDef,
} from './catalog.ts';
import type { Build } from './ledgerly.ts';
import type { ChainRecord, EntityRecord, InvoiceRecord, LedgerlyRecords, UserRecord } from './records.ts';
import { seeded, type Random } from './rng.ts';

export const POPULATION_SEED = 2026;
export const POPULATION_SIZE = 200;
/** Other tenants that share bug 1's conditions (the number in the team's walkthrough). */
export const BUG1_EXPOSURE = 37;

const FIRST = ['Ana', 'Bilal', 'Chen', 'Dara', 'Elif', 'Femi', 'Greta', 'Hiro', 'Ines', 'Jonas', 'Kavya', 'Liam', 'Mei', 'Nadia', 'Omar', 'Priya', 'Quinn', 'Rosa', 'Sven', 'Tariq', 'Uma', 'Viktor', 'Wen', 'Yara', 'Zeno'];
const LAST = ['Lima', 'Okafor', 'Novak', 'Haddad', 'Sato', 'Kowalski', 'Mensah', 'Rossi', 'Iyer', 'Brandt', 'Moreau', 'Tanaka', 'Silva', 'Larsen', 'Petrov', 'Nguyen', 'Adeyemi', 'Costa', 'Fischer', 'Kaur'];
const COMPANIES = ['Northwind Freight', 'Harbor & Pine', 'Kestrel Analytics', 'Bluefin Retail', 'Tamarind Studios', 'Granite Peak Labs', 'Saffron Foods', 'Cobalt Mobility', 'Juniper Health', 'Orchid Logistics', 'Atlas Ceramics', 'Meridian Travel', 'Quill Publishing', 'Redwood Robotics', 'Solstice Energy', 'Tidewater Marine', 'Umber Coffee', 'Vantage Legal', 'Willow Clinics', 'Zephyr Air'];
const COUNTRIES = ['US', 'GB', 'DE', 'SG', 'JP', 'FR'];

/** The data facts a generator shapes records to show. */
interface Shape {
  readonly scimDeprovisionedApprover: boolean;
  readonly manuallyDeactivatedApprover: boolean;
  readonly creditNotes: boolean;
  readonly entities: number;
  readonly currency: string;
  readonly auditor: boolean;
  readonly controller: boolean;
}

function shapeOf(profile: ReadonlyMap<string, JsonValue>): Shape {
  const value = (id: string): JsonValue => profile.get(id) ?? CATALOG_BY_ID.get(id)?.values[0] ?? null;
  return {
    scimDeprovisionedApprover: value(SCIM_DEPROVISIONED_APPROVER) === true,
    manuallyDeactivatedApprover: value(MANUALLY_DEACTIVATED_APPROVER) === true,
    creditNotes: value('data:invoices.has_credit_notes') === true,
    entities: Number(value('data:entities.count')),
    currency: String(value('setting:default_currency')),
    auditor: value('role:auditor') === true,
    controller: value('role:controller') === true,
  };
}

function slug(name: string): string {
  return name.toLowerCase().replace(/&/g, 'and').replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
}

/**
 * Records for one tenant. `seed` fixes names and ids, so two shapes built from one seed describe
 * the same people; only what the shape asks for differs.
 */
function buildRecords(seed: number, company: string, shape: Shape): LedgerlyRecords {
  const random = seeded(seed);
  const domain = `${slug(company)}.com`;
  const people = random.sample(
    FIRST.flatMap((first) => LAST.map((last) => [first, last] as const)),
    14,
  );
  const entities: EntityRecord[] = Array.from({ length: Math.max(1, shape.entities) }, (_, index) => ({
    id: `e_${index + 1}`,
    name: index === 0 ? company : `${company} ${random.pick(['Holdings', 'International', 'Services'])}`,
    country: random.pick(COUNTRIES),
  }));
  let personIndex = 0;
  const user = (id: string, role: UserRecord['role'], status: UserRecord['status'] = 'active', deprovisionedBy: UserRecord['deprovisionedBy'] = null): UserRecord => {
    const [first, last] = people[personIndex++ % people.length] ?? ['Alex', 'Doe'];
    return { id, name: `${first} ${last}`, email: `${first.toLowerCase()}.${last.toLowerCase()}@${domain}`, role, status, deprovisionedBy, entityId: 'e_1' };
  };

  const users: UserRecord[] = [user('u_1', 'admin'), user('u_2', 'approver'), user('u_3', 'approver'), user('u_4', 'approver')];
  const chain = ['u_2', 'u_3', 'u_4'];
  if (shape.scimDeprovisionedApprover) {
    users.push(user('u_5', 'approver', 'deactivated', 'scim'));
    chain.splice(1, 0, 'u_5');
  }
  users.push(user('u_6', 'clerk'), user('u_7', 'clerk'), user('u_8', 'clerk'));
  // Near miss: someone deprovisioned over SCIM who is in no approval chain.
  if (random.chance(0.5)) users.push(user('u_12', 'clerk', 'deactivated', 'scim'));
  if (shape.controller) {
    const controller = user('u_9', 'controller');
    users.push(entities.length > 1 ? { ...controller, entityIds: entities.map((entity) => entity.id) } : controller);
  }
  if (shape.auditor) users.push(user('u_10', 'auditor'));
  if (shape.manuallyDeactivatedApprover) {
    users.push(user('u_11', 'approver', 'deactivated', 'manual'));
    chain.push('u_11');
  }

  const chains: ChainRecord[] = [
    { id: 'chain_default', name: 'Default approvals', approvers: chain },
    { id: 'chain_small', name: 'Small purchases', approvers: ['u_3', 'u_4'] },
  ];
  const invoice = (id: string, amountMinor: number, status: InvoiceRecord['status'], extra: Partial<InvoiceRecord> = {}): InvoiceRecord => ({
    id,
    number: `INV-${id.slice(4)}`,
    kind: 'invoice',
    amountMinor,
    currency: shape.currency,
    status,
    entityId: 'e_1',
    chainId: 'chain_default',
    approvals: status === 'approved' || status === 'paid' ? ['u_2', 'u_3', 'u_4'] : [],
    ...extra,
  });
  const invoices: InvoiceRecord[] = [
    invoice('inv_1040', random.int(300, 900) * 1000, 'approved'),
    invoice('inv_1041', random.int(300, 900) * 1000, 'paid'),
    invoice('inv_1042', 1_250_000, 'pending'),
    invoice('inv_1043', random.int(5, 40) * 1000, 'pending', { chainId: 'chain_small' }),
  ];
  if (entities.length > 1) invoices.push(invoice('inv_1045', random.int(100, 700) * 1000, 'approved', { entityId: 'e_2' }));
  if (shape.creditNotes) invoices.push(invoice('inv_1044', -random.int(10, 90) * 1000, 'approved', { kind: 'credit_note' }));
  return { users, approval_chains: chains, invoices, entities };
}

/** Harmless random settings: each condition keeps its default about two times in three. */
function randomProfile(random: Random, defs: readonly ConditionDef[]): Map<string, JsonValue> {
  const profile = new Map<string, JsonValue>();
  for (const def of defs) {
    profile.set(def.id, random.chance(0.35) ? random.pick(def.values) : (def.values[0] ?? null));
  }
  return profile;
}

function otherValue(random: Random, def: ConditionDef, current: JsonValue): JsonValue {
  const choices = def.values.filter((value) => JSON.stringify(value) !== JSON.stringify(current));
  return random.pick(choices);
}

function tenant(id: string, company: string, plan: RawTenant['plan'], profile: ReadonlyMap<string, JsonValue>, recordSeed: number): RawTenant {
  return { id, name: company, plan, profile, records: buildRecords(recordSeed, company, shapeOf(profile)) };
}

export type BugId = 'bug1' | 'bug2';

interface BugDef {
  readonly bug: BugId;
  readonly title: string;
  readonly scenario: Scenario;
  /** What the failing tenant has, and the healthy value the baseline has instead. */
  readonly planted: ReadonlyMap<string, { readonly failing: JsonValue; readonly healthy: JsonValue }>;
  /** Held equal on both sides of an escalation, so the bug can show at all. */
  readonly fixed: ReadonlyMap<string, JsonValue>;
  readonly plans: readonly RawTenant['plan'][];
  readonly exposure: number;
}

export const BUG1_SCENARIO: Scenario = {
  id: 'approve-large-invoice',
  title: 'First approver signs off a large invoice',
  steps: [{ op: 'approve_invoice', args: { invoice: 'inv_1042', actor: 'u_2' } }],
};

export const BUG2_SCENARIO: Scenario = {
  id: 'auditor-export',
  title: 'Auditor exports the invoices of their legal entity',
  steps: [
    { op: 'export_invoices', args: { actor: 'u_10' } },
    { op: 'expect_export_within_entity', args: { actor: 'u_10' } },
  ],
};

/** Tenants in the seeded population that share bug 2's conditions. */
export const BUG2_EXPOSURE = 6;

const IDENTITY_FIXED = new Map<string, JsonValue>([
  [SSO_IDP, 'okta'],
  [SCIM, 'okta'],
]);

export const BUGS: ReadonlyMap<BugId, BugDef> = new Map<BugId, BugDef>([
  [
    'bug1',
    {
      bug: 'bug1',
      title: 'Approving a large invoice fails for one enterprise customer',
      scenario: BUG1_SCENARIO,
      planted: new Map([
        [SSO_ENFORCED, { failing: true, healthy: false }],
        [LEGACY_APPROVAL_CHAIN, { failing: true, healthy: false }],
        [SCIM_DEPROVISIONED_APPROVER, { failing: true, healthy: false }],
      ]),
      fixed: IDENTITY_FIXED,
      plans: ['enterprise'],
      exposure: BUG1_EXPOSURE,
    },
  ],
  [
    'bug2',
    {
      bug: 'bug2',
      title: "An auditor's export includes another legal entity's invoices",
      scenario: BUG2_SCENARIO,
      // The auditor is the scenario's actor, so both sides have the role: a baseline without it
      // cannot run the scenario at all, and Reprobase rightly refuses that as `baseline_fails`.
      planted: new Map([
        [BULK_EXPORT_V2, { failing: true, healthy: false }],
        [ENTITY_COUNT, { failing: 2, healthy: 1 }],
      ]),
      fixed: new Map<string, JsonValue>([...IDENTITY_FIXED, [EXPORT_REQUIRES_ADMIN, false], [AUDITOR_ROLE, true]]),
      plans: ['growth', 'enterprise'],
      exposure: BUG2_EXPOSURE,
    },
  ],
]);

function bugDef(bug: BugId): BugDef {
  const def = BUGS.get(bug);
  if (def === undefined) throw new Error(`unknown bug ${bug}`);
  return def;
}

function hasBug(profile: ReadonlyMap<string, JsonValue>, def: BugDef): boolean {
  return [...def.planted].every(([id, values]) =>
    id === ENTITY_COUNT ? Number(profile.get(id)) >= Number(values.failing) : profile.get(id) === values.failing,
  );
}

function plant(profile: Map<string, JsonValue>, def: BugDef, side: 'failing' | 'healthy'): void {
  for (const [id, value] of def.fixed) profile.set(id, value);
  for (const [id, values] of def.planted) profile.set(id, values[side]);
}

/** The whole seeded population. Exactly `exposure` tenants share each bug's conditions. */
export function generatePopulation(seed = POPULATION_SEED, size = POPULATION_SIZE): RawTenant[] {
  const random = seeded(seed);
  const plans = Array.from({ length: size }, (): RawTenant['plan'] => {
    const roll = random.next();
    return roll < 0.3 ? 'starter' : roll < 0.55 ? 'growth' : 'enterprise';
  });
  const exposed = new Map<BugId, Set<number>>();
  for (const def of BUGS.values()) {
    const eligible = plans.flatMap((plan, index) => (def.plans.includes(plan) ? [index] : []));
    exposed.set(def.bug, new Set(random.sample(eligible, Math.min(def.exposure, eligible.length))));
  }

  return plans.map((plan, index) => {
    const tenantRandom = seeded(seed * 7919 + index);
    const profile = randomProfile(tenantRandom, CATALOG);
    if (plan === 'enterprise') {
      profile.set(SSO_IDP, tenantRandom.chance(0.8) ? tenantRandom.pick(['okta', 'entra', 'google']) : 'none');
      profile.set(SCIM, profile.get(SSO_IDP) !== 'none' && tenantRandom.chance(0.6) ? tenantRandom.pick(['okta', 'entra']) : 'off');
      profile.set(SSO_ENFORCED, profile.get(SSO_IDP) !== 'none' && tenantRandom.chance(0.5));
      profile.set(SCIM_DEPROVISIONED_APPROVER, profile.get(SCIM) !== 'off' && tenantRandom.chance(0.3));
    } else {
      for (const id of [SSO_ENFORCED, SCIM_DEPROVISIONED_APPROVER]) profile.set(id, false);
      profile.set(SSO_IDP, 'none');
      profile.set(SCIM, 'off');
    }
    for (const def of BUGS.values()) {
      if (exposed.get(def.bug)?.has(index)) plant(profile, def, 'failing');
    }
    // Anyone else who happens to have every condition of a bug loses one of them, so each count is exact.
    for (const def of BUGS.values()) {
      if (!exposed.get(def.bug)?.has(index) && hasBug(profile, def)) {
        const [first] = def.planted;
        if (first !== undefined) profile.set(first[0], first[1].healthy);
      }
    }
    const company = `${COMPANIES[index % COMPANIES.length] ?? 'Ledgerly Customer'}${index >= COMPANIES.length ? ` ${Math.floor(index / COMPANIES.length) + 1}` : ''}`;
    return tenant(`t_${String(index + 1).padStart(3, '0')}`, company, plan, profile, seed * 104729 + index);
  });
}

export interface Escalation {
  readonly bug: BugId;
  readonly title: string;
  readonly failing: RawTenant;
  readonly baseline: RawTenant;
  readonly scenario: Scenario;
  readonly build: Build;
  /** The conditions that cause the bug. A correct shrink returns exactly these. */
  readonly planted: readonly string[];
}

/** The two profiles behind an escalation, before records are built. The Tenant Builder starts from `baseline`. */
export interface EscalationProfiles {
  readonly company: string;
  readonly plan: RawTenant['plan'];
  readonly baseline: ReadonlyMap<string, JsonValue>;
  readonly failing: ReadonlyMap<string, JsonValue>;
  /** Both sides share it, so they describe the same people. */
  readonly recordSeed: number;
}

export function escalationProfiles(bug: BugId, seed: number): EscalationProfiles {
  const def = bugDef(bug);
  const random = seeded(seed * 2 + (bug === 'bug1' ? 0 : 1));
  const company = random.pick(COMPANIES);
  const harmless = CATALOG.filter((condition) => !def.planted.has(condition.id) && !def.fixed.has(condition.id));
  const plan = random.pick(def.plans);

  const baselineProfile = randomProfile(random, harmless);
  plant(baselineProfile, def, 'healthy');
  const failingProfile = new Map(baselineProfile);
  for (const condition of random.sample(harmless, random.int(25, 45))) {
    failingProfile.set(condition.id, otherValue(random, condition, baselineProfile.get(condition.id) ?? condition.values[0] ?? null));
  }
  plant(failingProfile, def, 'failing');
  return { company, plan, baseline: baselineProfile, failing: failingProfile, recordSeed: seed * 31 + 7 };
}

/** A tenant from a profile, with records shaped to match it. */
export function tenantFromProfile(id: string, company: string, plan: RawTenant['plan'], profile: ReadonlyMap<string, JsonValue>, recordSeed: number): RawTenant {
  return tenant(id, company, plan, profile, recordSeed);
}

/** One escalation of a bug, with a fresh set of 25 to 45 distractors for each seed. */
export function escalation(bug: BugId, seed: number): Escalation {
  const def = bugDef(bug);
  const { company, plan, baseline, failing, recordSeed } = escalationProfiles(bug, seed);
  return {
    bug,
    title: def.title,
    failing: tenant(`t_esc_${bug}_${seed}_a`, company, plan, failing, recordSeed),
    baseline: tenant(`t_esc_${bug}_${seed}_b`, `${company} (healthy)`, plan, baseline, recordSeed),
    scenario: def.scenario,
    build: '1.4',
    planted: [...def.planted.keys()].sort(),
  };
}

export const bug1Escalation = (seed: number): Escalation => escalation('bug1', seed);
export const bug2Escalation = (seed: number): Escalation => escalation('bug2', seed);
