/**
 * Attestations: proof that Brain recorded one person's decision about one exact commit.
 *
 * These are HMACs under the pairing secret, so they show that a decision came from the paired
 * Jira app and was not altered afterwards. They are not personal signatures: no person holds a
 * key, and either paired app could compute one. Identity comes from the Forge invocation.
 */
import { createHmac, timingSafeEqual } from 'node:crypto';
import type { SigningKey } from './signing.ts';
import type { AnalysisKey, Attestation, CompleteVerdict, Decision, RosterCheckResponse, Verdict } from './types.ts';

/** JSON with object keys in a fixed order, so both sides hash identical bytes. */
export function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map((entry) => stableJson(entry ?? null)).join(',')}]`;
  if (typeof value !== 'object' || value === null) return JSON.stringify(value ?? null);
  const entries = Object.entries(value).filter(([, entry]) => entry !== undefined);
  entries.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([name, entry]) => `${JSON.stringify(name)}:${stableJson(entry)}`).join(',')}}`;
}

/** The label keeps a MAC made for one purpose from being accepted for another. */
export function sealOf(label: 'attestation' | 'audit' | 'pairing', payload: unknown, key: SigningKey): string {
  return createHmac('sha256', key.secret).update(`ripple/${label}/v1\n${stableJson(payload)}`, 'utf8').digest('hex');
}

/** The one spelling a MAC has. Decoding hex would also take upper case and ignore whatever follows it. */
const CANONICAL_MAC = /^[0-9a-f]{64}$/;

export function sealMatches(label: 'attestation' | 'audit' | 'pairing', payload: unknown, key: SigningKey, seal: string): boolean {
  if (typeof seal !== 'string' || !CANONICAL_MAC.test(seal)) return false;
  const expected = Buffer.from(sealOf(label, payload, key), 'hex');
  const given = Buffer.from(seal, 'hex');
  return given.length === expected.length && timingSafeEqual(expected, given);
}

/** What an attestation binds. Everything that gives the decision its effect is in here. */
export type AttestedFacts = (
  | { readonly type: 'SIGNOFF'; readonly spaceKey: string; readonly accountId: string; readonly authorization: string }
  | {
      readonly type: 'RISK_ACCEPTED';
      readonly accountId: string;
      readonly acceptedAs: string;
      readonly justification: string;
      readonly issueKey: string;
    }
) & { readonly key: AnalysisKey; readonly decidedAt: string };

const bare = ({ workspaceUuid, repoUuid, prId, headSha }: AnalysisKey): AnalysisKey => ({ workspaceUuid, repoUuid, prId, headSha });

/**
 * The one spelling each attested field has. `stableJson` fixes the key order; these fix the values,
 * so one decision has one MAC and no second spelling of it verifies.
 */
const CANONICAL = {
  sha: /^[0-9a-f]{40}$/,
  uuid: /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,
  spaceKey: /^[A-Z][A-Z0-9_]{1,9}$/,
  accountId: /^[0-9a-zA-Z:-]{1,128}$/,
  issueKey: /^[A-Z][A-Z0-9_]{1,19}-\d{1,9}$/,
  timestamp: /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/,
  enumValue: /^[A-Z_]{1,40}$/,
} as const;

/** Free text keeps its line breaks, as `\n` only: no carriage returns, tabs or other control characters, nothing at either end to trim. */
const NON_CANONICAL_TEXT = /^\s|\s$|[\u0000-\u0009\u000b-\u001f\u007f\u2028\u2029]/;

/**
 * Turns user-typed free text into its canonical form: CRLF and CR become LF, tabs become spaces,
 * other control characters are dropped, and the ends are trimmed. Done once, before signing.
 */
export function canonicalText(raw: string): string {
  return raw
    .replace(/\r\n?|[\u2028\u2029]/g, '\n')
    .replace(/\t/g, ' ')
    .replace(/[\u0000-\u0009\u000b-\u001f\u007f]/g, '')
    .trim();
}

type Loose = { readonly [field: string]: unknown };
const field = (value: unknown, name: string): unknown => (typeof value === 'object' && value !== null ? (value as Loose)[name] : undefined);

/**
 * Why `facts` is not in canonical form, or null when it is. Takes anything shaped like the facts,
 * so Gate can ask it of a payload before its decoder has normalised anything. Only the spelling of
 * string fields is judged here; types and presence are the decoder's job.
 */
