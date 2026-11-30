/**
 * Wire-contract test across both apps: Gate's real client code talks to Brain's real
 * router and vice versa, over an in-memory transport that carries only what HTTP would
 * (URL, headers, body). Everything else — storage, Bitbucket, Compass, the model — is faked.
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  BRAIN_ROUTES,
  GATE_ROUTES,
  acceptRiskResponseSchema,
  pairProofResponseSchema,
  statusResponseSchema,
  analysisKeyString,
  verdictAttested,
  attest,
  attestVerdict,
  factsOf,
  signRequest,
  analyzeResponseSchema,
  decisionPushResponseSchema,
  signoffResponseSchema,
  signedCall,
  verdictPushResponseSchema,
  type HttpPost,
  type SigningKey,
  type WebTriggerRequestShape,
  type WebTriggerResponseShape,
} from '@ripple/contracts';
import { handleBrainRequest } from '../apps/brain/src/router.ts';
import { approveConsent, consentView } from '../apps/brain/src/consent.ts';
import { saveSettingsFromAdmin } from '../apps/brain/src/admin.ts';
import { handleIssueUpdated } from '../apps/brain/src/override.ts';
import { generateCode, unpair } from '../apps/brain/src/pairing.ts';
import type { GateClient } from '../apps/brain/src/ports.ts';
import { depsFor, newNonce, pairGate } from '../apps/gate/src/pairing.ts';
import { AUTHOR, MIA, MO, brainHarness, person } from '../apps/brain/src/testing/fakes.ts';
import { runAnalysisJob } from '../apps/brain/src/worker.ts';
import { requestAcceptRisk, requestSignoff } from '../apps/gate/src/actions.ts';
import { evaluateMergeCheck } from '../apps/gate/src/merge-check.ts';
import { handlePullRequestEvent } from '../apps/gate/src/pr-hook.ts';
import { acceptRisk, getPanelView, panelContextFrom, submitSignoff, type PanelContext } from '../apps/gate/src/panel.ts';
import { handleGateRequest } from '../apps/gate/src/router.ts';
import { RIPPLE_YML, SHA_A, SHA_B, TEST_PR, TOKEN_DIFF, TYPO_DIFF, gateHarness } from '../apps/gate/src/testing/fakes.ts';
import type { MergeCheckEvent, PullRequestEvent } from '../apps/gate/src/types.ts';

const GATE_URL = 'https://gate-install.webtrigger.atlassian.app/public/gate-id';
const BRAIN_URL = 'https://brain-install.webtrigger.atlassian.app/public/brain-id';
const SHARED: SigningKey = { id: '2026-11', secret: 'shared-secret-'.repeat(4) };

type Router = (request: WebTriggerRequestShape) => Promise<WebTriggerResponseShape>;

/** Delivers a POST to whichever app owns the URL, the way Forge would. */
function transport(routers: Record<string, Router>, log: string[]): HttpPost {
  return async (url, init) => {
    const base = Object.keys(routers).find((candidate) => url.startsWith(candidate));
    assert.ok(base, `egress to unexpected host: ${url}`);
    const userPath = url.slice(base.length);
    const headers = Object.fromEntries(Object.entries(init.headers).map(([name, value]) => [name, [value]]));
    const response = await routers[base]!({ method: init.method, userPath, headers, body: init.body });
    log.push(`POST ${userPath} -> ${response.statusCode}`);
    return { status: response.statusCode, text: async () => response.body };
  };
}

function wire(gateKey: SigningKey = SHARED, brainKey: SigningKey = SHARED) {
  const log: string[] = [];
  const routers: Record<string, Router> = {};
  const post = transport(routers, log);
  const brain = brainHarness();
  const send = { ...gateClientOver(post, GATE_URL, brainKey, () => gate.clock.now.getTime()) };
  const gate = gateHarness({
    analyze: (request) => signedCall(post, BRAIN_URL, BRAIN_ROUTES.analyze, request, analyzeResponseSchema, gateKey, gate.clock.now.getTime()),
    signoff: (request) => signedCall(post, BRAIN_URL, BRAIN_ROUTES.signoff, request, signoffResponseSchema, gateKey, gate.clock.now.getTime()),
    acceptRisk: (request) => signedCall(post, BRAIN_URL, BRAIN_ROUTES.acceptRisk, request, acceptRiskResponseSchema, gateKey, gate.clock.now.getTime()),
  });
  const gateDeps = { ...gate.deps, verifyKeys: [gateKey], signingKey: gateKey };
  const brainDeps = { ...brain.deps, gate: send, verifyKeys: [brainKey], signingKey: brainKey, now: gate.deps.now };
  routers[GATE_URL] = (request) => handleGateRequest(gateDeps, request);
  routers[BRAIN_URL] = (request) => handleBrainRequest(brainDeps, request);
  return { gate, brain, gateDeps, brainDeps, log };
}

