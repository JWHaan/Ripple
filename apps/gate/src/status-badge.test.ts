import assert from 'node:assert/strict';
import { test } from 'node:test';
import { STATE_LABEL, statusBadge } from './frontend/format.ts';

test('status pill: a cleared record that the live check blocks reads Blocked, not Cleared', () => {
  assert.deepEqual(statusBadge('CLEARED', 'FAILED', null), { label: 'Blocked', tone: 'danger' });
  assert.deepEqual(statusBadge('RISK_ACCEPTED', 'FAILED', 'NO_CAPSULES'), { label: 'Blocked', tone: 'danger' });
  assert.deepEqual(statusBadge('CLEARED', 'FAILED', 'CAPSULES_PASSING'), { label: 'Blocked', tone: 'danger' });
});

test('status pill: a cleared record blocked by a pinned capsule names the capsule state', () => {
  assert.deepEqual(statusBadge('CLEARED', 'FAILED', 'CAPSULE_FAILING'), { label: 'Capsule failing', tone: 'danger' });
  assert.deepEqual(statusBadge('CLEARED', 'FAILED', 'CAPSULE_RUN_PENDING'), { label: 'Waiting for run', tone: 'info' });
});

test('status pill: otherwise it shows the record state, as before', () => {
  assert.deepEqual(statusBadge('CLEARED', 'PASSED', null), STATE_LABEL.CLEARED);
  assert.deepEqual(statusBadge('SIGNOFF_REQUIRED', 'FAILED', null), STATE_LABEL.SIGNOFF_REQUIRED);
  assert.deepEqual(statusBadge('ANALYSIS_PENDING', 'FAILED', 'CAPSULE_FAILING'), STATE_LABEL.ANALYSIS_PENDING);
  assert.deepEqual(statusBadge('NO_SENSITIVE_SURFACE', 'FAILED', 'CAPSULE_FAILING'), { label: 'Capsule failing', tone: 'danger' });
  assert.deepEqual(statusBadge('NO_SENSITIVE_SURFACE', 'INELIGIBLE', 'NO_CAPSULES'), STATE_LABEL.NO_SENSITIVE_SURFACE);
});
