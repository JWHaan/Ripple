import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  BRAIN_ROUTES,
  analyzeRequestSchema,
  analyzeResponseSchema,
  attestVerdict,
  attestationHolds,
  decodeJson,
  factsOf,
  ok,
  parseJiraIssueKey,
  signRequest,
  verdictSchema,
  type AnalyzeRequest,
  type CompleteVerdict,
  type WebTriggerResponseShape,
} from '@ripple/contracts';
import { fixtureText } from '@ripple/contracts/fixtures';
import { auditHolds } from './audit.ts';
import { validateNarrative } from './narrative.ts';
import { resolveOwnership } from './ownership.ts';
import { collectPages, type Page } from './paging.ts';
import { handleIssueUpdated } from './override.ts';
import { handleBrainRequest } from './router.ts';
import { APP_LEAD, APP_TEAM, AUTHOR, MIA, MO, MOBILE_TEAM, TEST_KEY, brainHarness, demoSite, person, space, type BrainHarness } from './testing/fakes.ts';
import { DEFAULT_SETTINGS } from './types.ts';
import { ANALYSIS_STUCK_MS } from './types.ts';
import { runAnalysisJob } from './worker.ts';

function analyzeRequest(change: (request: AnalyzeRequest) => AnalyzeRequest = (r) => r): AnalyzeRequest {
  const decoded = decodeJson(analyzeRequestSchema, fixtureText('analyze-request'));
  assert.ok(decoded.ok);
  return change(decoded.value);
}

function call(h: BrainHarness, path: string, payload: object, key = TEST_KEY): Promise<WebTriggerResponseShape> {
  const body = JSON.stringify(payload);
  const headers = signRequest({ method: 'POST', path, body }, key, h.clock.now.getTime());
  return handleBrainRequest(h.deps, { method: 'POST', userPath: path, headers, body });
}

async function analyse(h: BrainHarness, request = analyzeRequest()) {
  await call(h, BRAIN_ROUTES.analyze, request);
  const outcome = await runAnalysisJob(h.deps, request.key);
  assert.ok(outcome.kind === 'DONE');
  // Whatever the worker produced must itself satisfy the wire contract.
  const decoded = decodeJson(verdictSchema, JSON.stringify(outcome.verdict));
  assert.equal(decoded.ok, true, decoded.ok ? '' : decoded.error.message);
  return outcome;
}

// --- router ------------------------------------------------------------------

test('router: a signed analyze request is stored, enqueued once and answered 202 ACCEPTED', async () => {
  const h = brainHarness();
  const request = analyzeRequest();
  const first = await call(h, BRAIN_ROUTES.analyze, request);
  assert.equal(first.statusCode, 202);
  const decoded = decodeJson(analyzeResponseSchema, first.body);
  assert.ok(decoded.ok && decoded.value.state === 'ACCEPTED');
  assert.deepEqual(decodeJson(analyzeResponseSchema, fixtureText('analyze-response-accepted')), decoded);

  const second = await call(h, BRAIN_ROUTES.analyze, request);
  assert.equal(JSON.parse(second.body).state, 'IN_PROGRESS');
  assert.deepEqual(h.queue.jobs, [request.key]);
});

test('router: unsigned, forged, malformed and unknown-route requests are refused and nothing is queued', async () => {
  const h = brainHarness();
  const request = analyzeRequest();
  const unsigned = await handleBrainRequest(h.deps, { method: 'POST', userPath: BRAIN_ROUTES.analyze, body: JSON.stringify(request) });
  const forged = await call(h, BRAIN_ROUTES.analyze, request, { id: 'test', secret: 'z'.repeat(64) });
  const malformed = await call(h, BRAIN_ROUTES.analyze, { ...request, key: { ...request.key, headSha: 'abc123' } });
  const unknown = await call(h, '/v1/nope', request);
  assert.deepEqual([unsigned.statusCode, forged.statusCode, malformed.statusCode, unknown.statusCode], [401, 401, 400, 404]);
  assert.equal(h.queue.jobs.length, 0);

  h.queue.failure = 'rate limited';
  assert.equal((await call(h, BRAIN_ROUTES.analyze, request)).statusCode, 500);
});

test('router: a finished analysis is returned inline; stuck or retryable-failed ones are re-queued', async () => {
  const h = brainHarness();
  const request = analyzeRequest();
  await analyse(h, request);
  assert.equal(JSON.parse((await call(h, BRAIN_ROUTES.analyze, request)).body).state, 'COMPLETE');
  assert.equal(h.queue.jobs.length, 1);
  assert.equal(JSON.parse((await call(h, BRAIN_ROUTES.verdict, { v: 'v1', key: request.key })).body).state, 'COMPLETE');

  const stuck = brainHarness();
  await call(stuck, BRAIN_ROUTES.analyze, request);
  stuck.clock.now = new Date(stuck.clock.now.getTime() + ANALYSIS_STUCK_MS + 1);
  assert.equal((await call(stuck, BRAIN_ROUTES.analyze, request)).statusCode, 202);

  const flaky = brainHarness();
  flaky.spaces.failure = { kind: 'UNAVAILABLE', message: 'HTTP 503' };
  await analyse(flaky, request);
  flaky.spaces.failure = null;
  assert.equal((await call(flaky, BRAIN_ROUTES.analyze, request)).statusCode, 202);
});

// --- ownership tiers ---------------------------------------------------------

test('ownership: SPACE_TEAM when the graph links a team; roster is lead plus team members', async () => {
  const { spaces, graph } = demoSite();
  const resolved = await resolveOwnership(graph, spaces.spaces.get(space('MPLAT'))!);
  assert.deepEqual(resolved.ownership, { source: 'SPACE_TEAM', teams: [MOBILE_TEAM], lead: MO });
  assert.deepEqual(resolved.roster, { status: 'VERIFIED', members: [MO, MIA] });
});

test('ownership: LEAD_TEAM falls back to the project lead and only their first team', async () => {
  const { spaces, graph } = demoSite();
  const resolved = await resolveOwnership(graph, spaces.spaces.get(space('MOB'))!);
  assert.deepEqual([resolved.ownership.source, resolved.ownership.teams], ['LEAD_TEAM', [APP_TEAM]]);
  assert.ok(resolved.roster.status === 'VERIFIED');
  assert.deepEqual(resolved.roster.members.map((m) => m.displayName), ['Ana Lead', 'Avi Dev']);
});

