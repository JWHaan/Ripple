import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseCustomerState } from './state.ts';

const condition = (id: string, extra: Record<string, unknown> = {}) => ({ id, kind: 'flag', value: true, label: 'x', sensitivity: 'public', ...extra });
const state = (conditions: unknown[]) => ({ tenant: 't', plan: 'p', conditions, records: { things: [{ id: 1 }] } });

test('parseCustomerState accepts a well-formed export and normalises -0, which JSON cannot carry', () => {
  const decoded = parseCustomerState(state([condition('flag:a', { value: -0 }), condition('flag:b', { requires: ['flag:a'] })]));
  assert.equal(decoded.ok, true);
  if (!decoded.ok) return;
  assert.equal(Object.is(decoded.value.conditions[0]?.value, -0), false);
  assert.deepEqual(JSON.parse(JSON.stringify(decoded.value)), decoded.value);
  assert.equal('requires' in (decoded.value.conditions[0] ?? {}), false, 'no requires: undefined');
});

test('parseCustomerState refuses duplicates, dangling requirements, bad ids, unknown fields and non-finite numbers', () => {
  const refused = [
    state([condition('flag:a'), condition('flag:a')]),
    state([condition('flag:a', { requires: ['flag:missing'] })]),
    state([condition('Flag A')]),
    state([condition('flag:a', { extra: 1 })]),
    state([condition('flag:a', { value: Number.NaN })]),
    state([condition('flag:a', { kind: 'feature' })]),
    { ...state([]), extra: true },
  ];
  for (const raw of refused) assert.equal(parseCustomerState(raw).ok, false, JSON.stringify(raw));
});
