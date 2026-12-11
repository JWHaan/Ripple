/** RIPPLE-V6: one decision has one canonical spelling, one MAC, and no second spelling verifies. */
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { test } from 'node:test';
import {
  NonCanonicalFactsError,
  attest,
  attestRosterCheck,
  attestationHolds,
  canonicalDecisionProblem,
  canonicalFactsProblem,
  canonicalText,
  rosterCheckAttested,
  sealOf,
  stableJson,
  type AttestedFacts,
} from './attest.ts';
import { acceptRiskRequestSchema, decisionSchema, rosterCheckRequestSchema, rosterCheckResponseSchema } from './schemas.ts';
import type { SigningKey } from './signing.ts';
import type { AccountId, AnalysisKey, CommitSha, IsoTimestamp, JiraIssueKey, RepoUuid, SpaceKey, WorkspaceUuid } from './types.ts';

const KEY: SigningKey = { id: 'test', secret: 'k'.repeat(64) };
const ANALYSIS: AnalysisKey = {
  workspaceUuid: '1a2b3c4d-2222-4333-8444-5e5e5e5e5e5e' as WorkspaceUuid,
  repoUuid: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee' as RepoUuid,
  prId: 7,
  headSha: '0123456789abcdef0123456789abcdef01234567' as CommitSha,
};
const SIGNOFF: AttestedFacts = {
  type: 'SIGNOFF',
  key: ANALYSIS,
  decidedAt: '2026-11-26T10:05:00.000Z' as IsoTimestamp,
  spaceKey: 'MPLAT' as SpaceKey,
  accountId: '712020:lead' as AccountId,
  authorization: 'ROSTER_MEMBER',
};
const RISK: AttestedFacts = {
  type: 'RISK_ACCEPTED',
  key: ANALYSIS,
  decidedAt: '2026-11-26T10:05:00.000Z' as IsoTimestamp,
  accountId: '712020:officer' as AccountId,
  acceptedAs: 'RISK_OFFICER',
  justification: 'Fallback keeps v1 tokens valid.\nRollback plan agreed with Billing.',
  issueKey: 'RISK-12' as JiraIssueKey,
};

const withKey = (facts: AttestedFacts, change: Partial<Record<keyof AnalysisKey, string>>): AttestedFacts =>
  ({ ...facts, key: { ...facts.key, ...change } }) as AttestedFacts;
const withField = (facts: AttestedFacts, change: Record<string, string>): AttestedFacts => ({ ...facts, ...change }) as AttestedFacts;
const upper = ANALYSIS.headSha.toUpperCase();
const mixed = ANALYSIS.headSha.replace(/[a-f]/, (c) => c.toUpperCase());

/** Every second spelling of SIGNOFF or RISK the canonical form must refuse. */
const RESPELLINGS: readonly [string, AttestedFacts][] = [
  ['upper-case commit sha', withKey(SIGNOFF, { headSha: upper })],
  ['mixed-case commit sha', withKey(SIGNOFF, { headSha: mixed })],
  ['commit sha with a leading space', withKey(SIGNOFF, { headSha: ` ${ANALYSIS.headSha}` })],
  ['commit sha with a trailing newline', withKey(SIGNOFF, { headSha: `${ANALYSIS.headSha}\n` })],
  ['upper-case workspace uuid', withKey(SIGNOFF, { workspaceUuid: ANALYSIS.workspaceUuid.toUpperCase() })],
  ['braced repository uuid', withKey(SIGNOFF, { repoUuid: `{${ANALYSIS.repoUuid}}` })],
  ['space key with a leading space', withField(SIGNOFF, { spaceKey: ' MPLAT' })],
  ['space key with a trailing tab', withField(SIGNOFF, { spaceKey: 'MPLAT\t' })],
  ['lower-case space key', withField(SIGNOFF, { spaceKey: 'mplat' })],
  ['account id with a trailing space', withField(SIGNOFF, { accountId: '712020:lead ' })],
  ['account id with a tab inside', withField(SIGNOFF, { accountId: '712020:\tlead' })],
  ['authorization with a leading space', withField(SIGNOFF, { authorization: ' ROSTER_MEMBER' })],
  ['time without milliseconds', withField(SIGNOFF, { decidedAt: '2026-11-26T10:05:00Z' })],
  ['justification with CRLF line breaks', withField(RISK, { justification: 'Fallback keeps v1 tokens valid.\r\nRollback plan agreed with Billing.' })],
  ['justification with a trailing space', withField(RISK, { justification: `${(RISK as { justification: string }).justification} ` })],
  ['justification with a leading tab', withField(RISK, { justification: `\t${(RISK as { justification: string }).justification}` })],
  ['justification with a tab inside', withField(RISK, { justification: 'Fallback keeps\tv1 tokens valid, rollback agreed.' })],
  ['issue key with a trailing space', withField(RISK, { issueKey: 'RISK-12 ' })],
];