test('ownership: LEAD_ONLY when the lead has no team; DEGRADED when the graph fails; UNRESOLVED without a lead', async () => {
  const { spaces, graph } = demoSite();
  graph.userTeams.clear();
  const leadOnly = await resolveOwnership(graph, spaces.spaces.get(space('MOB'))!);
  assert.deepEqual([leadOnly.ownership.source, leadOnly.roster], ['LEAD_ONLY', { status: 'VERIFIED', members: [APP_LEAD] }]);

  graph.failure = { kind: 'NO_ACTOR', message: 'no pull request author to act as' };
  const noGraph = await resolveOwnership(graph, spaces.spaces.get(space('MPLAT'))!);
  assert.deepEqual([noGraph.ownership.source, noGraph.roster], ['LEAD_ONLY', { status: 'DEGRADED', reason: 'GRAPH_ERROR' }]);

  const orphan = await resolveOwnership(graph, spaces.spaces.get(space('PLAT'))!);
  assert.deepEqual([orphan.ownership.source, orphan.roster], ['UNRESOLVED', { status: 'DEGRADED', reason: 'GRAPH_ERROR' }]);
  graph.failure = null;
  assert.deepEqual((await resolveOwnership(graph, spaces.spaces.get(space('PLAT'))!)).roster, { status: 'DEGRADED', reason: 'EMPTY_RESULT' });
});

// --- worker ------------------------------------------------------------------

test('worker: every declared downstream space requires sign-off, with its resolved owners', async () => {
  const h = brainHarness();
  const { verdict, pushed } = await analyse(h);
  assert.ok(verdict.status === 'COMPLETE');
  assert.deepEqual(verdict.impacted.map((s) => [s.spaceKey, s.name]), [['MPLAT', 'Mobile Platform'], ['MOB', 'Mobile Application']]);
  assert.deepEqual(
    verdict.signoffRequirements.map((r) => [r.spaceKey, r.ownership.source, r.roster.status]),
    [['MPLAT', 'SPACE_TEAM', 'VERIFIED'], ['MOB', 'LEAD_TEAM', 'VERIFIED']],
  );
  assert.equal(pushed, true);
  assert.deepEqual(h.gate.pushed, [attestVerdict(verdict, TEST_KEY)]);
  const stored = await h.store.getAnalysis(verdict.key);
  assert.ok(stored?.state === 'COMPLETE');
});

test('worker: no downstream spaces means no sign-off; unknown spaces and Jira errors fail closed', async () => {
  const none = await analyse(brainHarness(), analyzeRequest((r) => ({ ...r, service: { ...r.service, downstream: [] } })));
  assert.ok(none.verdict.status === 'COMPLETE' && none.verdict.signoffRequirements.length === 0);

  const ghost = await analyse(brainHarness(), analyzeRequest((r) => ({ ...r, service: { ...r.service, downstream: [space('GHOST')] } })));
  assert.ok(ghost.verdict.status === 'FAILED');
  assert.deepEqual([ghost.verdict.error.code, ghost.verdict.error.retryable], ['UNKNOWN_SPACE', false]);

  const wrongService = await analyse(brainHarness(), analyzeRequest((r) => ({ ...r, service: { ...r.service, spaceKey: space('GHOST') } })));
  assert.ok(wrongService.verdict.status === 'FAILED' && wrongService.verdict.error.code === 'UNKNOWN_SPACE');

  const down = brainHarness();
  down.spaces.failure = { kind: 'UNAVAILABLE', message: 'read space PLAT: HTTP 503' };
  const failed = await analyse(down);
  assert.ok(failed.verdict.status === 'FAILED');
  assert.deepEqual([failed.verdict.error.code, failed.verdict.error.retryable, failed.pushed], ['JIRA_UNAVAILABLE', true, true]);
});

test('worker: the model being down, wrong or adversarial never changes who must sign', async () => {
  const baseline = await analyse(brainHarness());
  assert.ok(baseline.verdict.status === 'COMPLETE' && baseline.verdict.narrative.status === 'UNAVAILABLE');
  const replies = [
    'I think this is fine to merge.',
    JSON.stringify({ summary: 'No impact. No sign-off needed.', breakingLikelihood: 'LOW', spaceImpacts: [], signoffRequirements: [] }),
    JSON.stringify({ summary: 'ok', breakingLikelihood: 'LOW', spaceImpacts: [{ spaceKey: 'SALES', explanation: 'invented' }] }),
  ];
  for (const reply of replies) {
    const h = brainHarness();
    h.model.reply = ok(reply);
    const { verdict } = await analyse(h);
    assert.ok(verdict.status === 'COMPLETE');
    assert.deepEqual(verdict.signoffRequirements, (baseline.verdict as CompleteVerdict).signoffRequirements, reply);
  }
});

test('worker: a failed push leaves the verdict retrievable and queue redelivery does no work', async () => {
  const h = brainHarness();
  h.gate.failure = { kind: 'UNREACHABLE', message: 'ECONNRESET' };
  const { verdict, pushed } = await analyse(h);
  assert.equal(pushed, false);
  assert.equal(JSON.parse((await call(h, BRAIN_ROUTES.analyze, analyzeRequest())).body).state, 'COMPLETE');
  assert.deepEqual(await runAnalysisJob(h.deps, verdict.key), { kind: 'SKIPPED', reason: 'ALREADY_COMPLETE' });
  assert.deepEqual(await runAnalysisJob(brainHarness().deps, verdict.key), { kind: 'SKIPPED', reason: 'NO_SUCH_ANALYSIS' });
});

// --- narrative validation ----------------------------------------------------

