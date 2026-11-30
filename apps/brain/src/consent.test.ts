import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  BRAIN_ROUTES,
  attestationHolds,
  decodeJson,
  analyzeRequestSchema,
  factsOf,
  parseCommitSha,
  signRequest,
  type AnalyzeRequest,
  type CompleteVerdict,
  type JiraIssueKey,
  type PullRequestDescriptor,
} from '@ripple/contracts';
import { fixtureText } from '@ripple/contracts/fixtures';
import { auditHolds } from './audit.ts';
import { approveConsent, consentView, openConsentTasks } from './consent.ts';
import { handleBrainRequest } from './router.ts';
import { AUTHOR, APP_LEAD, MIA, MO, TEST_KEY, brainHarness, type BrainHarness } from './testing/fakes.ts';
import { runAnalysisJob } from './worker.ts';

const NEW_SHA = 'b'.repeat(40);

function analyzeRequest(change: (request: AnalyzeRequest) => AnalyzeRequest = (r) => r): AnalyzeRequest {
  const decoded = decodeJson(analyzeRequestSchema, fixtureText('analyze-request'));
  assert.ok(decoded.ok);
  return change(decoded.value);
}

const atSha = (sha: string) => (request: AnalyzeRequest): AnalyzeRequest => ({ ...request, key: { ...request.key, headSha: parseCommitSha(sha) ?? request.key.headSha } });

/** Sends the analyze request as Gate would, then runs the consumer. */
async function analyse(h: BrainHarness, request = analyzeRequest()): Promise<CompleteVerdict> {
  const body = JSON.stringify(request);
  const headers = signRequest({ method: 'POST', path: BRAIN_ROUTES.analyze, body }, TEST_KEY, h.clock.now.getTime());
  await handleBrainRequest(h.deps, { method: 'POST', userPath: BRAIN_ROUTES.analyze, headers, body });
  const outcome = await runAnalysisJob(h.deps, request.key);
  assert.ok(outcome.kind === 'DONE' && outcome.verdict.status === 'COMPLETE');
  return outcome.verdict;
}

/** The consent task for a space, as Brain recorded it. */
function issueFor(h: BrainHarness, spaceKey: string): JiraIssueKey {
  const entry = [...h.store.consents.values()].find((record) => record.spaceKey === spaceKey);
  assert.ok(entry, `consent task for ${spaceKey}`);
  return entry.issueKey;
}

const pr = (request: AnalyzeRequest): PullRequestDescriptor => request.pullRequest;

// --- creating, reusing and repointing ----------------------------------------

test('consent tasks: one per required space, in that space, assigned to its lead', async () => {
  const h = brainHarness();
  await analyse(h);
  assert.deepEqual(h.consentTasks.created.map((issue) => issue.fields.project.key), ['MPLAT', 'MOB']);
  assert.deepEqual(
    h.consentTasks.created.map((issue) => issue.fields.assignee?.id),
    [MO.accountId, APP_LEAD.accountId],
  );
  assert.ok(h.consentTasks.created.every((issue) => issue.fields.labels.includes('ripple-consent')));
});

test('consent tasks: one per (PR, space) across commits, and each task is repointed to the newest head', async () => {
  const h = brainHarness();
  const first = analyzeRequest();
  await analyse(h, first);
  const mpPlat = issueFor(h, 'MPLAT');

  h.clock.now = new Date(h.clock.now.getTime() + 3600_000);
  await analyse(h, analyzeRequest(atSha(NEW_SHA)));
  assert.equal(h.consentTasks.created.length, 2, 'no second task for the same space');
  assert.equal(issueFor(h, 'MPLAT'), mpPlat);
  assert.equal(h.store.consents.get(mpPlat)?.key.headSha, NEW_SHA);
});

test('consent tasks: a late job for an older commit cannot repoint a task to it', async () => {
  const h = brainHarness();
  const oldVerdict = await analyse(h, analyzeRequest());
  h.clock.now = new Date(h.clock.now.getTime() + 3600_000);
  await analyse(h, analyzeRequest(atSha(NEW_SHA)));
  const issue = issueFor(h, 'MPLAT');
  await openConsentTasks(h.deps, oldVerdict.key, oldVerdict, pr(analyzeRequest()));
  assert.equal(h.store.consents.get(issue)?.key.headSha, NEW_SHA);
});

test('consent tasks: an unassignable lead is retried unassigned, and the task still exists', async () => {
  const h = brainHarness();
  h.consentTasks.unassignable = true;
  await analyse(h);
  assert.equal(h.consentTasks.created.length, 2);
  assert.ok(h.consentTasks.created.every((issue) => issue.fields.assignee === undefined));
});

test('consent tasks: a failure to open them never changes the verdict or the push to Gate', async () => {
  const baseline = brainHarness();
  const expected = await analyse(baseline);

  const h = brainHarness();
  h.consentTasks.failure = { kind: 'FAILED', message: 'HTTP 503' };
  const verdict = await analyse(h);
  assert.deepEqual(verdict.signoffRequirements, expected.signoffRequirements);
  assert.deepEqual(verdict.impacted, expected.impacted);
  assert.equal(h.consentTasks.created.length, 0);
  assert.equal(h.gate.pushed.length, 1, 'the verdict still reached Gate');
  assert.deepEqual(h.gate.pushed[0]?.status, 'COMPLETE');
});

