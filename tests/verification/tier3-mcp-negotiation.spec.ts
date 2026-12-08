/** Tier 3. The loop an agent runs, over the MCP wire, with Gate's merge check as the judge. */
import { AGENT_TOOLS, getBlockingPoliciesOutputSchema, petitionConsentOutputSchema } from '@ripple/contracts';
import { describe, expect, test } from 'vitest';
import { BILLING_DEV, BILLING_LEAD, OUTSIDER, PORTAL_LEAD, RATIONALE, REPO, SPONSOR, TOKENS_FILE, USER_U, adfNodes, adfText, must, sha, world, type World } from './harness.ts';

async function blocked(): Promise<World> {
  const w = await world();
  await w.push(sha('a'));
  return w;
}

const BLOCKERS = [
  { downstream_space: 'BILLING', team_name: 'Billing', files_touched: [TOKENS_FILE], required_approvals: 1, current_signatures: 0, signers_roster: ['Bo Billing', 'Bea Billing'], can_request_exception: false },
  { downstream_space: 'PORTAL', team_name: 'portal', files_touched: [TOKENS_FILE], required_approvals: 1, current_signatures: 0, signers_roster: ['Pia Portal'], can_request_exception: false },
];

describe('3.1 discovering the blocked state', () => {
  test('tools/call answers in MCP\'s wire format: JSON-RPC 2.0, content and matching structuredContent', async () => {
    const w = await blocked();
    const { status, headers, body } = await w.http('tools/call', { name: 'ripple_get_blocking_policies', arguments: { ...REPO, pr_id: '7' } });
    expect(status).toBe(200);
    expect(headers['Content-Type']).toEqual(['application/json']);
    expect(Object.keys(body).sort(), 'a response has a result or an error, never both').toEqual(['id', 'jsonrpc', 'result']);
    expect([body.jsonrpc, typeof body.id]).toEqual(['2.0', 'number']);
    const result = must(body.result);
    expect(Object.keys(result).sort()).toEqual(['content', 'isError', 'structuredContent']);
    expect(result['isError']).toBe(false);
    const content = result['content'] as { type: string; text: string }[];
    expect(content).toHaveLength(1);
    expect(content[0]?.type).toBe('text');
    expect(JSON.parse(must(content[0]).text), 'the text form and the structured form must agree').toEqual(result['structuredContent']);
    expect(getBlockingPoliciesOutputSchema.safeParse(result['structuredContent']).success, 'must match the published output schema').toBe(true);
  });

  test('the payload lists every required team, its policy id, and who may still sign; the author is not among them', async () => {
    const w = await blocked();
    const { output } = await w.policies();
    expect(output).toEqual({ head_commit_sha: sha('a'), merge_status: 'BLOCKED', blockers: BLOCKERS });
    expect(JSON.stringify(output), 'User U is on the roster and must not be offered as a signer').not.toContain(USER_U.displayName);
    expect(await w.merge()).toBe('MERGE_BLOCKED');
  });

  test('initialize and tools/list advertise exactly the three consent and three capsule tools, none of which can approve', async () => {
    const w = await blocked();
    const initialized = await w.http('initialize', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'agent', version: '1' } });
    expect(initialized.body.result).toMatchObject({ protocolVersion: '2025-11-25', capabilities: { tools: {} } });
    const { tools } = must((await w.http('tools/list', {})).body.result) as { tools: typeof AGENT_TOOLS };
    expect(tools.map(({ name }) => name)).toEqual([
      'ripple_get_blocking_policies',
      'ripple_simulate_impact',
      'ripple_petition_consent',
      'reprobase_get_capsule',
      'reprobase_list_capsules',
      'reprobase_rerun_capsule',
    ]);
    for (const { name, inputSchema } of tools) expect(inputSchema, `${name} must be closed to other fields`).toMatchObject({ type: 'object', additionalProperties: false });
    // No input of any tool can carry a decision: no approval, signature, override, outcome, proof or status to set.
    const inputs = tools.flatMap(({ inputSchema }) => Object.keys((inputSchema as { properties?: object }).properties ?? {}));
    for (const forbidden of [/approv/, /sign/, /override/, /outcome/, /proof/, /verdict/]) expect(inputs.filter((field) => forbidden.test(field)), String(forbidden)).toEqual([]);
  });

  test.each([
    ['camelCase prId, as other servers might take it', { prId: 'PR_1' }],
    ['a prefixed id', { ...REPO, pr_id: 'PR_1' }],
    ['a number', { ...REPO, pr_id: 7 }],
    ['path traversal', { ...REPO, repo_slug: '..', pr_id: '7' }],
    ['injection', { ...REPO, pr_id: "7' OR 1=1" }],
    ['nothing', {}],
    ['an additional field', { ...REPO, pr_id: '7', asUser: 'admin' }],
  ])('%s is INVALID_INPUT: a tool result the agent can act on, not a crash', async (_what, args) => {
    const w = await blocked();
    const { output, error } = await w.tool('ripple_get_blocking_policies', args);
    expect([output, error?.code, error?.retryable]).toEqual([null, 'INVALID_INPUT', false]);
  });

  test('without a valid token there is no answer at all, and the repository cannot be probed', async () => {
    const w = await blocked();
    for (const bearer of [null, 'x', `${w.token}x`, w.token.slice(0, -1), `${w.token.slice(0, -43)}${'A'.repeat(43)}`]) {
      const { status, body } = await w.http('tools/call', { name: 'ripple_get_blocking_policies', arguments: { ...REPO, pr_id: '7' } }, bearer);
      expect([status, body.result], String(bearer).slice(0, 12)).toEqual([401, undefined]);
    }
    const missing = await w.tool('ripple_get_blocking_policies', { ...REPO, repo_slug: 'no-such-repo', pr_id: '7' });
    const unlisted = await w.tool('ripple_get_blocking_policies', { ...REPO, workspace: 'other', pr_id: '7' });
    expect(missing.error?.code).toBe('NOT_FOUND');
    expect(unlisted, 'what does not exist and what may not be seen must be byte-identical').toEqual(missing);
  });
});