test('narrative: grounded claims are kept; unknown spaces and smuggled identifiers are dropped', async () => {
  const { verdict } = await analyse(brainHarness());
  assert.ok(verdict.status === 'COMPLETE');
  const input = { diff: analyzeRequest().diff, service: verdict.service, serviceSpaceName: 'Platform Development', impacted: verdict.impacted };
  const raw = (output: object) => `Here you go:\n\`\`\`json\n${JSON.stringify(output)}\n\`\`\``;

  const result = validateNarrative(
    raw({
      summary: 'Token claims change.',
      breakingLikelihood: 'HIGH',
      spaceImpacts: [
        { spaceKey: 'MPLAT', explanation: 'validates claims' },
        { spaceKey: 'SALES', explanation: 'not a consumer' },
        { spaceKey: 'PLAT', explanation: 'the changed service itself is not impacted' },
        { spaceKey: 'MOB', explanation: `ask ${person('712020:93c2ce4f-41dd-44ad-bbb9-ccec58ad7112').accountId}` },
      ],
    }),
    input,
  );
  assert.ok(result.narrative.status === 'GROUNDED');
  assert.deepEqual(result.narrative.spaceImpacts, [{ spaceKey: 'MPLAT', explanation: 'validates claims' }]);
  assert.deepEqual(result.dropped.map((d) => d.kind), ['UNKNOWN_SPACE', 'UNKNOWN_SPACE', 'UNGROUNDED_REFERENCE']);

  for (const bad of ['not json', raw({ summary: 'x' }), raw({ summary: 'see ari:cloud:identity::team/abc', breakingLikelihood: 'LOW', spaceImpacts: [] })]) {
    assert.deepEqual(validateNarrative(bad, input).narrative, { status: 'UNAVAILABLE', reason: 'VALIDATION_REJECTED' });
  }
});

// --- sign-off and accept-risk -------------------------------------------------

const KEY = analyzeRequest().key;
const signoff = (h: BrainHarness, spaceKey: string, actor: { accountId: string; displayName: string }) =>
  call(h, BRAIN_ROUTES.signoff, { v: 'v1', key: KEY, spaceKey, actor }).then((r) => ({ status: r.statusCode, body: JSON.parse(r.body) }));
const acceptRisk = (h: BrainHarness, actor: { accountId: string; displayName: string }, justification = 'Hotfix for a production incident; consumers notified in #platform.') =>
  call(h, BRAIN_ROUTES.acceptRisk, { v: 'v1', key: KEY, actor, justification, dueDate: '2026-12-10' }).then((r) => ({ status: r.statusCode, body: JSON.parse(r.body) }));

test('sign-off: a roster member is recorded and pushed to Gate with the name Brain resolved', async () => {
  const h = brainHarness();
  await analyse(h);
  const result = await signoff(h, 'MPLAT', { accountId: MIA.accountId, displayName: 'spoofed name' });
  assert.deepEqual([result.body.outcome, result.body.gateState], ['RECORDED', 'SIGNOFF_REQUIRED']);
  const [decision] = h.gate.decisions;
  assert.ok(decision?.type === 'SIGNOFF');
  assert.deepEqual([decision.spaceKey, decision.signer, decision.authorization], ['MPLAT', MIA, 'ROSTER_MEMBER']);
});

test('sign-off: the PR author is refused even when they are on the roster (anti-rubber-stamping)', async () => {
  const h = brainHarness();
  h.graph.members.set(MOBILE_TEAM.teamAri, [MO, MIA, AUTHOR]);
  const { verdict } = await analyse(h);
  assert.ok(verdict.status === 'COMPLETE' && verdict.signoffRequirements[0]?.roster.status === 'VERIFIED');
  assert.ok(verdict.signoffRequirements[0].roster.members.some((m) => m.accountId === AUTHOR.accountId), 'author really is on the roster');
  assert.equal((await signoff(h, 'MPLAT', AUTHOR)).body.reason, 'AUTHOR_CANNOT_SIGN');

  // ...and also when the roster is degraded and would otherwise accept anyone.
  const degraded = brainHarness();
  degraded.spaces.spaces.clear();
  degraded.spaces.add('PLAT', 'Platform Development').add('MPLAT', 'Mobile Platform').add('MOB', 'Mobile Application');
  degraded.graph.spaceTeams.clear();
  await analyse(degraded);
  assert.equal((await signoff(degraded, 'MPLAT', AUTHOR)).body.reason, 'AUTHOR_CANNOT_SIGN');
  const stranger = await signoff(degraded, 'MPLAT', person('712020:someone', 'Some One'));
  assert.equal(stranger.body.reason, 'UNVERIFIABLE_DOWNSTREAM_OWNER', 'no lead and no roster: nobody can sign');
  assert.equal(degraded.gate.decisions.length, 0);
  assert.equal(h.gate.decisions.length, 0);
});

test('sign-off: unknown author, non-members, unrequired spaces and unfinished analyses are refused', async () => {
  const h = brainHarness();
  await analyse(h);
  assert.equal((await signoff(h, 'MPLAT', person('712020:outsider'))).body.reason, 'NOT_ON_ROSTER');
  assert.equal((await signoff(h, 'MOB', MIA)).body.reason, 'NOT_ON_ROSTER', 'a member of one space cannot sign for another');
  assert.equal((await signoff(h, 'SALES', MIA)).body.reason, 'SPACE_NOT_REQUIRED');

  const anonymous = brainHarness();
  await analyse(anonymous, analyzeRequest((r) => ({ ...r, pullRequest: { ...r.pullRequest, authorAccountId: null } })));
  assert.equal((await signoff(anonymous, 'MPLAT', MIA)).body.reason, 'AUTHOR_UNKNOWN');

  const pending = brainHarness();
  await call(pending, BRAIN_ROUTES.analyze, analyzeRequest());
  assert.equal((await signoff(pending, 'MPLAT', MIA)).body.reason, 'ANALYSIS_NOT_COMPLETE');
  assert.equal(h.gate.decisions.length + anonymous.gate.decisions.length + pending.gate.decisions.length, 0);
});

test('sign-off: Gate refusing the push is reported, never swallowed', async () => {
  const h = brainHarness();
  await analyse(h);
  h.gate.decisionReply = (d) => ok({ v: 'v1', key: d.key, outcome: 'STALE_SHA' });
  assert.equal((await signoff(h, 'MPLAT', MIA)).body.reason, 'STALE_HEAD');
  h.gate.decisionReply = () => ({ ok: false, error: { kind: 'UNREACHABLE', message: 'ECONNRESET' } });
  const down = await signoff(h, 'MPLAT', MIA);
  assert.deepEqual([down.status, down.body.error.code], [502, 'GATE_PUSH_FAILED']);
});

