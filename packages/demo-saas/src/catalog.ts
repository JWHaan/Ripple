/**
 * Every condition a Ledgerly tenant exports. The first value of each is the default.
 *
 * Most are harmless for every planted bug: they are the noise Reprobase has to rule out. Some sit
 * in the same feature area as a bug on purpose (near misses), so that ruling them out means
 * something. `data:` conditions are facts derived from the tenant's records (records.ts).
 *
 * TRIGGERS are not setup: they are events during the scenario run, picked from a menu, all simulated.
 */
import type { ConditionKind, JsonValue, Sensitivity } from '@ripple/capsule';

export interface ConditionDef {
  readonly id: string;
  readonly kind: ConditionKind;
  readonly sensitivity: Sensitivity;
  readonly area: 'approvals' | 'identity' | 'invoicing' | 'currency' | 'exports' | 'integrations' | 'jobs' | 'workspace' | 'triggers';
  readonly values: readonly JsonValue[];
  readonly label: (value: JsonValue) => string;
  readonly requires?: readonly string[];
}

const onOff = (name: string) => (value: JsonValue) => `${name} ${value === true ? 'on' : 'off'}`;
const setTo = (name: string, unit = '') => (value: JsonValue) => `${name}: ${String(value)}${unit}`;
const named = (name: string) => (value: JsonValue) => (value === 'none' || value === 'off' ? `No ${name}` : `${name}: ${String(value)}`);

const flag = (id: string, area: ConditionDef['area'], name: string, requires?: readonly string[]): ConditionDef => ({
  id: `flag:${id}`,
  kind: 'flag',
  sensitivity: 'internal',
  area,
  values: [false, true],
  label: onOff(name),
  ...(requires === undefined ? {} : { requires }),
});

/** Bug 1 (hero): approving fails with SSO enforced, the legacy chain on and a SCIM-deprovisioned approver. */
export const SSO_ENFORCED = 'setting:sso_enforced';
export const LEGACY_APPROVAL_CHAIN = 'flag:legacy_approval_chain';
export const SCIM_DEPROVISIONED_APPROVER = 'data:approval_chain.has_scim_deprovisioned_approver';
export const MANUALLY_DEACTIVATED_APPROVER = 'data:approval_chain.has_manually_deactivated_approver';
export const SSO_IDP = 'integration:sso_idp';
export const SCIM = 'integration:scim';

/** Bug 2 (security): an auditor's export includes another legal entity's invoices with bulk export v2. */
export const BULK_EXPORT_V2 = 'flag:bulk_export_v2';
export const AUDITOR_ROLE = 'role:auditor';
export const ENTITY_COUNT = 'data:entities.count';
export const EXPORT_REQUIRES_ADMIN = 'permission:export_requires_admin';

/** Bug 3 (setup + trigger): with parallel approvals and a two-approver quorum, a double click approves alone. */
export const PARALLEL_APPROVALS = 'flag:parallel_approvals';
export const APPROVAL_QUORUM = 'setting:approval_quorum';
export const APPROVE_DOUBLE_CLICK = 'trigger:approve_double_click';
export const SESSION_EXPIRED = 'trigger:session_expired_mid_approval';
export const APPROVE_FROM_MOBILE = 'trigger:approve_from_mobile';

