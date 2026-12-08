import assert from 'node:assert/strict';
import { test } from 'node:test';
import { REMOVED, redactState, tenantPseudonym, type RedactionPolicy } from './redact.ts';
import type { Condition, CustomerState } from './state.ts';
import { cid } from './testing.ts';

const policy: RedactionPolicy = { key: 'k'.repeat(64), recordFields: { users: { name: 'pii', email: 'pii', apiKey: 'secret' } } };

function condition(id: string, sensitivity: Condition['sensitivity'], value: Condition['value'], label = 'set'): Condition {
  return { id: cid(id), kind: 'setting', value, label, sensitivity };
}

const state: CustomerState = {
  tenant: 'acme-corp',
  plan: 'enterprise',
  conditions: [
    condition('setting:billing_email', 'pii', 'ap@acme-corp.com'),
    condition('setting:phone', 'pii', '+1 (415) 555-0142'),
    condition('setting:owner', 'pii', 'Ana Lima'),
    condition('setting:account_number', 'pii', 1234.56),
    condition('integration:token', 'secret', 'tok_live_abc123XYZ'),
    condition('integration:unused_token', 'secret', 'none'),
    condition('integration:leaky', 'secret', 'hunter2-secret', 'Token hunter2-secret configured'),
    condition('setting:currency', 'public', 'JPY', 'Currency: JPY'),
  ],
  records: {
    users: [
      { id: 'u_1', name: 'Ana Lima', email: 'ap@acme-corp.com', apiKey: 'sk_1', role: 'admin' },
      { id: 'u_2', name: 'Bo Chen', email: 'bo@acme-corp.com', apiKey: null, role: 'clerk' },
    ],
    invoices: [{ id: 'inv_1', amountMinor: 1000 }],
  },
};

const value = (s: CustomerState, id: string): unknown => s.conditions.find((c) => c.id === id)?.value;

test('pii keeps its shape: email, phone punctuation, word count, digits and decimals', () => {
  const { state: out } = redactState(state, policy);
  assert.match(String(value(out, 'setting:billing_email')), /^user-[0-9a-f]{8}@example\.test$/);
  const phone = String(value(out, 'setting:phone'));
  assert.equal(phone.replace(/\d/g, '9'), '+9 (999) 999-9999');
  assert.notEqual(phone, '+1 (415) 555-0142');
  assert.equal(String(value(out, 'setting:owner')).split(' ').length, 2);
  assert.match(String(value(out, 'setting:account_number')), /^[1-9]\d{3}\.\d{2}$/);
});

test('the same real value becomes the same fake value, in conditions and records, under one key only', () => {
  const { state: a } = redactState(state, policy);
  const { state: b } = redactState(state, policy);
  assert.deepEqual(a, b, 'deterministic');
  const users = a.records['users'] as readonly { name: string; email: string }[];
  assert.equal(users[0]?.email, value(a, 'setting:billing_email'), 'joins survive redaction');
  assert.equal(users[0]?.name, value(a, 'setting:owner'));
  assert.notEqual(users[0]?.email, users[1]?.email);
  const { state: other } = redactState(state, { ...policy, key: 'z'.repeat(64) });
  assert.notEqual(value(other, 'setting:billing_email'), value(a, 'setting:billing_email'), 'another installation gets other fakes');
});

test('secrets are removed, unset secrets stay, and a label that contains a value is replaced', () => {
  const { state: out, report } = redactState(state, policy);
  assert.equal(value(out, 'integration:token'), REMOVED);
  assert.equal(value(out, 'integration:unused_token'), 'none');
  assert.equal(value(out, 'setting:currency'), 'JPY', 'public values are kept');
  const leaky = out.conditions.find((c) => c.id === 'integration:leaky');
  assert.equal(leaky?.label.includes('hunter2'), false);
  assert.equal(report.labelsReplaced, 1);
  const users = out.records['users'] as readonly { apiKey: unknown; role: string }[];
  assert.equal(users[0]?.apiKey, REMOVED);
  assert.equal(users[1]?.apiKey, null);
  assert.equal(users[0]?.role, 'admin');
  assert.deepEqual(out.records['invoices'], state.records['invoices']);
});

test('the report counts per field and holds no value; the tenant becomes a pseudonym', () => {
  const { state: out, report } = redactState(state, policy);
  assert.equal(out.tenant, tenantPseudonym(policy.key, 'acme-corp'));
  assert.match(out.tenant, /^tn_[0-9a-f]{12}$/);
  assert.equal(report.secretsRemoved, 3);
  assert.equal(report.piiReplaced, 8);
  assert.equal(report.fields['users.email'], 2);
  const serialised = JSON.stringify({ out, report });
  for (const original of ['ap@acme-corp.com', 'Ana Lima', 'tok_live_abc123XYZ', 'hunter2-secret', 'sk_1', '555-0142', 'acme-corp"']) {
    assert.equal(serialised.includes(original), false, `${original} leaked`);
  }
});

test('a short key is refused', () => {
  assert.throws(() => redactState(state, { ...policy, key: 'short' }), /at least/);
});