/** The same calls apps/brain/src/forge/gate-client.ts makes, over the in-memory transport. */
function gateClientOver(post: HttpPost, url: string, key: SigningKey, now: () => number): GateClient {
  return {
    pushVerdict: (verdict) => signedCall(post, url, GATE_ROUTES.verdict, { v: 'v1', verdict }, verdictPushResponseSchema, key, now()),
    pushDecision: (decision) => signedCall(post, url, GATE_ROUTES.decision, { v: 'v1', decision }, decisionPushResponseSchema, key, now()),
    status: (request) => signedCall(post, url, GATE_ROUTES.status, request, statusResponseSchema, key, now()),
    ping: (request) => signedCall(post, url, GATE_ROUTES.ping, request, pairProofResponseSchema, key, now()),
    unpair: (request) => signedCall(post, url, GATE_ROUTES.unpair, request, pairProofResponseSchema, key, now()),
  };
}

const wrapped = { workspace: { uuid: `{${TEST_PR.workspaceUuid}}` }, repository: { uuid: `{${TEST_PR.repoUuid}}` } };
const prEvent = { ...wrapped, eventType: 'avi:bitbucket:created:pullrequest', pullrequest: { id: TEST_PR.prId } } as unknown as PullRequestEvent;
const checkEvent: MergeCheckEvent = { ...wrapped, pullrequest: { id: TEST_PR.prId }, trigger: { type: 'on-merge' } };

test('end to end: PR opened -> analyze -> queue -> blast radius -> signed verdict -> merge blocked on sign-off', async () => {
  const { gate, brain, gateDeps, brainDeps, log } = wire();
  gate.bitbucket.diff = TOKEN_DIFF;
  gate.bitbucket.files.set('ripple.yml', RIPPLE_YML);

  await handlePullRequestEvent(gateDeps, prEvent);
  assert.deepEqual(log, ['POST /v1/analyze -> 202']);
  assert.equal((await evaluateMergeCheck(gateDeps, checkEvent)).state, 'ANALYSIS_PENDING');

  const [job] = brain.queue.jobs;
  assert.ok(job);
  assert.equal(job.headSha, SHA_A);
  const outcome = await runAnalysisJob(brainDeps, job);
  assert.ok(outcome.kind === 'DONE' && outcome.pushed);
  assert.deepEqual(log, ['POST /v1/analyze -> 202', 'POST /v1/verdict -> 200']);

  const record = await gate.store.getRecord({ ...TEST_PR, headSha: SHA_A });
  assert.ok(record?.state === 'SIGNOFF_REQUIRED');
  const { attestation: _attestation, ...stored } = record.verdict;
  assert.deepEqual(stored, outcome.verdict, 'Gate stored exactly what Brain produced');
  assert.ok(verdictAttested(record.verdict, [SHARED]));
  assert.deepEqual(
    record.verdict.signoffRequirements.map((r) => [r.spaceKey, r.ownership.source, r.roster.status]),
    [['MPLAT', 'SPACE_TEAM', 'VERIFIED'], ['MOB', 'LEAD_TEAM', 'VERIFIED']],
  );

  const check = await evaluateMergeCheck(gateDeps, checkEvent);
  assert.deepEqual([check.status, check.state], ['FAILED', 'SIGNOFF_REQUIRED']);
  assert.deepEqual(log.length, 2, 'the merge check made no call to Brain');
});

test('end to end: a typo fix never crosses the app boundary', async () => {
  const { gate, gateDeps, log } = wire();
  gate.bitbucket.diff = TYPO_DIFF;
  await handlePullRequestEvent(gateDeps, prEvent);
  assert.equal((await evaluateMergeCheck(gateDeps, checkEvent)).status, 'INELIGIBLE');
  assert.deepEqual(log, []);
});