export function canonicalFactsProblem(facts: unknown): string | null {
  const key = field(facts, 'key');
  const checks: [string, unknown, RegExp | 'text'][] = [
    ['key.workspaceUuid', field(key, 'workspaceUuid'), CANONICAL.uuid],
    ['key.repoUuid', field(key, 'repoUuid'), CANONICAL.uuid],
    ['key.headSha', field(key, 'headSha'), CANONICAL.sha],
    ['type', field(facts, 'type'), CANONICAL.enumValue],
    ['decidedAt', field(facts, 'decidedAt'), CANONICAL.timestamp],
    ['accountId', field(facts, 'accountId'), CANONICAL.accountId],
  ];
  if (field(facts, 'type') === 'SIGNOFF') {
    checks.push(['spaceKey', field(facts, 'spaceKey'), CANONICAL.spaceKey], ['authorization', field(facts, 'authorization'), CANONICAL.enumValue]);
  } else {
    checks.push(
      ['acceptedAs', field(facts, 'acceptedAs'), CANONICAL.enumValue],
      ['issueKey', field(facts, 'issueKey'), CANONICAL.issueKey],
      ['justification', field(facts, 'justification'), 'text'],
    );
  }
  // A field of the wrong type is left to the schema decoder, which reports it as malformed.
  for (const [name, value, rule] of checks) {
    if (typeof value !== 'string') continue;
    if (rule === 'text' ? NON_CANONICAL_TEXT.test(value) : !rule.test(value)) return `${name} is not in canonical form`;
  }
  return null;
}

/** Thrown rather than signed: a MAC over a second spelling would be a second valid attestation. */
export class NonCanonicalFactsError extends Error {
  override readonly name = 'NonCanonicalFactsError';
}

export function attest(facts: AttestedFacts, key: SigningKey): Attestation {
  const problem = canonicalFactsProblem(facts);
  if (problem !== null) throw new NonCanonicalFactsError(`refusing to attest: ${problem}`);
  return { keyId: key.id, mac: sealOf('attestation', { ...facts, key: bare(facts.key) }, key) };
}

/** Fails closed on facts that are not in canonical form, whatever the MAC says. */
export function attestationHolds(facts: AttestedFacts, attestation: Attestation | undefined, keys: readonly SigningKey[]): boolean {
  const key = keys.find((candidate) => candidate.id === attestation?.keyId);
  if (attestation === undefined || key === undefined) return false;
  if (canonicalFactsProblem(facts) !== null) return false;
  return sealMatches('attestation', { ...facts, key: bare(facts.key) }, key, attestation.mac);
}

export function factsOf(decision: Omit<Decision & { type: 'SIGNOFF' }, 'attestation'> | Omit<Decision & { type: 'RISK_ACCEPTED' }, 'attestation'>): AttestedFacts {
  const { key, decidedAt } = decision;
  return decision.type === 'SIGNOFF'
    ? { type: 'SIGNOFF', key, decidedAt, spaceKey: decision.spaceKey, accountId: decision.signer.accountId, authorization: decision.authorization }
    : {
        type: 'RISK_ACCEPTED',
        key,
        decidedAt,
        accountId: decision.acceptedBy.accountId,
        acceptedAs: decision.acceptedAs,
        justification: decision.justification,
        issueKey: decision.ticket.issueKey,
      };
}

/**
 * Why a decision as it arrived on the wire is not in canonical form, or null. Reads the raw JSON,
 * so a spelling the decoder would quietly fix (case, braces, whitespace) is refused instead.
 */
export function canonicalDecisionProblem(raw: unknown): string | null {
  const type = field(raw, 'type');
  const person = field(raw, type === 'SIGNOFF' ? 'signer' : 'acceptedBy');
  return canonicalFactsProblem({
    type,
    key: field(raw, 'key'),
    decidedAt: field(raw, 'decidedAt'),
    accountId: field(person, 'accountId'),
    ...(type === 'SIGNOFF'
      ? { spaceKey: field(raw, 'spaceKey'), authorization: field(raw, 'authorization') }
      : { acceptedAs: field(raw, 'acceptedAs'), justification: field(raw, 'justification'), issueKey: field(field(raw, 'ticket'), 'issueKey') }),
  });
}

/**
 * Why a verdict as it arrived on the wire is not in canonical form, or null. Pass `decoded` once the
 * schema has accepted it: the decoder is the canonicaliser, so a verdict is canonical only if decoding
 * left it byte-for-byte unchanged. Any field it lower-cased, unwrapped or dropped is a second spelling.
 */
