import assert from 'node:assert/strict';
import { test } from 'node:test';
import { failureFromError, inAppFrames, normaliseMessage, signatureOf } from './signature.ts';

test('normaliseMessage strips what varies between runs of one bug', () => {
  assert.equal(normaliseMessage('Invoice inv_1042 for 1,250,000 JPY not found'), 'Invoice <id> for <n> JPY not found');
  assert.equal(normaliseMessage('user 3f2b1c4d-1111-4222-8333-444455556666 at 2026-12-08T10:11:12.123Z'), 'user <uuid> at <time>');
  assert.equal(normaliseMessage('No seat for ana.lima@example.test'), 'No seat for <email>');
  assert.equal(normaliseMessage('commit deadbeefcafe0123 missing'), 'commit <hex> missing');
  assert.equal(normaliseMessage("Cannot read properties of undefined (reading 'active')"), "Cannot read properties of undefined (reading 'active')");
});

test('inAppFrames keeps named application frames and drops built-ins, internals and dependencies', () => {
  const stack = [
    "TypeError: Cannot read properties of undefined (reading 'active')",
    '    at file:///repo/packages/demo-saas/src/approvals.ts:88:41',
    '    at Array.filter (<anonymous>)',
    '    at legacyChainApprovers (file:///repo/packages/demo-saas/src/approvals.ts:88:10)',
    '    at Object.approveInvoice (file:///repo/packages/demo-saas/src/approvals.ts:120:3)',
    '    at async runScenario (/var/task/index.js:1:2)',
    '    at process.processTicksAndRejections (node:internal/process/task_queues:105:5)',
    '    at zodParse (/var/task/node_modules/zod/index.js:3:4)',
  ].join('\n');
  assert.deepEqual(inAppFrames(stack), ['legacyChainApprovers', 'approveInvoice', 'runScenario']);
});

test('the same bug with different data has one signature; different bugs have different ones', () => {
  const a = signatureOf({ errorClass: 'TypeError', message: 'No approver u_7 for inv_1', frames: ['legacyChainApprovers', 'approveInvoice'] });
  const b = signatureOf({ errorClass: 'TypeError', message: 'No approver u_19 for inv_88', frames: ['legacyChainApprovers'] });
  assert.equal(a.hash, b.hash);
  assert.match(a.hash, /^[0-9a-f]{64}$/);
  const otherFrame = signatureOf({ errorClass: 'TypeError', message: 'No approver u_7 for inv_1', frames: ['policyChainApprovers'] });
  const otherClass = signatureOf({ errorClass: 'RangeError', message: 'No approver u_7 for inv_1', frames: ['legacyChainApprovers'] });
  const otherMessage = signatureOf({ errorClass: 'TypeError', message: 'Approver u_7 is not next', frames: ['legacyChainApprovers'] });
  assert.equal(new Set([a.hash, otherFrame.hash, otherClass.hash, otherMessage.hash]).size, 4);
});

test('failureFromError keeps class, message and frames, never the raw stack', () => {
  function namedThrower(): never {
    throw new RangeError('bad 42');
  }
  let failure;
  try {
    namedThrower();
  } catch (cause) {
    failure = failureFromError(cause);
  }
  assert.ok(failure);
  assert.equal(failure.errorClass, 'RangeError');
  assert.equal(failure.frames[0], 'namedThrower');
  assert.equal(JSON.stringify(failure).includes('file:'), false);
  assert.deepEqual(failureFromError('oops'), { errorClass: 'NonErrorThrown', message: 'oops', frames: [] });
});
