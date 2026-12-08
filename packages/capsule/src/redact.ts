/**
 * Redaction: what a customer state becomes before anything is stored, shown or rerun.
 *
 *   secret  values are removed. An unset value (null, '', 'none', 'off', false) stays, so "a token is
 *           set" and "no token" still differ; every set secret becomes the same `[removed]`.
 *   pii     values are replaced with fake values of the same shape, derived by HMAC from the value
 *           under the installation's key: the same real value always becomes the same fake one
 *           within an installation, in conditions and records alike, so joins still work. An email
 *           stays an email at example.test, a phone number keeps its punctuation and length, a name
 *           keeps its number of words, a number keeps its digits and decimals.
 *   tenant  ids become `tn_` pseudonyms.
 *
 * Labels are the adapter's plain words and are kept, unless a secret or pii label contains the
 * value itself. The report counts what was changed, per field, and never holds a value.
 */
import { createHmac } from 'node:crypto';
import { MIN_SECRET_LENGTH } from '@ripple/contracts';
import type { Condition, CustomerState, JsonValue } from './state.ts';

export interface RedactionPolicy {
  /** Installation secret for the pseudonyms; at least MIN_SECRET_LENGTH characters. */
  readonly key: string;
  /** Sensitive record fields by collection, as the adapter declares them. */
  readonly recordFields: { readonly [collection: string]: { readonly [field: string]: 'secret' | 'pii' } };
}

export interface RedactionReport {
  readonly secretsRemoved: number;
  readonly piiReplaced: number;
  readonly labelsReplaced: number;
  /** Values changed, by `condition:<id>` or `<collection>.<field>`. */
  readonly fields: { readonly [field: string]: number };
}

export interface Redacted {
  readonly state: CustomerState;
  readonly report: RedactionReport;
}

export const REMOVED = '[removed]';
const UNSET: ReadonlySet<JsonValue> = new Set<JsonValue>([null, '', 'none', 'off', false]);

const FAKE_WORDS = [
  'Avery', 'Brook', 'Cedar', 'Dune', 'Ember', 'Fable', 'Garnet', 'Harbor', 'Indigo', 'Juniper', 'Kite', 'Lumen',
  'Moss', 'Nova', 'Onyx', 'Pike', 'Quarry', 'Reed', 'Sable', 'Thorn', 'Umber', 'Vale', 'Wren', 'Yarrow',
  'Zephyr', 'Alder', 'Briar', 'Cove', 'Delta', 'Fern', 'Glen', 'Heath',
];

function assertUsableKey(key: string): void {
  if (key.length < MIN_SECRET_LENGTH) throw new Error(`redaction key must be at least ${MIN_SECRET_LENGTH} characters`);
}

function digest(key: string, purpose: string, value: string): Buffer {
  return createHmac('sha256', key).update(`reprobase/${purpose}/v1\n${value}`, 'utf8').digest();
}

/** Stable pseudonym for a tenant id. */
export function tenantPseudonym(key: string, tenant: string): string {
  assertUsableKey(key);
  return `tn_${digest(key, 'tenant', tenant).toString('hex').slice(0, 12)}`;
}

/** An endless stream of bytes derived from one value, for shape-preserving replacements. */
function byteStream(key: string, value: string): () => number {
  let block = 0;
  let bytes = digest(key, 'pii', value);
  let offset = 0;
  return () => {
    if (offset === bytes.length) {
      block += 1;
      bytes = digest(key, 'pii', `${value}\n${block}`);
      offset = 0;
    }
    return bytes[offset++] ?? 0;
  };
}

const EMAIL = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;
const PHONE = /^\+?[\d\s().-]+$/;
const WORDS = /^[\p{L}][\p{L}'.-]*(?: [\p{L}][\p{L}'.-]*)*$/u;

function fakeString(key: string, value: string): string {
  const next = byteStream(key, value);
  const hex = (length: number): string => Array.from({ length }, () => (next() % 16).toString(16)).join('');
  if (EMAIL.test(value)) return `user-${hex(8)}@example.test`;
  if (PHONE.test(value) && (value.match(/\d/g)?.length ?? 0) >= 6) return value.replace(/\d/g, () => String(next() % 10));
  if (WORDS.test(value)) return value.split(' ').map(() => FAKE_WORDS[next() % FAKE_WORDS.length] ?? 'Avery').join(' ');
  return `pii-${hex(Math.min(Math.max(value.length, 8), 24))}`;
}