export const CATALOG: readonly ConditionDef[] = [
  // Approvals
  flag('legacy_approval_chain', 'approvals', 'Legacy approval chain'),
  flag('approval_reminders', 'approvals', 'Approval reminders'),
  flag('parallel_approvals', 'approvals', 'Parallel approvals'),
  { id: 'setting:approval_threshold_minor', kind: 'setting', sensitivity: 'internal', area: 'approvals', values: [100000, 50000, 250000, 500000], label: (value) => `Approval needed above ${Number(value) / 100}` },
  { id: 'setting:approval_escalation_hours', kind: 'setting', sensitivity: 'internal', area: 'approvals', values: [48, 24, 72], label: setTo('Escalate unapproved invoices after', ' h') },
  { id: 'setting:reminder_cadence_days', kind: 'setting', sensitivity: 'internal', area: 'approvals', values: [2, 1, 3, 7], label: setTo('Reminder every', ' days'), requires: ['flag:approval_reminders'] },
  { id: 'permission:approvers_can_edit_amount', kind: 'permission', sensitivity: 'internal', area: 'approvals', values: [false, true], label: onOff('Approvers may edit amounts') },
  { id: 'plan:addon_advanced_approvals', kind: 'plan', sensitivity: 'internal', area: 'approvals', values: [false, true], label: onOff('Advanced approvals add-on') },
  { id: SCIM_DEPROVISIONED_APPROVER, kind: 'data_shape', sensitivity: 'internal', area: 'approvals', values: [false, true], label: (value) => (value === true ? 'An approver in the chain was deprovisioned by SCIM' : 'No approver deprovisioned by SCIM') },
  { id: MANUALLY_DEACTIVATED_APPROVER, kind: 'data_shape', sensitivity: 'internal', area: 'approvals', values: [false, true], label: (value) => (value === true ? 'An approver in the chain was deactivated by an admin' : 'No approver deactivated by an admin') },

  // Identity
  { id: SSO_IDP, kind: 'integration', sensitivity: 'internal', area: 'identity', values: ['none', 'okta', 'entra', 'google'], label: named('SSO identity provider') },
  { id: SSO_ENFORCED, kind: 'setting', sensitivity: 'internal', area: 'identity', values: [false, true], label: (value) => (value === true ? 'SSO enforced' : 'SSO optional'), requires: [SSO_IDP] },
  { id: SCIM, kind: 'integration', sensitivity: 'internal', area: 'identity', values: ['off', 'okta', 'entra'], label: named('SCIM provisioning') },
  { id: 'setting:sso_session_hours', kind: 'setting', sensitivity: 'internal', area: 'identity', values: [12, 8, 24], label: setTo('SSO session length', ' h'), requires: [SSO_IDP] },
  { id: 'job_state:scim_last_sync', kind: 'job_state', sensitivity: 'internal', area: 'identity', values: ['ok', 'partial', 'failed'], label: setTo('Last SCIM sync') },
  { id: 'setting:password_policy', kind: 'setting', sensitivity: 'internal', area: 'identity', values: ['standard', 'strict'], label: setTo('Password policy') },
  { id: 'setting:session_timeout_minutes', kind: 'setting', sensitivity: 'internal', area: 'identity', values: [60, 30, 240], label: setTo('Idle timeout', ' min') },
  flag('mfa_required', 'identity', 'MFA required'),

  // Invoicing
  flag('invoice_pdf_v3', 'invoicing', 'Invoice PDF v3'),
  flag('recurring_invoices', 'invoicing', 'Recurring invoices'),
  flag('early_payment_discounts', 'invoicing', 'Early payment discounts'),
  flag('smart_dunning', 'invoicing', 'Smart dunning'),
  { id: 'setting:invoice_number_format', kind: 'setting', sensitivity: 'internal', area: 'invoicing', values: ['INV-{seq}', '{yyyy}-{seq}', '{entity}-{seq}'], label: setTo('Invoice numbers') },
  { id: 'setting:payment_terms_days', kind: 'setting', sensitivity: 'internal', area: 'invoicing', values: [30, 14, 45, 60], label: setTo('Payment terms', ' days') },
  { id: 'setting:late_fee_percent', kind: 'setting', sensitivity: 'internal', area: 'invoicing', values: [0, 1.5, 2], label: setTo('Late fee', ' %') },
  { id: 'permission:clerks_can_void', kind: 'permission', sensitivity: 'internal', area: 'invoicing', values: [false, true], label: onOff('Clerks may void invoices') },
  { id: 'data:invoices.has_credit_notes', kind: 'data_shape', sensitivity: 'internal', area: 'invoicing', values: [false, true], label: (value) => (value === true ? 'Has credit notes' : 'No credit notes') },

  // Currency and tax
  { id: 'setting:default_currency', kind: 'setting', sensitivity: 'public', area: 'currency', values: ['USD', 'EUR', 'GBP', 'SGD', 'JPY'], label: setTo('Default currency') },
  flag('multi_currency', 'currency', 'Multi-currency'),
  { id: 'setting:tax_inclusive_pricing', kind: 'setting', sensitivity: 'internal', area: 'currency', values: [false, true], label: onOff('Tax-inclusive pricing') },
  { id: 'setting:rounding_mode', kind: 'setting', sensitivity: 'internal', area: 'currency', values: ['half_up', 'half_even', 'down'], label: setTo('Rounding') },
  { id: 'job_state:fx_rates_sync', kind: 'job_state', sensitivity: 'internal', area: 'currency', values: ['ok', 'stale', 'failed'], label: setTo('FX rate sync') },

  // Exports and roles
  flag('bulk_export_v2', 'exports', 'Bulk export v2'),
  { id: 'role:auditor', kind: 'role', sensitivity: 'internal', area: 'exports', values: [false, true], label: (value) => (value === true ? 'Auditor role in use' : 'No auditor role') },
  { id: 'role:controller', kind: 'role', sensitivity: 'internal', area: 'exports', values: [false, true], label: (value) => (value === true ? 'Controller role in use' : 'No controller role') },
  { id: 'permission:export_requires_admin', kind: 'permission', sensitivity: 'internal', area: 'exports', values: [false, true], label: onOff('Exports need an admin') },
  { id: 'job_state:nightly_export', kind: 'job_state', sensitivity: 'internal', area: 'exports', values: ['ok', 'skipped', 'failed'], label: setTo('Nightly export') },
  { id: 'data:entities.count', kind: 'data_shape', sensitivity: 'internal', area: 'exports', values: [1, 2, 3], label: (value) => (value === 1 ? 'One legal entity' : `${String(value)} legal entities`) },

  // Integrations (secrets live here)
  { id: 'integration:accounting_sync', kind: 'integration', sensitivity: 'internal', area: 'integrations', values: ['none', 'xero', 'quickbooks', 'netsuite'], label: named('Accounting sync') },
  { id: 'integration:accounting_token', kind: 'integration', sensitivity: 'secret', area: 'integrations', values: ['none', 'acct_live_7Qm2Xv9LpR4sT1wZ', 'acct_live_K3nB8dF6hJ2mQ5rV', 'acct_live_P9cE4gH7jL1nS6tW'], label: (value) => (value === 'none' ? 'No accounting token' : 'Accounting token set'), requires: ['integration:accounting_sync'] },
  { id: 'integration:slack_webhook', kind: 'integration', sensitivity: 'secret', area: 'integrations', values: ['none', 'https://hooks.slack.test/services/T01LDG/B07APR/q8Zr2Lm5Np', 'https://hooks.slack.test/services/T02LDG/B09FIN/w3Xc7Vb1Kd'], label: (value) => (value === 'none' ? 'No Slack alerts' : 'Slack alerts on') },
  { id: 'integration:bank_feed', kind: 'integration', sensitivity: 'internal', area: 'integrations', values: ['none', 'plaid', 'yodlee'], label: named('Bank feed') },
  { id: 'integration:email_provider', kind: 'integration', sensitivity: 'internal', area: 'integrations', values: ['ses', 'sendgrid', 'postmark'], label: setTo('Email provider') },
  flag('webhooks_enabled', 'integrations', 'Outgoing webhooks'),
  flag('vendor_portal', 'integrations', 'Vendor portal'),
  flag('ocr_receipts', 'integrations', 'Receipt OCR'),

  // Jobs
  { id: 'job_state:dunning_run', kind: 'job_state', sensitivity: 'internal', area: 'jobs', values: ['idle', 'running', 'failed_last_run'], label: setTo('Dunning run') },
  { id: 'job_state:search_reindex', kind: 'job_state', sensitivity: 'internal', area: 'jobs', values: ['done', 'pending'], label: setTo('Search reindex') },
  flag('audit_log_streaming', 'jobs', 'Audit log streaming'),

  // Workspace
  flag('new_dashboard', 'workspace', 'New dashboard'),
  flag('dark_mode_default', 'workspace', 'Dark mode by default'),
  { id: 'setting:locale', kind: 'setting', sensitivity: 'public', area: 'workspace', values: ['en-US', 'en-GB', 'de-DE', 'ja-JP', 'fr-FR'], label: setTo('Locale') },
  { id: 'setting:timezone', kind: 'setting', sensitivity: 'public', area: 'workspace', values: ['America/New_York', 'Europe/London', 'Europe/Berlin', 'Asia/Singapore', 'Asia/Tokyo'], label: setTo('Time zone') },
  { id: 'setting:fiscal_year_start', kind: 'setting', sensitivity: 'internal', area: 'workspace', values: ['01', '04', '07', '10'], label: setTo('Fiscal year starts in month') },
  { id: 'setting:date_format', kind: 'setting', sensitivity: 'public', area: 'workspace', values: ['YYYY-MM-DD', 'DD/MM/YYYY', 'MM/DD/YYYY'], label: setTo('Date format') },
  { id: 'plan:seats', kind: 'plan', sensitivity: 'internal', area: 'workspace', values: [25, 10, 50, 100], label: setTo('Seats') },
  { id: 'setting:company_legal_name', kind: 'setting', sensitivity: 'internal', area: 'workspace', values: ['Northwind Freight Ltd', 'Harbor & Pine LLC', 'Kestrel Analytics GmbH', 'Bluefin Retail Pte Ltd', 'Tamarind Studios KK'], label: () => 'Company legal name set' },
  { id: 'setting:billing_contact_email', kind: 'setting', sensitivity: 'pii', area: 'workspace', values: ['ap@northwind-freight.com', 'finance@harborpine.co', 'billing@kestrel-analytics.de', 'accounts@bluefin.sg', 'keiri@tamarind.jp'], label: () => 'Billing contact set' },
  { id: 'setting:support_phone', kind: 'setting', sensitivity: 'pii', area: 'workspace', values: ['+1 415 555 0142', '+44 20 7946 0958', '+49 30 901820', '+65 6123 4567', '+81 3 1234 5678'], label: () => 'Support phone set' },

  // Approvals, added later: last, so the seeded draws for every condition above stay as they were.
  { id: APPROVAL_QUORUM, kind: 'setting', sensitivity: 'internal', area: 'approvals', values: ['all', 'two'], label: (value) => (value === 'two' ? 'Parallel approvals need any two approvers' : 'Parallel approvals need every approver'), requires: [PARALLEL_APPROVALS] },
];