test('end to end: mismatched secrets are rejected in both directions and the gate stays closed', async () => {
  const { gate, gateDeps, log } = wire(SHARED, { id: '2026-11', secret: 'a-different-secret-'.repeat(3) });
  gate.bitbucket.diff = TOKEN_DIFF;
  gate.bitbucket.files.set('ripple.yml', RIPPLE_YML);
  await handlePullRequestEvent(gateDeps, prEvent);
  assert.deepEqual(log, ['POST /v1/analyze -> 401']);
  const check = await evaluateMergeCheck(gateDeps, checkEvent);
  assert.deepEqual([check.status, check.state], ['FAILED', 'ANALYSIS_FAILED']);
  assert.match(check.message, /BRAIN_REJECTED/);
});

async function blockedLoop() {
  const wired = wire();
  wired.gate.bitbucket.diff = TOKEN_DIFF;
  wired.gate.bitbucket.files.set('ripple.yml', RIPPLE_YML);
  wired.gate.bitbucket.authorAccountId = AUTHOR.accountId;
  await handlePullRequestEvent(wired.gateDeps, prEvent);
  const [job] = wired.brain.queue.jobs;
  assert.ok(job);
  await runAnalysisJob(wired.brainDeps, job);
  wired.log.length = 0;
  return { ...wired, key: job };
}

test('end to end: stakeholders sign off space by space; the author cannot; the gate clears on the last one', async () => {
  const { gate, gateDeps, log, key } = await blockedLoop();
  const mplat = gate.store.records.values().next().value;
  assert.ok(mplat?.state === 'SIGNOFF_REQUIRED');
  const [first, second] = mplat.verdict.signoffRequirements;
  assert.ok(first && second && second.roster.status === 'VERIFIED');

  const self = await requestSignoff(gateDeps, key, first.spaceKey, AUTHOR);
  assert.deepEqual(self.ok && self.value, { v: 'v1', key, outcome: 'REJECTED', reason: 'AUTHOR_CANNOT_SIGN' });
  assert.deepEqual(log, ['POST /v1/signoff -> 200'], 'a refused sign-off never reaches Gate storage');

  const one = await requestSignoff(gateDeps, key, first.spaceKey, MIA);
  assert.deepEqual(one.ok && one.value.outcome === 'RECORDED' && one.value.gateState, 'SIGNOFF_REQUIRED');
  assert.equal((await evaluateMergeCheck(gateDeps, checkEvent)).status, 'FAILED');
  const two = await requestSignoff(gateDeps, key, second.spaceKey, second.roster.members[0]);
  assert.deepEqual(two.ok && two.value.outcome === 'RECORDED' && two.value.gateState, 'CLEARED');
  assert.equal((await evaluateMergeCheck(gateDeps, checkEvent)).status, 'PASSED');
  assert.deepEqual(log.slice(1), ['POST /v1/decision -> 200', 'POST /v1/signoff -> 200', 'POST /v1/decision -> 200', 'POST /v1/signoff -> 200']);
  void MO;
});

const OFFICER = person('712020:risk-officer', 'Ro Officer');
const moved = (issueKey: string, by: string) => ({ issue: { key: issueKey }, atlassianId: by, changelog: { items: [{ field: 'status', toString: 'Risk Accepted' }] } });
const WHY = 'Hotfix for a production incident; consumers notified.';