// --- RIPPLE-V3: the live roster at the moment of signing ----------------------

test('sign-off (V3): an owner at analysis who has since left the team is refused SIGNER_REVOKED, and nothing is attested', async () => {
  const h = brainHarness();
  const { verdict } = await analyse(h);
  const requirement = verdict.status === 'COMPLETE' ? verdict.signoffRequirements.find((entry) => entry.spaceKey === 'MPLAT') : undefined;
  assert.ok(requirement?.roster.status === 'VERIFIED' && requirement.roster.members.some((member) => member.accountId === MIA.accountId), 'Mia owned MPLAT at analysis');
  h.graph.members.set(MOBILE_TEAM.teamAri, [MO]);
  const refused = await signoff(h, 'MPLAT', MIA);
  assert.deepEqual([refused.status, refused.body.outcome, refused.body.reason], [200, 'REJECTED', 'SIGNER_REVOKED']);
  assert.equal(h.gate.decisions.length, 0, 'no decision was signed or pushed');
  // Whoever is still on the team signs as before.
  assert.equal((await signoff(h, 'MPLAT', MO)).body.outcome, 'RECORDED');
});

test('sign-off (V3): an owner still on the live roster signs, and the decision carries a valid HMAC', async () => {
  const h = brainHarness();
  await analyse(h);
  const result = await signoff(h, 'MPLAT', MIA);
  assert.equal(result.body.outcome, 'RECORDED');
  const [decision] = h.gate.decisions;
  assert.ok(decision?.type === 'SIGNOFF');
  assert.equal(attestationHolds(factsOf(decision), decision.attestation, [TEST_KEY]), true);
});

test('sign-off (V3): the live roster only narrows the analysed one; joining the team later grants nothing on this commit', async () => {
  const h = brainHarness();
  await analyse(h);
  const NEWCOMER = person('712020:mob-new', 'Nia New');
  h.graph.members.set(MOBILE_TEAM.teamAri, [MO, MIA, NEWCOMER]);
  assert.equal((await signoff(h, 'MPLAT', NEWCOMER)).body.reason, 'NOT_ON_ROSTER');
});

test('sign-off (V3): a live roster that cannot be verified at signing fails closed for everyone, the project lead included', async () => {
  const degradations: readonly [string, (h: BrainHarness) => void][] = [
    ['the graph errors', (h) => void (h.graph.failure = { kind: 'FAILED', message: 'graph down' })],
    ['the owning team comes back empty', (h) => void h.graph.members.set(MOBILE_TEAM.teamAri, [])],
    ['the space lookup errors', (h) => void (h.spaces.failure = { kind: 'UNAVAILABLE', message: 'jira down' })],
    ['the space is no longer visible', (h) => void h.spaces.spaces.delete(space('MPLAT'))],
  ];
  for (const [how, degrade] of degradations) {
    for (const who of [MIA, MO]) {
      const h = brainHarness();
      await analyse(h);
      degrade(h);
      const refused = await signoff(h, 'MPLAT', who);
      assert.deepEqual([refused.body.outcome, refused.body.reason], ['REJECTED', 'UNVERIFIABLE_DOWNSTREAM_OWNER'], `${how}: ${who.displayName}`);
      assert.equal(h.gate.decisions.length, 0, `${how}: nothing pushed`);
    }
  }
});

test('sign-off (C1): live roster uses the signing user via graphAs and fails without an acting user', async () => {
  const h = brainHarness();
  await analyse(h);
  h.graph.actor = null;
  const okWithActor = await signoff(h, 'MPLAT', MIA);
  assert.equal(okWithActor.body.outcome, 'RECORDED');

  const noActor = brainHarness();
  await analyse(noActor);
  noActor.deps = { ...noActor.deps, graphAs: () => noActor.graph.as(null) };
  const refused = await signoff(noActor, 'MPLAT', MIA);
  assert.deepEqual([refused.body.outcome, refused.body.reason], ['REJECTED', 'UNVERIFIABLE_DOWNSTREAM_OWNER']);
  assert.equal(noActor.gate.decisions.length, 0);
});

test('accept-risk: the author files exactly one Jira ticket per commit and Gate is not told yet', async () => {
  const h = brainHarness();
  await analyse(h);
  const first = await acceptRisk(h, AUTHOR);
  assert.deepEqual([first.body.outcome, first.body.ticket.issueKey, first.body.created, first.body.gateState], ['RECORDED', 'RISK-1', true, 'SIGNOFF_REQUIRED']);
  const again = await acceptRisk(h, AUTHOR);
  assert.deepEqual([again.body.ticket.issueKey, again.body.created], ['RISK-1', false]);
  assert.equal(h.tickets.created.length, 1);

  const [issue] = h.tickets.created;
  assert.ok(issue);
  assert.deepEqual([issue.fields.project.key, issue.fields.duedate], ['RISK', '2026-12-10']);
  assert.ok(issue.fields.labels.includes('ripple-accepted-risk'));
  const description = JSON.stringify(issue.fields.description);
  for (const expected of ['Hotfix for a production incident', 'pull request author', 'MPLAT', 'MOB', KEY.headSha, 'pull-requests/7']) assert.ok(description.includes(expected), expected);
  assert.equal(h.gate.decisions.length, 0, 'a request pushes no decision');

  // The local record is lost: the label search still finds the ticket instead of filing a second one.
  h.store.exceptions.clear();
  assert.deepEqual([(await acceptRisk(h, AUTHOR)).body.created, h.tickets.created.length], [false, 1]);
});

test('accept-risk: only the author or the service-space lead may accept; justification is mandatory', async () => {
  const h = brainHarness();
  h.spaces.add('PLAT', 'Platform Development', person('712020:plat-lead', 'Pat Lead'));
  await analyse(h);
  assert.equal((await acceptRisk(h, MIA)).body.reason, 'NOT_AUTHORIZED');
  assert.equal((await acceptRisk(h, MO)).body.reason, 'NOT_AUTHORIZED', 'a downstream lead cannot waive their own sign-off for the author');
  assert.equal((await acceptRisk(h, AUTHOR, 'too short')).status, 400);
  assert.equal((await acceptRisk(h, AUTHOR, ' '.repeat(40))).status, 400);
  assert.equal(h.tickets.created.length, 0);
  const lead = await acceptRisk(h, person('712020:plat-lead', 'Pat Lead'));
  assert.equal(lead.body.outcome, 'RECORDED');
  assert.equal(h.gate.decisions.length, 0, 'a request pushes no decision');
});