export function canonicalVerdictProblem(raw: unknown, decoded?: unknown): string | null {
  const key = field(raw, 'key');
  const checks: [string, unknown, RegExp][] = [
    ['key.workspaceUuid', field(key, 'workspaceUuid'), CANONICAL.uuid],
    ['key.repoUuid', field(key, 'repoUuid'), CANONICAL.uuid],
    ['key.headSha', field(key, 'headSha'), CANONICAL.sha],
    ['analyzedAt', field(raw, 'analyzedAt'), CANONICAL.timestamp],
  ];
  for (const [name, value, rule] of checks) {
    if (typeof value === 'string' && !rule.test(value)) return `${name} is not in canonical form`;
  }
  if (decoded !== undefined && stableJson(raw) !== stableJson(decoded)) return 'verdict is not in canonical form: decoding would change it';
  return null;
}

/**
 * The whole verdict is attested, so nothing in a stored one can be relaxed later: not the list
 * of spaces, the approvals each needs, nor who is on a roster.
 */
export function attestVerdict(verdict: Verdict, key: SigningKey): Verdict {
  if (verdict.status === 'FAILED') return verdict;
  const problem = canonicalVerdictProblem(verdict);
  if (problem !== null) throw new NonCanonicalFactsError(`refusing to attest: ${problem}`);
  const { attestation: _previous, ...facts } = verdict;
  return { ...facts, attestation: { keyId: key.id, mac: sealOf('attestation', { type: 'VERDICT', verdict: facts }, key) } };
}

export function verdictAttested(verdict: CompleteVerdict, keys: readonly SigningKey[]): boolean {
  const { attestation, ...facts } = verdict;
  const key = keys.find((candidate) => candidate.id === attestation?.keyId);
  if (canonicalVerdictProblem(verdict) !== null) return false;
  return attestation !== undefined && key !== undefined && sealMatches('attestation', { type: 'VERDICT', verdict: facts }, key, attestation.mac);
}

/** Everything a live roster answer binds: which commit, which request, when, and every result. */
export type RosterCheckFacts = Omit<RosterCheckResponse, 'v' | 'attestation'>;

function rosterCheckPayload({ key, nonce, checkedAt, results }: RosterCheckFacts): unknown {
  return {
    type: 'ROSTER_CHECK',
    key: bare(key),
    nonce,
    checkedAt,
    results: results.map(({ spaceKey, accountId, status }) => ({ spaceKey, accountId, status })),
  };
}

/** Why a roster answer is not in canonical form, or null. Checked before signing and before verifying. */
export function canonicalRosterCheckProblem(facts: RosterCheckFacts): string | null {
  const checks: [string, unknown, RegExp][] = [
    ['key.workspaceUuid', facts.key.workspaceUuid, CANONICAL.uuid],
    ['key.repoUuid', facts.key.repoUuid, CANONICAL.uuid],
    ['key.headSha', facts.key.headSha, CANONICAL.sha],
    ['checkedAt', facts.checkedAt, CANONICAL.timestamp],
  ];
  facts.results.forEach((result, index) => {
    checks.push(
      [`results[${index}].spaceKey`, result.spaceKey, CANONICAL.spaceKey],
      [`results[${index}].accountId`, result.accountId, CANONICAL.accountId],
      [`results[${index}].status`, result.status, CANONICAL.enumValue],
    );
  });
  for (const [name, value, rule] of checks) {
    if (typeof value !== 'string' || !rule.test(value)) return `${name} is not in canonical form`;
  }
  return null;
}

/**
 * RIPPLE-V3/V8: Brain's answer to "is each of these signers on their space's live roster now?".
 * Sealed so that Gate acts only on an answer the paired Brain gave to this very request.
 */
export function attestRosterCheck(facts: RosterCheckFacts, key: SigningKey): Attestation {
  const problem = canonicalRosterCheckProblem(facts);
  if (problem !== null) throw new NonCanonicalFactsError(`refusing to attest: ${problem}`);
  return { keyId: key.id, mac: sealOf('attestation', rosterCheckPayload(facts), key) };
}

/** Fails closed on an unknown key, a non-canonical answer or a MAC that does not match. */
export function rosterCheckAttested(response: RosterCheckResponse, keys: readonly SigningKey[]): boolean {
  const { attestation, v: _v, ...facts } = response;
  const key = keys.find((candidate) => candidate.id === attestation.keyId);
  if (key === undefined || canonicalRosterCheckProblem(facts) !== null) return false;
  return sealMatches('attestation', rosterCheckPayload(facts), key, attestation.mac);
}