test('end to end: the author only requests an override; a risk officer releases the gate, and the next push revokes it', async () => {
  const { gate, brain, brainDeps, gateDeps, key } = await blockedLoop();
  brain.tickets.names.set(OFFICER.accountId, OFFICER.displayName);
  const saved = await saveSettingsFromAdmin(brainDeps, async () => true, { riskProjectKey: 'RISK', issueType: 'Task', overrideStatus: 'Risk Accepted', riskOfficers: [OFFICER.accountId] });
  assert.ok(saved.ok);
  assert.ok(brain.store.audit.some((event) => event.kind === 'SETTINGS_CHANGED'), 'appointing an officer is on the record');

  const refused = await requestAcceptRisk(gateDeps, key, MIA, WHY, '2026-12-10');
  assert.deepEqual(refused.ok && refused.value.outcome === 'REJECTED' && refused.value.reason, 'NOT_AUTHORIZED');
  const asked = await requestAcceptRisk(gateDeps, key, AUTHOR, WHY, '2026-12-10');
  assert.ok(asked.ok && asked.value.outcome === 'RECORDED');
  assert.equal((await evaluateMergeCheck(gateDeps, checkEvent)).status, 'FAILED', 'a request releases nothing');
  await handleIssueUpdated(brainDeps, moved('RISK-1', AUTHOR.accountId));
  assert.equal((await evaluateMergeCheck(gateDeps, checkEvent)).status, 'FAILED', 'the author moving the ticket releases nothing');

  await handleIssueUpdated(brainDeps, moved('RISK-1', OFFICER.accountId));
  const check = await evaluateMergeCheck(gateDeps, checkEvent);
  assert.deepEqual([check.status, check.state], ['PASSED', 'RISK_ACCEPTED']);
  assert.match(check.message, /Ro Officer.*RISK-1/);

  gate.bitbucket.headSha = SHA_B;
  assert.equal((await evaluateMergeCheck(gateDeps, checkEvent)).status, 'FAILED');
  await handleIssueUpdated(brainDeps, moved('RISK-1', OFFICER.accountId));
  assert.equal((await evaluateMergeCheck(gateDeps, checkEvent)).status, 'FAILED', 'the old ticket cannot release the new commit');
});

// --- PR overview panel (resolver logic over the real Brain) ------------------------

function panelAs(accountId: string, installContext = false): PanelContext {
  const parsed = panelContextFrom({
    accountId,
    ...(installContext ? { installContext: `ari:cloud:bitbucket::workspace/${TEST_PR.workspaceUuid}` } : { workspaceId: `{${TEST_PR.workspaceUuid}}` }),
    extension: { repository: { uuid: `{${TEST_PR.repoUuid}}` }, pullRequest: { id: TEST_PR.prId } },
  });
  assert.ok(parsed.ok);
  return parsed.value;
}

test('panel: the invocation context identifies PR and viewer; anything malformed fails closed', () => {
  assert.deepEqual(panelAs(MIA.accountId).pr, TEST_PR);
  assert.deepEqual(panelAs(MIA.accountId, true).pr, TEST_PR);
  assert.equal(panelContextFrom({ extension: { repository: { uuid: `{${TEST_PR.repoUuid}}` }, pullRequest: { id: 7 } } }).ok, false);
  assert.equal(panelContextFrom({ accountId: MIA.accountId, workspaceId: 'nope', extension: { repository: { uuid: 'x' }, pullRequest: { id: 7 } } }).ok, false);
});

test('panel: the blocked PR shows its findings, outstanding spaces, and who the viewer is', async () => {
  const { gateDeps } = await blockedLoop();
  const view = await getPanelView(gateDeps, panelAs(AUTHOR.accountId));
  assert.ok(view.status === 'READY');
  assert.equal(view.headSha, SHA_A);
  assert.equal(view.record.state, 'SIGNOFF_REQUIRED');
  assert.equal(view.check.status, 'FAILED');
  assert.deepEqual(view.outstandingSpaceKeys, ['MPLAT', 'MOB']);
  assert.ok('diff' in view.record && view.record.diff.findings.length > 0);
  assert.deepEqual([view.viewer.isPrAuthor, view.viewer.displayName, view.viewer.rosterSpaceKeys], [true, 'Pat Author', []]);

  const mia = await getPanelView(gateDeps, panelAs(MIA.accountId));
  assert.ok(mia.status === 'READY');
  assert.deepEqual([mia.viewer.isPrAuthor, mia.viewer.displayName, mia.viewer.rosterSpaceKeys], [false, 'Mia Dev', ['MPLAT']]);
});