test('canonical attestations sign and verify, exactly as before', () => {
  for (const facts of [SIGNOFF, RISK]) {
    assert.equal(canonicalFactsProblem(facts), null);
    assert.equal(attestationHolds(facts, attest(facts, KEY), [KEY]), true);
  }
  // The MAC is unchanged by this fix: still HMAC-SHA256 over the label and the sorted-key JSON.
  const payload = `{"accountId":"712020:lead","authorization":"ROSTER_MEMBER","decidedAt":"2026-11-26T10:05:00.000Z","key":{"headSha":"${ANALYSIS.headSha}","prId":7,"repoUuid":"${ANALYSIS.repoUuid}","workspaceUuid":"${ANALYSIS.workspaceUuid}"},"spaceKey":"MPLAT","type":"SIGNOFF"}`;
  const expected = createHmac('sha256', KEY.secret).update(`ripple/attestation/v1\n${payload}`, 'utf8').digest('hex');
  assert.equal(attest(SIGNOFF, KEY).mac, expected);
});

for (const [how, respelled] of RESPELLINGS) {
  test(`non-canonical (${how}): not signed, and fails verification under any MAC`, () => {
    assert.notEqual(canonicalFactsProblem(respelled), null);
    assert.throws(() => attest(respelled, KEY), NonCanonicalFactsError);
    const canonical = respelled.type === 'SIGNOFF' ? SIGNOFF : RISK;
    // Neither the genuine MAC of the canonical facts…
    assert.equal(attestationHolds(respelled, attest(canonical, KEY), [KEY]), false);
    // …nor a MAC an attacker with the secret computed over the respelling itself.
    const forged = { keyId: KEY.id, mac: sealOf('attestation', respelled, KEY) };
    assert.equal(attestationHolds(respelled, forged, [KEY]), false);
  });
}

test('key order: the MAC input is sorted-key JSON, so a MAC over any other order does not verify', () => {
  const reordered = { type: 'SIGNOFF', spaceKey: 'MPLAT', key: { prId: 7, headSha: ANALYSIS.headSha, workspaceUuid: ANALYSIS.workspaceUuid, repoUuid: ANALYSIS.repoUuid }, authorization: 'ROSTER_MEMBER', accountId: '712020:lead', decidedAt: '2026-11-26T10:05:00.000Z' };
  // The same facts in another insertion order canonicalise to the same bytes and the same MAC.
  assert.equal(stableJson(reordered), stableJson(SIGNOFF));
  assert.equal(sealOf('attestation', reordered, KEY), attest(SIGNOFF, KEY).mac);
  // A MAC over a serialisation that keeps that other order is a different MAC, and is refused.
  const unsorted = createHmac('sha256', KEY.secret).update(`ripple/attestation/v1\n${JSON.stringify(reordered)}`, 'utf8').digest('hex');
  assert.notEqual(JSON.stringify(reordered), stableJson(SIGNOFF));
  assert.equal(attestationHolds(SIGNOFF, { keyId: KEY.id, mac: unsorted }, [KEY]), false);
  // Whitespace inside the JSON is another spelling too.
  const spaced = createHmac('sha256', KEY.secret).update(`ripple/attestation/v1\n${JSON.stringify(JSON.parse(stableJson(SIGNOFF)), null, 1)}`, 'utf8').digest('hex');
  assert.equal(attestationHolds(SIGNOFF, { keyId: KEY.id, mac: spaced }, [KEY]), false);
});