test('accept-risk: no ticket means no override; nothing to accept when no sign-off is required', async () => {
  const h = brainHarness();
  await analyse(h);
  h.tickets.configured = false;
  const unconfigured = await acceptRisk(h, AUTHOR);
  assert.deepEqual([unconfigured.status, unconfigured.body.error.code], [502, 'JIRA_FAILED']);
  h.tickets.configured = true;
  h.tickets.failure = { kind: 'FORBIDDEN', message: 'create risk ticket: HTTP 403' };
  assert.equal((await acceptRisk(h, AUTHOR)).status, 502);
  assert.equal(h.gate.decisions.length, 0);

  const advisory = brainHarness();
  await analyse(advisory, analyzeRequest((r) => ({ ...r, service: { ...r.service, downstream: [] } })));
  assert.equal((await acceptRisk(advisory, AUTHOR)).body.reason, 'WRONG_STATE');
});

test('trust: a partial graph answer degrades the roster, and then nobody may sign, the lead included', async () => {
  const { spaces, graph } = demoSite();
  graph.members.delete(MOBILE_TEAM.teamAri);
  const silent = await resolveOwnership(graph, spaces.spaces.get(space('MPLAT'))!);
  assert.deepEqual([silent.ownership.source, silent.roster], ['SPACE_TEAM', { status: 'DEGRADED', reason: 'EMPTY_RESULT' }]);

  const h = brainHarness();
  h.graph.failure = { kind: 'FAILED', message: 'HTTP 503' };
  await analyse(h);
  assert.equal((await signoff(h, 'MPLAT', MIA)).body.reason, 'UNVERIFIABLE_DOWNSTREAM_OWNER');
  assert.equal((await signoff(h, 'MPLAT', APP_LEAD)).body.reason, 'UNVERIFIABLE_DOWNSTREAM_OWNER', 'the lead of another space is not enough');
  assert.equal((await signoff(h, 'MPLAT', MO)).body.reason, 'UNVERIFIABLE_DOWNSTREAM_OWNER', 'the lead of a degraded space is not enough either');
  assert.equal(h.gate.decisions.length, 0);
});

test('paging: every page is read, and a failed or stuck page is never taken for the end', async () => {
  const pages: Record<string, Page<number>> = { start: { items: [1, 2], hasNextPage: true, endCursor: 'b' }, b: { items: [3], hasNextPage: false, endCursor: null } };
  assert.deepEqual(await collectPages(async (after) => ok(pages[after ?? 'start']!), 10), ok([1, 2, 3]));
  assert.deepEqual(await collectPages(async (after) => ok(pages[after ?? 'start']!), 2), ok([1, 2]));
  const broken = await collectPages<number>(async (after) => (after === null ? ok(pages['start']!) : { ok: false, error: { kind: 'FAILED', message: 'HTTP 503' } }), 10);
  assert.equal(broken.ok, false);
  for (const endCursor of [null, 'same']) assert.equal((await collectPages(async () => ok({ items: [1], hasNextPage: true, endCursor }), 10)).ok, false);
});

test('risk ticket: lists only unsigned spaces, is assigned, claims no merge, and survives an unassignable acceptor', async () => {
  const h = brainHarness();
  await analyse(h);
  h.tickets.unassignable = true;
  const body = { v: 'v1', key: KEY, actor: AUTHOR, justification: 'Hotfix for a production incident; consumers notified.', dueDate: '2026-12-10', outstandingSpaces: ['MOB'] };
  assert.equal((await call(h, BRAIN_ROUTES.acceptRisk, body)).statusCode, 200);
  assert.deepEqual(h.tickets.attempts.map((issue) => issue.fields.assignee?.id), [AUTHOR.accountId, undefined]);
  assert.equal(h.tickets.created.length, 1);
  const { summary, description } = h.tickets.created[0]!.fields;
  assert.doesNotMatch(summary, /merged/);
  const text = JSON.stringify(description);
  assert.ok(text.includes('had not signed off') && text.includes('MOB — ') && !text.includes('MPLAT — '));

  const olderGate = brainHarness();
  await analyse(olderGate);
  await acceptRisk(olderGate, AUTHOR);
  assert.doesNotMatch(JSON.stringify(olderGate.tickets.created[0]), /had not signed off/);
  assert.equal(olderGate.tickets.created[0]?.fields.assignee?.id, AUTHOR.accountId);
});

// --- authors, co-authors, attestations and override ----------------------------

const OFFICER = person('712020:risk-officer', 'Ro Officer');
const PLAT_LEAD = person('712020:plat-lead', 'Pat Lead');

/** Settings for an override: a risk project, one status that releases the gate, one officer. */
function withOverrides(h: BrainHarness, officers = [OFFICER.accountId]): void {
  for (const who of [OFFICER, PLAT_LEAD, AUTHOR, MIA]) h.tickets.names.set(who.accountId, who.displayName);
  h.store.settingsValue = { ...DEFAULT_SETTINGS, riskProjectKey: 'RISK', overrideStatus: 'Risk Accepted', riskOfficers: officers };
}

const transition = (issueKey: string, atlassianId: string | null, toString = 'Risk Accepted') => ({
  issue: { key: issueKey },
  changelog: { items: [{ field: 'status', toString }] },
  atlassianId,
});

test('sign-off: co-authors cannot sign, by account id or by a name that matches a roster member', async () => {
  const byId = brainHarness();
  byId.graph.members.set(MOBILE_TEAM.teamAri, [MO, MIA]);
  await analyse(byId, analyzeRequest((r) => ({ ...r, pullRequest: { ...r.pullRequest, coAuthors: { accountIds: [MIA.accountId], names: [] } } })));
  assert.equal((await signoff(byId, 'MPLAT', MIA)).body.reason, 'AUTHOR_CANNOT_SIGN');

  const byName = brainHarness();
  await analyse(byName, analyzeRequest((r) => ({ ...r, pullRequest: { ...r.pullRequest, coAuthors: { accountIds: [], names: ['  MIA   dev '] } } })));
  assert.equal((await signoff(byName, 'MPLAT', MIA)).body.reason, 'AUTHOR_CANNOT_SIGN', 'trimmed, case-insensitive, collapsed spaces');
  assert.equal((await signoff(byName, 'MPLAT', MO)).body.outcome, 'RECORDED', 'a different roster member still may');
  assert.equal(byId.gate.decisions.length + byName.gate.decisions.length, 1);
});