test('panel: the author is refused sign-off; a roster member signs and the view updates in the same call', async () => {
  const { gateDeps, log } = await blockedLoop();
  const self = await submitSignoff(gateDeps, panelAs(AUTHOR.accountId), { headSha: SHA_A, spaceKey: 'MPLAT' });
  assert.ok(!self.ok);
  assert.equal(self.reason, 'AUTHOR_CANNOT_SIGN');
  assert.match(self.message, /risk override/);

  const signed = await submitSignoff(gateDeps, panelAs(MIA.accountId), { headSha: SHA_A, spaceKey: 'MPLAT' });
  assert.ok(signed.ok && signed.view.status === 'READY');
  assert.deepEqual(signed.view.outstandingSpaceKeys, ['MOB']);
  assert.ok(signed.view.record.state === 'SIGNOFF_REQUIRED');
  assert.deepEqual(signed.view.record.signoffs.map((s) => [s.spaceKey, s.signer.displayName]), [['MPLAT', 'Mia Dev']]);
  assert.deepEqual(log, ['POST /v1/signoff -> 200', 'POST /v1/decision -> 200', 'POST /v1/signoff -> 200'], 'the refused sign-off never reached Gate storage');
});

test('panel: a stale tab or a malformed payload is refused before Brain is asked', async () => {
  const { gateDeps, log } = await blockedLoop();
  const stale = await submitSignoff(gateDeps, panelAs(MIA.accountId), { headSha: SHA_B, spaceKey: 'MPLAT' });
  assert.ok(!stale.ok && stale.reason === 'STALE_HEAD' && stale.view.status === 'READY');
  const junk = await submitSignoff(gateDeps, panelAs(MIA.accountId), { headSha: SHA_A, spaceKey: 'not a key!' });
  assert.ok(!junk.ok && junk.reason === 'INVALID_REQUEST');
  const short = await acceptRisk(gateDeps, panelAs(AUTHOR.accountId), { headSha: SHA_A, justification: 'meh', dueDate: '2026-12-10' });
  assert.ok(!short.ok && short.reason === 'INVALID_REQUEST');
  const badDate = await acceptRisk(gateDeps, panelAs(AUTHOR.accountId), { headSha: SHA_A, justification: 'Hotfix for a production incident; consumers notified.', dueDate: '10/12/2026' });
  assert.ok(!badDate.ok && badDate.reason === 'INVALID_REQUEST');
  assert.deepEqual(log, []);
});

test('panel: the author requests an override; the view stays blocked', async () => {
  const { gateDeps } = await blockedLoop();
  const result = await acceptRisk(gateDeps, panelAs(AUTHOR.accountId), { headSha: SHA_A, justification: WHY, dueDate: '2026-12-10' });
  assert.ok(result.ok && result.view.status === 'READY');
  assert.deepEqual([result.view.record.state, result.view.check.status], ['SIGNOFF_REQUIRED', 'FAILED']);
});

test('end to end: the risk ticket names only the spaces that had not signed', async () => {
  const { brain, gateDeps, key } = await blockedLoop();
  await requestSignoff(gateDeps, key, 'MPLAT' as never, MIA);
  await requestAcceptRisk(gateDeps, key, AUTHOR, 'Hotfix for a production incident; consumers notified.', '2026-12-10');
  const text = JSON.stringify(brain.tickets.created[0]?.fields.description);
  assert.ok(text.includes('MOB — ') && !text.includes('MPLAT — '), text);
});

test('end to end: approving in Jira signs at Bitbucket, and the card shows the author and both spaces', async () => {
  const { brain, brainDeps, gateDeps, gate } = await blockedLoop();
  const task = [...brain.store.consents.values()].find((entry) => entry.spaceKey === 'MPLAT');
  assert.ok(task);
  const view = await consentView(brainDeps, task.issueKey, MIA.accountId);
  assert.ok(view.status === 'READY');
  assert.deepEqual([view.pullRequest.author, view.headSha, view.blockedReason, view.affectedServices.map((s) => s.spaceKey)], ['Pat Author', SHA_A, null, ['MPLAT', 'MOB']]);
  assert.ok(view.findings.length > 0);
  assert.equal((await approveConsent(brainDeps, task.issueKey, AUTHOR.accountId, SHA_A)).ok, false);
  const signed = await approveConsent(brainDeps, task.issueKey, MIA.accountId, SHA_A);
  assert.ok(signed.ok && signed.view.status === 'READY');
  assert.deepEqual(signed.view.signoffs.find((s) => s.spaceKey === 'MPLAT')?.signers, ['Mia Dev']);
  assert.match((await evaluateMergeCheck(gateDeps, checkEvent)).message, /Sign-off required from: MOB/);

  gate.bitbucket.headSha = SHA_B;
  await evaluateMergeCheck(gateDeps, checkEvent);
  const stale = await consentView(brainDeps, task.issueKey, MIA.accountId);
  assert.ok(stale.status === 'READY' && stale.stale && stale.blockedReason !== null);
  assert.equal((await approveConsent(brainDeps, task.issueKey, MIA.accountId, SHA_A)).ok, false);
});