function fakeNumber(key: string, value: number): number {
  const next = byteStream(key, String(value));
  const [whole = '0', fraction = ''] = Math.abs(value).toString().split('.');
  const digits = (count: number, leading: boolean): string =>
    Array.from({ length: count }, (_, index) => String(leading && index === 0 && count > 1 ? 1 + (next() % 9) : next() % 10)).join('');
  const fake = Number(`${digits(whole.length, true)}${fraction === '' ? '' : `.${digits(fraction.length, false)}`}`);
  return value < 0 ? -fake : fake;
}

function fakeValue(key: string, value: JsonValue): JsonValue {
  if (typeof value === 'string') return fakeString(key, value);
  if (typeof value === 'number') return fakeNumber(key, value);
  if (Array.isArray(value)) return value.map((entry: JsonValue) => fakeValue(key, entry));
  if (typeof value === 'object' && value !== null) {
    return Object.fromEntries(Object.entries(value).map(([field, entry]) => [field, fakeValue(key, entry)]));
  }
  return value;
}

/** `Array.isArray` does not narrow readonly arrays away, so objects are told apart here. */
function isJsonObject(value: JsonValue): value is { readonly [field: string]: JsonValue } {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Every string inside a value, for the label check. */
function strings(value: JsonValue): string[] {
  if (typeof value === 'string') return [value];
  if (typeof value === 'number') return [String(value)];
  if (Array.isArray(value)) return value.flatMap((entry: JsonValue) => strings(entry));
  if (typeof value === 'object' && value !== null) return Object.values(value).flatMap((entry) => strings(entry));
  return [];
}

export function redactState(state: CustomerState, policy: RedactionPolicy): Redacted {
  assertUsableKey(policy.key);
  const fields: Record<string, number> = {};
  let secretsRemoved = 0;
  let piiReplaced = 0;
  let labelsReplaced = 0;
  const count = (field: string): void => {
    fields[field] = (fields[field] ?? 0) + 1;
  };

  const conditions = state.conditions.map((condition): Condition => {
    if (condition.sensitivity !== 'secret' && condition.sensitivity !== 'pii') return condition;
    const leaksValue = strings(condition.value).some((text) => text.length >= 3 && condition.label.includes(text));
    const label = leaksValue ? `${condition.kind} ${condition.id.slice(condition.id.indexOf(':') + 1)} (redacted)` : condition.label;
    if (leaksValue) labelsReplaced += 1;
    if (condition.sensitivity === 'secret') {
      if (UNSET.has(condition.value)) return { ...condition, label };
      secretsRemoved += 1;
      count(`condition:${condition.id}`);
      return { ...condition, value: REMOVED, label };
    }
    piiReplaced += 1;
    count(`condition:${condition.id}`);
    return { ...condition, value: fakeValue(policy.key, condition.value), label };
  });

  const records: Record<string, readonly JsonValue[]> = {};
  for (const [collection, rows] of Object.entries(state.records)) {
    const sensitive = policy.recordFields[collection];
    if (sensitive === undefined) {
      records[collection] = rows;
      continue;
    }
    records[collection] = rows.map((row: JsonValue): JsonValue => {
      if (!isJsonObject(row)) return row;
      const copy: Record<string, JsonValue> = { ...row };
      for (const [field, sensitivity] of Object.entries(sensitive)) {
        const value = copy[field];
        if (value === undefined) continue;
        if (sensitivity === 'secret') {
          if (UNSET.has(value)) continue;
          copy[field] = REMOVED;
          secretsRemoved += 1;
        } else {
          copy[field] = fakeValue(policy.key, value);
          piiReplaced += 1;
        }
        count(`${collection}.${field}`);
      }
      return copy;
    });
  }

  return {
    state: { tenant: tenantPseudonym(policy.key, state.tenant), plan: state.plan, conditions, records },
    report: { secretsRemoved, piiReplaced, labelsReplaced, fields },
  };
}