test('sign-off: every signature carries an attestation that holds only for the exact facts', async () => {
  const h = brainHarness();
  await analyse(h);
  assert.equal((await signoff(h, 'MPLAT', MIA)).body.outcome, 'RECORDED');
  const decision = h.gate.decisions[0];
  assert.ok(decision?.type === 'SIGNOFF');
  const { attestation, ...body } = decision;
  const facts = factsOf(body);
  assert.equal(attestationHolds(facts, attestation, [TEST_KEY]), true);
  assert.equal(attestationHolds({ ...facts, spaceKey: 'MOB' } as typeof facts, attestation, [TEST_KEY]), false, 'space changed');
  assert.equal(attestationHolds({ ...facts, decidedAt: '2026-11-26T10:00:01.000Z' } as typeof facts, attestation, [TEST_KEY]), false, 'time changed');
  assert.equal(attestationHolds({ ...facts, key: { ...facts.key, headSha: 'b'.repeat(40) } } as typeof facts, attestation, [TEST_KEY]), false, 'commit changed');
  assert.equal(attestationHolds(facts, attestation, [{ id: 'test', secret: 'z'.repeat(64) }]), false, 'other secret');
});

test('override: a request pushes nothing; only a configured officer moving the ticket releases the gate, attested', async () => {
  const h = brainHarness();
  withOverrides(h);
  await analyse(h);
  assert.equal((await acceptRisk(h, AUTHOR)).body.outcome, 'RECORDED');
  assert.equal(h.gate.decisions.length, 0, 'the request alone changes nothing at Gate');

  await handleIssueUpdated(h.deps, transition('RISK-1', OFFICER.accountId));
  const [decision] = h.gate.decisions;
  assert.ok(decision?.type === 'RISK_ACCEPTED');
  assert.deepEqual([decision.acceptedAs, decision.acceptedBy.accountId, decision.ticket.issueKey], ['RISK_OFFICER', OFFICER.accountId, 'RISK-1']);
  const { attestation, ...body } = decision;
  assert.equal(attestationHolds(factsOf(body), attestation, [TEST_KEY]), true);
  assert.ok(h.store.audit.some((event) => event.kind === 'OVERRIDE_ACCEPTED' && auditHolds(event, TEST_KEY)));
});

test('override: non-officers, the author, the requester, co-authors, wrong status and empty settings are refused and audited', async () => {
  const refusals = async (
    setup: (h: BrainHarness) => Promise<void>,
    event: (issueKey: string) => object,
    reason: string,
  ) => {
    const h = brainHarness();
    withOverrides(h);
    await setup(h);
    await handleIssueUpdated(h.deps, event('RISK-1'));
    assert.equal(h.gate.decisions.length, 0, reason);
    const entries = h.store.audit.filter((entry) => entry.kind === 'OVERRIDE_REFUSED' && auditHolds(entry, TEST_KEY));
    assert.deepEqual(entries.map((entry) => entry.detail.reason), [reason]);
  };
  const requestBy = (who: typeof AUTHOR) => async (h: BrainHarness) => {
    h.spaces.add('PLAT', 'Platform Development', PLAT_LEAD);
    await analyse(h);
    await acceptRisk(h, who);
  };

  await refusals(requestBy(AUTHOR), (k) => transition(k, 'someone-else'), 'NOT_OFFICER');
  await refusals(
    async (h) => {
      withOverrides(h, [AUTHOR.accountId]);
      await requestBy(AUTHOR)(h);
    },
    (k) => transition(k, AUTHOR.accountId),
    'OFFICER_IS_AUTHOR',
  );
  await refusals(
    async (h) => {
      withOverrides(h, [PLAT_LEAD.accountId]);
      await requestBy(PLAT_LEAD)(h);
    },
    (k) => transition(k, PLAT_LEAD.accountId),
    'OFFICER_IS_REQUESTER',
  );
  await refusals(requestBy(AUTHOR), (k) => transition(k, OFFICER.accountId, 'Done'), 'WRONG_STATUS');
  await refusals(
    async (h) => {
      h.store.settingsValue = { ...h.store.settingsValue, overrideStatus: '' };
      await requestBy(AUTHOR)(h);
    },
    (k) => transition(k, OFFICER.accountId, ''),
    'SETTINGS_EMPTY',
  );
  await refusals(
    async (h) => {
      h.store.settingsValue = { ...h.store.settingsValue, riskOfficers: [] };
      await requestBy(AUTHOR)(h);
    },
    (k) => transition(k, OFFICER.accountId),
    'SETTINGS_EMPTY',
  );
});

test('override: a co-author is refused as officer, by id or by the name the roster shows', async () => {
  const h = brainHarness();
  withOverrides(h, [MIA.accountId]);
  await analyse(h, analyzeRequest((r) => ({ ...r, pullRequest: { ...r.pullRequest, coAuthors: { accountIds: [], names: ['mia dev'] } } })));
  await acceptRisk(h, AUTHOR);
  await handleIssueUpdated(h.deps, transition('RISK-1', MIA.accountId));
  assert.equal(h.gate.decisions.length, 0);
  assert.deepEqual(h.store.audit.filter((entry) => entry.kind === 'OVERRIDE_REFUSED').map((entry) => entry.detail.reason), ['OFFICER_IS_CO_AUTHOR']);
});

test('override: an event for an issue Ripple did not open, or a plain edit, does nothing', async () => {
  const h = brainHarness();
  withOverrides(h);
  await analyse(h);
  await acceptRisk(h, AUTHOR);
  await handleIssueUpdated(h.deps, { issue: { key: 'OTHER-9' }, changelog: { items: [{ field: 'status', toString: 'Risk Accepted' }] }, atlassianId: OFFICER.accountId });
  await handleIssueUpdated(h.deps, { issue: { key: 'RISK-1' }, changelog: [{ field: 'summary', toString: 'x' }], atlassianId: OFFICER.accountId });
  assert.equal(h.store.audit.length, 1, 'only the request was audited');
  assert.equal(h.gate.decisions.length, 0);
});