test('consent: an older commit that finishes analysis late does not take the task over', async () => {
  const { gate, brain, brainDeps, gateDeps } = wire();
  gate.bitbucket.diff = TOKEN_DIFF;
  gate.bitbucket.files.set('ripple.yml', RIPPLE_YML);
  gate.bitbucket.authorAccountId = AUTHOR.accountId;
  await evaluateMergeCheck(gateDeps, checkEvent);
  gate.bitbucket.headSha = SHA_B;
  await evaluateMergeCheck(gateDeps, checkEvent);
  const [older, newer] = brain.queue.jobs;
  assert.ok(older && newer);
  await runAnalysisJob(brainDeps, newer);
  gate.clock.now = new Date(gate.clock.now.getTime() + 1000);
  await runAnalysisJob(brainDeps, older);
  assert.ok([...brain.store.consents.values()].every((entry) => entry.key.headSha === SHA_B));
});

// --- pairing, with both real sides --------------------------------------------------

function unpairedWorld() {
  const log: string[] = [];
  const routers: Record<string, Router> = {};
  const post = transport(routers, log);
  const gate = gateHarness(undefined, null);
  const brain = brainHarness({ pairing: 'UNPAIRED' });
  const now = () => gate.clock.now;
  const brainNow = async () => {
    const record = await brain.store.getPairing();
    await brain.reload();
    return { ...brain.deps, now, ...(record === null ? {} : { gate: gateClientOver(post, record.gateUrl, record.key, () => now().getTime()) }) };
  };
  const gateNow = async () => {
    const record = await gate.pairings.read();
    assert.ok(record, 'gate has no pairing');
    const brainFor = () => ({
      analyze: (request: Parameters<typeof gate.deps.brain.analyze>[0]) => signedCall(post, record.brainUrl, BRAIN_ROUTES.analyze, request, analyzeResponseSchema, record.key, now().getTime()),
      signoff: (request: Parameters<typeof gate.deps.brain.signoff>[0]) => signedCall(post, record.brainUrl, BRAIN_ROUTES.signoff, request, signoffResponseSchema, record.key, now().getTime()),
      acceptRisk: (request: Parameters<typeof gate.deps.brain.acceptRisk>[0]) => signedCall(post, record.brainUrl, BRAIN_ROUTES.acceptRisk, request, acceptRiskResponseSchema, record.key, now().getTime()),
    });
    return depsFor({ store: gate.store, pairings: gate.pairings, bitbucket: gate.bitbucket, now, newId: gate.deps.newId, brainFor }, record);
  };
  routers[BRAIN_URL] = async (request) => handleBrainRequest(await brainNow(), request);
  routers[GATE_URL] = async (request) => handleGateRequest(await gateNow(), request);
  const ports = { store: gate.pairings, post, now, nonce: newNonce };
  const code = async () => {
    const issued = await generateCode(await brainNow(), BRAIN_URL);
    assert.ok(issued.ok);
    return issued.value.connection;
  };
  const pair = (connection: string, via = ports) => pairGate(via, connection, TEST_PR.workspaceUuid, async () => GATE_URL);
  return { gate, brain, brainNow, gateNow, code, pair, ports, log, post };
}