// --- the panel ------------------------------------------------------------------

test('panel: the lead of a required space sees the change, its progress, and may approve', async () => {
  const h = brainHarness();
  await analyse(h);
  const issue = issueFor(h, 'MPLAT');
  const view = await consentView(h.deps, issue, MO.accountId);
  assert.ok(view.status === 'READY');
  assert.deepEqual([view.spaceKey, view.headSha, view.blockedReason, view.stale], ['MPLAT', h.store.consents.get(issue)?.key.headSha, null, false]);
  assert.deepEqual(view.signoffs.map((s) => [s.spaceKey, s.needed, s.verifiable]), [['MPLAT', 1, true], ['MOB', 1, true]]);
  assert.equal(view.pullRequest.author, 'Unknown author', 'this analysis carries no author name');
});

test('panel: not a Ripple task, a missing analysis and an unreadable Gate are each said plainly', async () => {
  const h = brainHarness();
  assert.deepEqual(await consentView(h.deps, null, MO.accountId), { status: 'NOT_A_TASK' });
  assert.deepEqual(await consentView(h.deps, 'PLAT-99' as JiraIssueKey, MO.accountId), { status: 'NOT_A_TASK' });

  await analyse(h);
  const issue = issueFor(h, 'MPLAT');
  h.gate.statusReply = () => ({ ok: false, error: { kind: 'UNREACHABLE', message: 'ECONNRESET' } });
  assert.equal((await consentView(h.deps, issue, MO.accountId)).status, 'UNAVAILABLE');
});

test('panel: the author sees why they cannot approve, and a superseded commit is marked stale', async () => {
  const h = brainHarness();
  await analyse(h);
  const issue = issueFor(h, 'MPLAT');
  const author = await consentView(h.deps, issue, AUTHOR.accountId);
  assert.ok(author.status === 'READY' && author.blockedReason?.includes('wrote part of this change'));

  h.gate.statusReply = (request) => ({ ok: true, value: { v: 'v1', key: request.key, current: false, state: 'SIGNOFF_REQUIRED', signed: [] } });
  const stale = await consentView(h.deps, issue, MO.accountId);
  assert.ok(stale.status === 'READY' && stale.stale && stale.blockedReason?.includes('newer commit'));
});

// --- approving ------------------------------------------------------------------

test('approve: on the commit the task shows, it is recorded at Gate as an attested sign-off and sealed', async () => {
  const h = brainHarness();
  const verdict = await analyse(h);
  const issue = issueFor(h, 'MPLAT');
  const result = await approveConsent(h.deps, issue, MO.accountId, verdict.key.headSha);
  assert.equal(result.ok, true, result.message);
  const [decision] = h.gate.decisions;
  assert.ok(decision?.type === 'SIGNOFF' && decision.spaceKey === 'MPLAT' && decision.signer.accountId === MO.accountId);
  const { attestation, ...body } = decision;
  assert.equal(attestationHolds(factsOf(body), attestation, [TEST_KEY]), true);
  assert.ok(h.store.audit.some((event) => event.kind === 'CONSENT_APPROVED' && auditHolds(event, TEST_KEY)));
});

test('approve: a commit the task no longer shows is refused and nothing reaches Gate', async () => {
  const h = brainHarness();
  const old = await analyse(h);
  h.clock.now = new Date(h.clock.now.getTime() + 3600_000);
  await analyse(h, analyzeRequest(atSha(NEW_SHA)));
  const issue = issueFor(h, 'MPLAT');
  const result = await approveConsent(h.deps, issue, MO.accountId, old.key.headSha);
  assert.equal(result.ok, false);
  assert.match(result.message, /newer commit/);
  assert.equal(h.gate.decisions.length, 0);
  assert.ok(h.store.audit.some((event) => event.kind === 'CONSENT_REFUSED' && event.detail.reason === 'STALE_HEAD'));
});

test('approve: the author, and anyone not on the roster, cannot approve through the task either', async () => {
  const h = brainHarness();
  const verdict = await analyse(h);
  const issue = issueFor(h, 'MPLAT');
  assert.equal((await approveConsent(h.deps, issue, AUTHOR.accountId, verdict.key.headSha)).ok, false);
  assert.equal((await approveConsent(h.deps, issue, APP_LEAD.accountId, verdict.key.headSha)).ok, false, 'not on the MPLAT roster');
  assert.equal((await approveConsent(h.deps, null, MO.accountId, verdict.key.headSha)).ok, false);
  assert.equal(h.gate.decisions.length, 0);
});

test('approve: the sign-off goes to Gate with the roster name, never the name the caller gave', async () => {
  const h = brainHarness();
  const verdict = await analyse(h);
  const result = await approveConsent(h.deps, issueFor(h, 'MPLAT'), MIA.accountId, verdict.key.headSha);
  assert.equal(result.ok, true);
  const [decision] = h.gate.decisions;
  assert.ok(decision?.type === 'SIGNOFF' && decision.signer.displayName === MIA.displayName);
});