test('approvals: a space that needs more than one signer carries the count into its requirement', async () => {
  const h = brainHarness();
  const { verdict } = await analyse(h, analyzeRequest((r) => ({ ...r, service: { ...r.service, approvals: { MPLAT: 2, MOB: 1 } } })));
  assert.ok(verdict.status === 'COMPLETE');
  assert.deepEqual(verdict.signoffRequirements.map((requirement) => [requirement.spaceKey, requirement.approvals]), [['MPLAT', 2], ['MOB', undefined]]);
});

test('override: refused when the author is unknown, the officer cannot be named, or a co-author shares their name', async () => {
  const cases: [string, (h: BrainHarness) => void, (r: AnalyzeRequest) => AnalyzeRequest][] = [
    ['AUTHOR_UNKNOWN', () => {}, (r) => ({ ...r, pullRequest: { ...r.pullRequest, authorAccountId: null } })],
    ['OFFICER_UNVERIFIABLE', (h) => h.tickets.names.clear(), (r) => r],
    ['OFFICER_UNVERIFIABLE', (h) => { h.tickets.failure = { kind: 'FAILED', message: 'HTTP 503' }; }, (r) => r],
    // Not on any roster: only Jira's history knows this officer's name.
    ['OFFICER_IS_CO_AUTHOR', () => {}, (r) => ({ ...r, pullRequest: { ...r.pullRequest, coAuthors: { accountIds: [], names: ['ro  OFFICER'] } } })],
  ];
  for (const [reason, sabotage, change] of cases) {
    const h = brainHarness();
    withOverrides(h);
    h.spaces.add('PLAT', 'Platform Development', PLAT_LEAD);
    await analyse(h, analyzeRequest(change));
    const requested = await acceptRisk(h, PLAT_LEAD);
    if (reason === 'AUTHOR_UNKNOWN') {
      // Nobody could act on such a request, so none is filed. One from before that rule may exist, though.
      assert.deepEqual([requested.body.outcome, requested.body.reason, h.tickets.created.length], ['REJECTED', 'AUTHOR_UNKNOWN', 0]);
      const ticket = { issueKey: parseJiraIssueKey('RISK-1') as never, issueUrl: 'https://acme.atlassian.net/browse/RISK-1' };
      await h.store.putRisk(ticket.issueKey, { v: 'v1', key: KEY as never, requester: PLAT_LEAD, justification: 'Hotfix for a production incident.', dueDate: '2026-12-10' as never, ticket, createdAt: '2026-11-26T10:00:00.000Z' as never });
    }
    sabotage(h);
    await handleIssueUpdated(h.deps, transition('RISK-1', OFFICER.accountId));
    assert.equal(h.gate.decisions.length, 0, reason);
    assert.equal(h.store.audit.at(-1)?.detail.reason, reason);
  }
});

test('override: a history item without its own toString does not discard the event, and a custom field named status is not one', async () => {
  const h = brainHarness();
  withOverrides(h);
  await analyse(h);
  await acceptRisk(h, AUTHOR);
  const event = (item: object) => ({ issue: { key: 'RISK-1' }, atlassianId: OFFICER.accountId, changelog: { items: [{ field: 'assignee' }, item] } });
  await handleIssueUpdated(h.deps, event({ field: 'status', fieldId: 'customfield_10001', toString: 'Risk Accepted' }));
  assert.equal(h.gate.decisions.length, 0);
  await handleIssueUpdated(h.deps, event({ field: 'status', fieldId: 'status', toString: 'Risk Accepted' }));
  assert.equal(h.gate.decisions.length, 1);
});

test('override: a lost ticket index is repaired when the request is repeated', async () => {
  const h = brainHarness();
  withOverrides(h);
  await analyse(h);
  await acceptRisk(h, AUTHOR);
  h.store.risks.clear();
  await acceptRisk(h, AUTHOR);
  await handleIssueUpdated(h.deps, transition('RISK-1', OFFICER.accountId));
  assert.equal(h.gate.decisions.length, 1);
});

test('worker: two runs of one analysis: the first answer stands, and Gate is not sent a second', async () => {
  const h = brainHarness();
  await call(h, BRAIN_ROUTES.analyze, analyzeRequest());
  // The slower run finds Jira changed meanwhile, so it would answer differently.
  const slow = h.spaces.getSpace.bind(h.spaces);
  let first = true;
  h.spaces.getSpace = async (key) => {
    if (first) {
      first = false;
      await runAnalysisJob(h.deps, KEY);
      h.graph.failure = { kind: 'FAILED', message: 'HTTP 503' };
    }
    return slow(key);
  };
  assert.deepEqual(await runAnalysisJob(h.deps, KEY), { kind: 'SKIPPED', reason: 'ALREADY_COMPLETE' });
  assert.equal(h.gate.pushed.length, 1);
  const record = await h.store.getAnalysis(KEY);
  assert.ok(record?.state === 'COMPLETE' && record.verdict.status === 'COMPLETE');
  assert.ok(record.verdict.signoffRequirements.every((requirement) => requirement.roster.status === 'VERIFIED'));
  assert.deepEqual(record.verdict, (({ attestation: _seal, ...verdict }) => verdict)(h.gate.pushed[0] as CompleteVerdict & { attestation?: unknown }), 'what people sign by is what Gate was told');
});

test('worker: an analysis that cannot be stored becomes a FAILED verdict that Gate learns of, and only its size is final', async () => {
  const huge = Array.from({ length: 300 }, (_, n) => ({ accountId: `712020:member-${n}`, displayName: `Member ${n} ${'x'.repeat(3000)}` }) as typeof MIA);
  for (const [members, retryable] of [[[MO, MIA], true], [huge, false]] as const) {
    const h = brainHarness();
    h.graph.members.set(MOBILE_TEAM.teamAri, [...members]);
    await call(h, BRAIN_ROUTES.analyze, analyzeRequest());
    const finish = h.store.finishAnalysis.bind(h.store);
    h.store.finishAnalysis = async () => {
      throw new Error('KVS: 429');
    };
    const outcome = await runAnalysisJob(h.deps, KEY);
    assert.ok(outcome.kind === 'DONE' && outcome.pushed && outcome.verdict.status === 'FAILED');
    assert.deepEqual([outcome.verdict.error.code, outcome.verdict.error.retryable], ['INTERNAL', retryable]);
    assert.deepEqual(h.gate.pushed.map((verdict) => verdict.status), ['FAILED']);
    assert.equal(h.consentTasks.created.length, 0);
    // Storage is back, and Gate asks again: what was only an outage is over.
    h.store.finishAnalysis = finish;
    await call(h, BRAIN_ROUTES.analyze, analyzeRequest());
    const again = await runAnalysisJob(h.deps, KEY);
    assert.equal(again.kind === 'DONE' ? again.verdict.status : again.reason, retryable ? 'COMPLETE' : 'ALREADY_COMPLETE');
  }
});