test('pairing end to end: one pasted string pairs both apps, which then gate a real PR; Jira can release it', async () => {
  const w = unpairedWorld();
  const connection = await w.code();
  const paired = await w.pair(connection);
  assert.ok(paired.ok, JSON.stringify(paired));
  assert.deepEqual([paired.value.status, w.brain.store.pairingRecord?.status], ['ACTIVE', 'ACTIVE']);
  assert.deepEqual(w.brain.store.pairingRecord?.key, paired.value.key);
  assert.deepEqual(w.log, ['POST /v1/pair -> 200', 'POST /v1/ping -> 200', 'POST /v1/pair/confirm -> 200']);

  w.gate.bitbucket.diff = TOKEN_DIFF;
  w.gate.bitbucket.files.set('ripple.yml', RIPPLE_YML);
  await evaluateMergeCheck(await w.gateNow(), checkEvent);
  const [job] = w.brain.queue.jobs;
  assert.ok(job);
  const outcome = await runAnalysisJob(await w.brainNow(), job);
  assert.ok(outcome.kind === 'DONE' && outcome.pushed);
  assert.equal((await evaluateMergeCheck(await w.gateNow(), checkEvent)).state, 'SIGNOFF_REQUIRED');

  assert.equal((await w.pair(connection)).ok, false, 'an active pairing cannot be replaced from Bitbucket');
  assert.deepEqual(await unpair(await w.brainNow(), false), { ok: true, value: { gateConfirmed: true } });
  assert.deepEqual([w.gate.pairings.record, w.brain.store.pairingRecord], [null, null]);

  // A new pairing has a new key, and nothing decided under the old one still counts.
  const again = await w.pair(await w.code());
  assert.ok(again.ok);
  assert.notEqual(again.value.key.secret, paired.value.key.secret);
  assert.match((await evaluateMergeCheck(await w.gateNow(), checkEvent)).message, /ATTESTATION_INVALID/);
});

test('attack: a pairing stalled before the admin finishes cannot overwrite the active one afterwards', async () => {
  const w = unpairedWorld();
  const attacker = unpairedWorld();
  // The attacker pastes a string from their own Jira and holds back its final answer.
  let release = (): void => {};
  const held = new Promise<void>((resolve) => { release = resolve; });
  const theirBrain = attacker.brain;
  const evilPost: HttpPost = async (url, init) => {
    const path = url.slice(BRAIN_URL.length);
    const answer = await handleBrainRequest(
      { ...(await attacker.brainNow()), gate: theirBrain.gate },
      { method: 'POST', userPath: path, headers: init.headers, body: init.body },
    );
    if (path === BRAIN_ROUTES.pairConfirm) await held;
    return { status: answer.statusCode, text: async () => answer.body };
  };
  const stalled = w.pair(await attacker.code(), { ...w.ports, post: evilPost });
  await new Promise((resolve) => setImmediate(resolve));
  const admin = await w.pair(await w.code());
  assert.ok(admin.ok, JSON.stringify(admin));
  release();
  const late = await stalled;
  assert.ok(!late.ok && late.error.kind === 'ALREADY_PAIRED', JSON.stringify(late));
  assert.deepEqual(w.gate.pairings.record?.key, admin.value.key);
});

test('attack: guessing the code is cut off, and an expired or spent string pairs nothing', async () => {
  const guessing = unpairedWorld();
  const good = await guessing.code();
  const wrong = `${BRAIN_URL}#${good.endsWith('AAAAAA') ? 'BBBBBB' : 'AAAAAA'}`;
  for (let i = 0; i < 5; i += 1) assert.equal((await guessing.pair(wrong)).ok, false);
  assert.equal((await guessing.pair(good)).ok, false, 'the limit also stops the right code');

  const late = unpairedWorld();
  const expired = await late.code();
  late.gate.clock.now = new Date(late.gate.clock.now.getTime() + 15 * 60 * 1000);
  assert.equal((await late.pair(expired)).ok, false);
  assert.equal(late.gate.pairings.record, null);

  const spent = unpairedWorld();
  const once = await spent.code();
  assert.ok((await spent.pair(once)).ok);
  spent.gate.pairings.record = null;
  assert.equal((await spent.pair(once)).ok, false);
});

test('attack: a sign-off lifted from one commit, space or person is worthless anywhere else', async () => {
  const { gate, gateDeps, key } = await blockedLoop();
  await requestSignoff(gateDeps, key, 'MPLAT' as never, MIA);
  const [slots] = [...gate.store.signoffs.values()];
  const genuine = slots?.get(1);
  assert.ok(genuine);
  for (const forged of [{ ...genuine, spaceKey: 'MOB' as never }, { ...genuine, spaceKey: 'MOB' as never, signer: MO }]) {
    gate.store.signoffs.set(`${analysisKeyString(key)}:MOB`, new Map([[1, forged]]));
    const check = await evaluateMergeCheck(gateDeps, checkEvent);
    assert.equal(check.status, 'FAILED');
    assert.match(check.message, /ATTESTATION_INVALID/);
  }
});