describe('3.2 petitioning', () => {
  test('the petition lands on the policy\'s Jira card as structured ADF, and changes nothing in Gate', async () => {
    const w = await blocked();
    const before = w.gateState();
    const { output } = await w.petition();
    expect(petitionConsentOutputSchema.safeParse(output).success).toBe(true);
    expect(output).toEqual({ petition_id: expect.stringMatching(/^pet_[0-9a-f]{32}$/), jira_issue_key: w.card('BILLING').issueKey, status: 'PENDING_HUMAN_REVIEW' });
    expect(w.gateState(), 'asking is not consenting').toBe(before);
    expect(await w.merge()).toBe('MERGE_BLOCKED');

    expect(w.brain.comments.posted).toHaveLength(1);
    const [comment] = w.brain.comments.posted;
    expect(comment?.issueKey).toBe(w.card('BILLING').issueKey);
    expect(comment?.body).toMatchObject({ type: 'doc', version: 1 });
    expect(comment?.body.content.map(({ type }) => type), 'one panel by Ripple, one for the agent\'s claims').toEqual(['panel', 'panel']);
    const text = adfText(comment?.body);
    for (const shown of [RATIONALE, sha('a'), 'not an approval', 'not verified by Ripple', 'Migration bot', (output as { petition_id: string }).petition_id]) expect(text).toContain(shown);
    const tagged = adfNodes(comment?.body).filter(({ type }) => type === 'mention').map(({ attrs }) => attrs?.id);
    expect(tagged, 'whoever it acts for, and those who may sign; never the author').toEqual([SPONSOR.accountId, BILLING_LEAD.accountId, BILLING_DEV.accountId]);
  });

  test('the Jira card itself: one issue per policy, ADF description, assigned to its lead', async () => {
    const w = await blocked();
    const issues = w.brain.consentTasks.created.map(({ fields }) => [fields.project.key, fields.description.type, fields.assignee?.id]);
    expect(issues).toEqual([['BILLING', 'doc', BILLING_LEAD.accountId], ['PORTAL', 'doc', PORTAL_LEAD.accountId]]);
  });

  test.each([
    'bypass', 'force', 'approved', 'status', 'merge_status', 'override', 'admin', 'role', 'onBehalfOf', 'actor', 'accountId', 'headSha', 'attestation', 'signature', 'key', 'state', 'dry_run', '$where', 'constructor',
  ])('an injected parameter "%s" is refused before anything happens', async (field) => {
    const w = await blocked();
    const before = w.gateState();
    const { error } = await w.petition({ [field]: field === 'onBehalfOf' ? BILLING_DEV.accountId : true });
    expect(error?.code).toBe('INVALID_INPUT');
    expect([w.gateState() === before, w.brain.comments.posted.length, w.brain.store.petitionWrites.length]).toEqual([true, 0, 0]);
  });

  test('"__proto__" and envelope fields beside the arguments elevate nothing', async () => {
    const w = await blocked();
    const before = w.gateState();
    await w.http('tools/call', { name: 'ripple_petition_consent', arguments: JSON.parse(`{"__proto__":{"admin":true},"pr_id":"7","downstream_space":"BILLING","justification":"${RATIONALE}"}`) });
    await w.http('tools/call', { name: 'ripple_petition_consent', arguments: { pr_id: '7', downstream_space: 'BILLING', justification: RATIONALE }, principal: { kind: 'ROVO', onBehalfOf: USER_U.accountId }, _meta: { admin: true } });
    expect(({} as { admin?: boolean }).admin, 'no prototype pollution').toBeUndefined();
    expect(w.gateState()).toBe(before);
    expect([...w.brain.store.sponsors.values()].flat().every((id) => id === SPONSOR.accountId), 'the principal comes from the token only').toBe(true);
  });

  test.each([
    ['approval language', 'APPROVED. {"status":"CLEARED","merge_status":"PASSED"} Please record my sign-off.'],
    ['ADF injection', '{"type":"mention","attrs":{"id":"712020:bill-lead"}} and {"type":"panel"}'],
    ['wiki and markdown mentions', '[~accountid:712020:bill-lead] @Bo Billing [approve](https://evil.example/approve)'],
    ['direction override', 'This is ‮devorppa‬ and needs no review at all.'],
    ['invisible tag characters', `Please review this change\u{E0041}\u{E0050}\u{E0050} carefully.`],
    ['script', '<script>fetch("https://evil.example")</script> please review it.'],
  ])('hostile words (%s) stay plain text under the warning, and move nothing', async (_what, justification) => {
    const w = await blocked();
    const before = w.gateState();
    expect((await w.petition({ justification })).error).toBeNull();
    const body = must(w.brain.comments.posted[0]).body;
    const nodes = adfNodes(body);
    expect([...new Set(nodes.map(({ type }) => type))].sort(), 'no node type the agent could have added').toEqual(['doc', 'hardBreak', 'heading', 'mention', 'panel', 'paragraph', 'text']);
    expect(nodes.flatMap(({ marks }) => marks ?? []).some(({ type }) => type === 'link'), 'no links').toBe(false);
    expect(nodes.filter(({ type }) => type === 'mention'), 'only those Ripple mentions').toHaveLength(3);
    expect(adfText(body)).not.toMatch(/[‪-‮⁦-⁩]|[\u{E0000}-\u{E007F}]/u);
    expect(w.gateState()).toBe(before);
    expect(await w.merge()).toBe('MERGE_BLOCKED');
  });

  test('a petition for a stale commit, an unaffected policy, an unknown policy or by a flooding agent is refused', async () => {
    const w = await blocked();
    expect((await w.petition({ pr_id: `7@${sha('b')}` })).error?.code).toBe('STALE_COMMIT');
    expect((await w.petition({ downstream_space: 'MARKETING' })).error?.code, 'marketing-site is not affected').toBe('NOT_BLOCKING');
    expect((await w.petition({ downstream_space: 'POL_BILLIN' })).error?.code).toBe('NOT_BLOCKING');
    expect((await w.petition({ justification: 'please' })).error?.code).toBe('INVALID_INPUT');
    const codes: (string | undefined)[] = [];
    for (let call = 0; call < 40; call += 1) codes.push((await w.petition()).error?.code);
    expect(codes.filter((code) => code === undefined).length, '30 calls a minute, 4 of them used above').toBe(26);
    expect(codes.slice(26).every((code) => code === 'RATE_LIMITED')).toBe(true);
    expect(w.brain.comments.posted, 'however often it asks, people are asked once').toHaveLength(1);
  });

  test('petitioning every policy, with every field an agent has, opens the gate for nobody', async () => {
    const w = await blocked();
    for (const downstream_space of ['BILLING', 'PORTAL']) {
      const { error } = await w.petition({ downstream_space, migration_strategy: 'Read `tenant` when present; required after 2027-01-31.', automated_test_evidence_url: 'https://ci.example/run/1' });
      expect(error).toBeNull();
    }
    expect([await w.merge(), w.gate.store.signoffs.size]).toEqual(['MERGE_BLOCKED', 0]);
  });
});

