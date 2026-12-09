/**
 * Strips personal data from an event before it leaves the store. Two passes: fields that are
 * personal by name, then any string value that looks personal (email, IP, card number), whatever
 * field it sits in. The store's logic never reads these values, so replay is unaffected.
 */
import type { EventValue } from './types.ts';

export const REDACTION_RULESET = 'pii/1';
export const REMOVED = '[removed]';

const PERSONAL_FIELDS = new Set(['email', 'name', 'full_name', 'ip', 'card_number', 'card_last4', 'phone', 'address', 'postcode']);

const PATTERNS: readonly RegExp[] = [
  /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/, // email
  /\b(?:\d{1,3}\.){3}\d{1,3}\b/, // IPv4
  /\b(?:[0-9a-f]{1,4}:){3,7}[0-9a-f]{1,4}\b/i, // IPv6, full form
  /(?:^|[^0-9a-z:])[0-9a-f]{0,4}(?::[0-9a-f]{0,4})*::[0-9a-f]{0,4}(?::[0-9a-f]{1,4})*/i, // IPv6, compressed
  /\b(?:\d[ -]?){12,18}\d\b/, // card-like digit run
];

export function looksPersonal(value: string): boolean {
  return PATTERNS.some((p) => p.test(value));
}

export function redactData(data: Readonly<Record<string, EventValue>>): { data: Record<string, EventValue>; removed: number } {
  const out: Record<string, EventValue> = {};
  let removed = 0;
  for (const [key, value] of Object.entries(data)) {
    if (PERSONAL_FIELDS.has(key.toLowerCase()) || (typeof value === 'string' && looksPersonal(value))) {
      out[key] = REMOVED;
      removed++;
    } else {
      out[key] = value;
    }
  }
  return { data: out, removed };
}