test('workspace binding: correctly signed requests about another workspace are refused on every Gate route', async () => {
  const { gate, gateDeps } = await blockedLoop();
  const other = '99999999-9999-4999-8999-999999999999';
  const foreign = { ...TEST_PR, workspaceUuid: other, headSha: SHA_A };
  // Even with a record stored under that name, the paired key has no say over it.
  const own = gate.store.records.get(analysisKeyString({ ...TEST_PR, headSha: SHA_A }));
  assert.ok(own && 'verdict' in own);
  gate.store.records.set(analysisKeyString(foreign as never), { ...own, key: foreign as never });
  const post = async (path: string, payload: object) => {
    const body = JSON.stringify({ v: 'v1', ...payload });
    const headers = signRequest({ method: 'POST', path, body }, SHARED, gate.clock.now.getTime());
    return (await handleGateRequest(gateDeps, { method: 'POST', userPath: path, headers, body })).statusCode;
  };
  const unsigned = { type: 'SIGNOFF', key: foreign, spaceKey: 'MPLAT', signer: MIA, authorization: 'ROSTER_MEMBER', decidedAt: '2026-11-26T10:05:00.000Z' } as never as Parameters<typeof factsOf>[0];
  const nonce = 'n'.repeat(20);
  assert.equal(await post(GATE_ROUTES.status, { key: foreign }), 401);
  assert.equal(await post(GATE_ROUTES.decision, { decision: { ...unsigned, attestation: attest(factsOf(unsigned), SHARED) } }), 401);
  assert.equal(await post(GATE_ROUTES.verdict, { verdict: attestVerdict({ ...own.verdict, key: foreign as never }, SHARED) }), 401);
  assert.equal(await post(GATE_ROUTES.ping, { workspaceUuid: other, nonce }), 401);
  assert.equal(await post(GATE_ROUTES.unpair, { workspaceUuid: other, nonce }), 401);
  assert.ok(gate.pairings.record !== null);
});

test('scope: an edit to ripple.yml reaches even the spaces whose declared paths it does not touch', async () => {
  const { gate, brain, gateDeps } = wire();
  gate.bitbucket.files.set('ripple.yml', "service: { id: auth-service, jiraSpaceKey: PLAT }\ndownstream: [{ space: MPLAT, paths: ['mobile/**'] }, { space: MOB, paths: ['api/**'] }]\n");
  gate.bitbucket.diff = ['diff --git a/ripple.yml b/ripple.yml', '--- a/ripple.yml', '+++ b/ripple.yml', '@@ -1 +1 @@', '-x: 1', '+x: 2', ''].join('\n');
  await evaluateMergeCheck(gateDeps, checkEvent);
  const [record] = [...brain.store.analyses.values()];
  assert.ok(record && record.state !== 'COMPLETE');
  assert.deepEqual(record.request.service.downstream, ['MPLAT', 'MOB']);
});

test('pairing: an offer left over from before cannot replace an ACTIVE pairing, and a PENDING one approves no override', async () => {
  const w = unpairedWorld();
  const connection = await w.code();
  const offer = w.brain.store.offer;
  const paired = await w.pair(connection);
  assert.ok(paired.ok);
  w.brain.store.offer = offer;
  w.brain.store.claims.clear();
  w.gate.pairings.record = null;
  assert.equal((await w.pair(connection)).ok, false);
  assert.deepEqual(w.brain.store.pairingRecord?.key, paired.value.key);

  const { brain, brainDeps, gateDeps, key } = await blockedLoop();
  brain.tickets.names.set(OFFICER.accountId, OFFICER.displayName);
  await saveSettingsFromAdmin(brainDeps, async () => true, { riskProjectKey: 'RISK', issueType: 'Task', overrideStatus: 'Risk Accepted', riskOfficers: [OFFICER.accountId] });
  await requestAcceptRisk(gateDeps, key, AUTHOR, WHY, '2026-12-10');
  await handleIssueUpdated({ ...brainDeps, pairing: 'PENDING' }, moved('RISK-1', OFFICER.accountId));
  assert.equal((await evaluateMergeCheck(gateDeps, checkEvent)).status, 'FAILED');
});