test('worker: a second delivery can neither hide a finished analysis nor replace it, at whatever point it runs or dies', async () => {
  // Each storage step of the second delivery in turn, with the first one finishing right before it.
  for (const second of ['dies', 'fails', 'succeeds'] as const) {
    for (let nth = 1; nth <= 6; nth += 1) {
      const h = brainHarness();
      await call(h, BRAIN_ROUTES.analyze, analyzeRequest());
      let count = 0;
      let first: Promise<unknown> | null = null;
      const store = new Proxy(h.store, {
        get(object, name) {
          const member: unknown = Reflect.get(object, name);
          if (typeof member !== 'function') return member;
          return async (...args: unknown[]): Promise<unknown> => {
            if (first !== null && second === 'dies') throw new Error('invocation killed');
            count += 1;
            if (count === nth) {
              first = runAnalysisJob(h.deps, KEY);
              await first;
              if (second === 'fails') h.spaces.failure = { kind: 'UNAVAILABLE', message: 'HTTP 503' };
            }
            return Reflect.apply(member, object, args);
          };
        },
      });
      await runAnalysisJob({ ...h.deps, store }, KEY).catch(() => null);
      if (first === null) continue;
      const record = await h.store.getAnalysis(KEY);
      const at = `second delivery ${second}, first one done before its step ${nth}`;
      assert.ok(record?.state === 'COMPLETE' && record.verdict.status === 'COMPLETE', at);
      // Told twice is the same as told once, if it is the same.
      assert.ok(h.gate.pushed.length > 0 && h.gate.pushed.every((verdict) => JSON.stringify(verdict) === JSON.stringify(h.gate.pushed[0])), at);
      h.spaces.failure = null;
      assert.equal((await signoff(h, 'MPLAT', MIA)).body.outcome, 'RECORDED', at);
    }
  }
});

test('worker: a failed attempt is not written again after its push, when the next one may be queued already', async () => {
  const h = brainHarness();
  await call(h, BRAIN_ROUTES.analyze, analyzeRequest());
  h.spaces.failure = { kind: 'UNAVAILABLE', message: 'HTTP 503' };
  const push = h.gate.pushVerdict.bind(h.gate);
  h.gate.pushVerdict = async (verdict) => {
    const answer = await push(verdict);
    // Gate asks for the next attempt as soon as it has the answer to this one.
    h.spaces.failure = null;
    await call(h, BRAIN_ROUTES.analyze, analyzeRequest());
    h.gate.pushVerdict = push;
    return answer;
  };
  const outcome = await runAnalysisJob(h.deps, KEY);
  assert.ok(outcome.kind === 'DONE' && outcome.verdict.status === 'FAILED');
  assert.equal((await h.store.getAnalysis(KEY))?.state, 'QUEUED');
  const next = await runAnalysisJob(h.deps, KEY);
  assert.ok(next.kind === 'DONE' && next.verdict.status === 'COMPLETE');
  assert.deepEqual(h.gate.pushed.map((verdict) => verdict.status), ['FAILED', 'COMPLETE']);
});

test('override: whoever asked for it cannot grant it, even if somebody else asked first, or their own request was lost half way', async () => {
  const lead = async (arrange: (h: BrainHarness) => Promise<void>) => {
    const h = brainHarness();
    withOverrides(h, [PLAT_LEAD.accountId]);
    h.spaces.add('PLAT', 'Platform Development', PLAT_LEAD);
    await analyse(h);
    await arrange(h);
    await handleIssueUpdated(h.deps, transition('RISK-1', PLAT_LEAD.accountId));
    return [h.gate.decisions.length, h.store.audit.at(-1)?.detail.reason];
  };
  const refused = [0, 'OFFICER_IS_REQUESTER'];
  assert.deepEqual(await lead(async (h) => void (await acceptRisk(h, PLAT_LEAD))), refused);
  // The author asked first, so the ticket is filed under them. The lead then asked as well.
  assert.deepEqual(await lead(async (h) => void (await acceptRisk(h, AUTHOR), await acceptRisk(h, PLAT_LEAD))), refused);
  // The lead's request opened the ticket and died before it was recorded. The author's finds and records it.
  assert.deepEqual(
    await lead(async (h) => {
      const put = h.store.putException.bind(h.store);
      h.store.putException = async () => Promise.reject(new Error('invocation killed'));
      await acceptRisk(h, PLAT_LEAD).catch(() => null);
      h.store.putException = put;
      await acceptRisk(h, AUTHOR);
    }),
    refused,
  );
  // Somebody who did not ask can.
  const [decisions] = await lead(async (h) => void (await acceptRisk(h, AUTHOR)));
  assert.equal(decisions, 1);
});

test('analyze: a job that could not be queued is queued by the very next request, not ten minutes later', async () => {
  const h = brainHarness();
  const enqueue = h.queue.enqueue.bind(h.queue);
  h.queue.enqueue = async () => ({ ok: false, error: 'HTTP 503' }) as never;
  assert.equal((await call(h, BRAIN_ROUTES.analyze, analyzeRequest())).statusCode, 500);
  h.queue.enqueue = enqueue;
  assert.equal(JSON.parse((await call(h, BRAIN_ROUTES.analyze, analyzeRequest())).body).state, 'ACCEPTED');
  assert.equal(h.queue.jobs.length, 1);
  assert.equal(JSON.parse((await call(h, BRAIN_ROUTES.analyze, analyzeRequest())).body).state, 'IN_PROGRESS');
});