test('a decision as it arrives on the wire is judged before the decoder normalises it', () => {
  const wire = {
    type: 'SIGNOFF',
    key: ANALYSIS,
    spaceKey: 'MPLAT',
    signer: { accountId: '712020:lead', displayName: 'Lead' },
    authorization: 'ROSTER_MEMBER',
    decidedAt: '2026-11-26T10:05:00.000Z',
    attestation: attest(SIGNOFF, KEY),
  };
  assert.equal(canonicalDecisionProblem(wire), null);
  // The decoder would lower-case this sha and unwrap these braces: the check sees them first.
  assert.match(String(canonicalDecisionProblem({ ...wire, key: { ...ANALYSIS, headSha: upper } })), /key\.headSha/);
  assert.match(String(canonicalDecisionProblem({ ...wire, key: { ...ANALYSIS, repoUuid: `{${ANALYSIS.repoUuid}}` } })), /key\.repoUuid/);
  assert.match(String(canonicalDecisionProblem({ ...wire, signer: { accountId: ' 712020:lead', displayName: 'Lead' } })), /accountId/);
  // A display name is not attested, so its spelling is not judged here.
  assert.equal(canonicalDecisionProblem({ ...wire, signer: { accountId: '712020:lead', displayName: ' Lead ' } }), null);
  // A field of the wrong type is left to the decoder to call malformed.
  assert.equal(canonicalDecisionProblem({ ...wire, key: { ...ANALYSIS, headSha: 42 } }), null);
});

test('what a person types is canonicalised once, on the way in; what was attested is never re-spelled on decode', () => {
  assert.equal(canonicalText('\t Line one\r\nline two\rline three\u0007  \n'), 'Line one\nline two\nline three');
  const typed = acceptRiskRequestSchema.safeParse({
    v: 'v1',
    key: ANALYSIS,
    actor: { accountId: '712020:officer', displayName: 'Officer' },
    justification: '  Fallback keeps v1 tokens valid.\r\nRollback agreed.\t ',
    dueDate: '2026-12-31',
  });
  assert.ok(typed.success);
  assert.equal(typed.data.justification, 'Fallback keeps v1 tokens valid.\nRollback agreed.');
  // The decision decoder keeps the justification as sent; Gate's canonical check is what refuses it.
  const decoded = decisionSchema.safeParse({
    type: 'RISK_ACCEPTED',
    key: ANALYSIS,
    acceptedBy: { accountId: '712020:officer', displayName: 'Officer' },
    acceptedAs: 'RISK_OFFICER',
    justification: 'Fallback keeps v1 tokens valid. ',
    dueDate: '2026-12-31',
    ticket: { issueKey: 'RISK-12', issueUrl: 'https://example.atlassian.net/browse/RISK-12' },
    decidedAt: '2026-11-26T10:05:00.000Z',
    attestation: { keyId: KEY.id, mac: 'a'.repeat(64) },
  });
  assert.ok(decoded.success);
  assert.equal(decoded.data.type === 'RISK_ACCEPTED' && decoded.data.justification, 'Fallback keeps v1 tokens valid. ');
});

test('roster check (V3/V8): an answer seals and verifies, survives the wire decoder, and binds its nonce', () => {
  const facts = {
    key: ANALYSIS,
    nonce: '6f1c2a40-9b7e-4d3a-8c55-0e2f4b6a8d10',
    checkedAt: '2026-11-26T10:05:00.000Z' as IsoTimestamp,
    results: [{ spaceKey: 'MPLAT' as SpaceKey, accountId: '712020:mia' as AccountId, status: 'MEMBER' as const }],
  };
  const response = { v: 'v1' as const, ...facts, attestation: attestRosterCheck(facts, KEY) };
  assert.equal(rosterCheckAttested(response, [KEY]), true);
  const decoded = rosterCheckResponseSchema.safeParse(JSON.parse(JSON.stringify(response)));
  assert.ok(decoded.success);
  assert.equal(rosterCheckAttested(decoded.data, [KEY]), true, 'decoding leaves a canonical answer as it was');
  assert.equal(rosterCheckAttested({ ...response, nonce: `${facts.nonce.slice(0, -1)}1` }, [KEY]), false);
  // Gate may ask about at most every space at its highest approval count, and must ask about someone.
  const signer = { spaceKey: 'MPLAT', accountId: '712020:mia' };
  const ask = (signers: object[]) => rosterCheckRequestSchema.safeParse({ v: 'v1', key: ANALYSIS, nonce: facts.nonce, signers }).success;
  assert.equal(ask([signer]), true);
  assert.equal(ask([]), false);
  assert.equal(ask(Array.from({ length: 125 }, () => signer)), true);
  assert.equal(ask(Array.from({ length: 126 }, () => signer)), false);
});