const trigger = (id: string, happened: string, otherwise: string): ConditionDef => ({
  id,
  kind: 'trigger',
  sensitivity: 'public',
  area: 'triggers',
  values: [false, true],
  label: (value) => (value === true ? happened : otherwise),
});

/** The trigger menu. Exported with every state, false unless picked. */
export const TRIGGERS: readonly ConditionDef[] = [
  trigger(APPROVE_DOUBLE_CLICK, 'Approve clicked twice', 'Approve clicked once'),
  trigger(SESSION_EXPIRED, 'Session expired during approval', 'Session stayed active'),
  trigger(APPROVE_FROM_MOBILE, 'Approved from the mobile app', 'Approved from the web app'),
];

export const TRIGGER_IDS: ReadonlySet<string> = new Set(TRIGGERS.map((def) => def.id));
export const TRIGGER_BY_ID: ReadonlyMap<string, ConditionDef> = new Map(TRIGGERS.map((def) => [def.id, def]));

export const CATALOG_BY_ID: ReadonlyMap<string, ConditionDef> = new Map(CATALOG.map((def) => [def.id, def]));

/** Conditions derived from records: a generator sets them by shaping the records, not directly. */
export const DERIVED = new Set([SCIM_DEPROVISIONED_APPROVER, MANUALLY_DEACTIVATED_APPROVER, 'data:invoices.has_credit_notes', ENTITY_COUNT]);