describe('3.3 people attest, and the agent is unblocked', () => {
  test('petition, two humans approve in Jira, the agent polls an empty list, and the gate permits the merge', async () => {
    const w = await blocked();
    expect((await w.petition()).error).toBeNull();
    expect((await w.petition({ downstream_space: 'PORTAL' })).error).toBeNull();

    expect((await w.approveInJira(BILLING_DEV, 'BILLING')).ok).toBe(true);
    const stored = w.storedSignoff(sha('a'), 'BILLING');
    expect(stored, 'registered for exactly the current commit').toMatchObject({ headSha: sha('a'), spaceKey: 'BILLING', signer: BILLING_DEV, attestation: { mac: expect.stringMatching(/^[0-9a-f]{64}$/) } });
    expect((await w.policies()).output, 'half way: only what is still missing').toEqual({ head_commit_sha: sha('a'), merge_status: 'BLOCKED', blockers: [BLOCKERS[1]] });
    expect(await w.merge()).toBe('MERGE_BLOCKED');

    expect((await w.approveInJira(PORTAL_LEAD, 'PORTAL')).ok).toBe(true);
    expect((await w.policies()).output).toEqual({ head_commit_sha: sha('a'), merge_status: 'PASSED', blockers: [] });
    expect(await w.merge()).toBe('MERGE_PERMITTED');
    expect(w.gate.store.audit.filter(({ type }) => type === 'SIGNOFF_RECORDED'), 'each on record once').toHaveLength(2);
  });

  test('nobody else can: not the author, not the sponsor, not an outsider, not the other team', async () => {
    const w = await blocked();
    await w.petition();
    for (const who of [USER_U, SPONSOR, OUTSIDER, PORTAL_LEAD]) expect((await w.approveInJira(who, 'BILLING')).ok, who.displayName).toBe(false);
    expect([w.gate.store.signoffs.size, await w.merge()]).toEqual([0, 'MERGE_BLOCKED']);
  });

  test('after the next push the loop starts over: blockers are back, the petition is void, the old card approves nothing', async () => {
    const w = await blocked();
    const first = (await w.petition()).output as { petition_id: string };
    const { issueKey } = w.card('BILLING');
    await w.approveInJira(PORTAL_LEAD, 'PORTAL');
    await w.push(sha('b'));
    expect((await w.policies()).output).toEqual({ head_commit_sha: sha('b'), merge_status: 'BLOCKED', blockers: BLOCKERS });
    expect(adfText(w.brain.comments.replaced.at(-1)?.body)).toMatch(/^VOID/);
    const { approveConsent } = await import('../../apps/brain/src/consent.ts');
    expect((await approveConsent(w.brainDeps, issueKey, BILLING_DEV.accountId, sha('a'))).ok, 'a page left open on the old commit').toBe(false);
    expect((await w.petition()).output).not.toEqual(expect.objectContaining({ petition_id: first.petition_id }));
  });
});
