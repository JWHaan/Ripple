/**
 * Attestations: proof that Brain recorded one person's decision about one exact commit.
 *
 * These are HMACs under the pairing secret, so they show that a decision came from the paired
 * Jira app and was not altered afterwards. They are not personal signatures: no person holds a
 * key, and either paired app could compute one. Identity comes from the Forge invocation.
 */
import { createHmac, timingSafeEqual } from 'node:crypto';
import type { SigningKey } from './signing.ts';
import type { AnalysisKey, Attestation, CompleteVerdict, Decision, Verdict } from './types.ts';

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

export function sealMatches(label: 'attestation' | 'audit' | 'pairing', payload: unknown, key: SigningKey, seal: string): boolean {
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

export function attest(facts: AttestedFacts, key: SigningKey): Attestation {
  return { keyId: key.id, mac: sealOf('attestation', { ...facts, key: bare(facts.key) }, key) };
}

export function attestationHolds(facts: AttestedFacts, attestation: Attestation | undefined, keys: readonly SigningKey[]): boolean {
  const key = keys.find((candidate) => candidate.id === attestation?.keyId);
  if (attestation === undefined || key === undefined) return false;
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
 * The whole verdict is attested, so nothing in a stored one can be relaxed later: not the list
 * of spaces, the approvals each needs, nor who is on a roster.
 */
export function attestVerdict(verdict: Verdict, key: SigningKey): Verdict {
  if (verdict.status === 'FAILED') return verdict;
  const { attestation: _previous, ...facts } = verdict;
  return { ...facts, attestation: { keyId: key.id, mac: sealOf('attestation', { type: 'VERDICT', verdict: facts }, key) } };
}

export function verdictAttested(verdict: CompleteVerdict, keys: readonly SigningKey[]): boolean {
  const { attestation, ...facts } = verdict;
  const key = keys.find((candidate) => candidate.id === attestation?.keyId);
  return attestation !== undefined && key !== undefined && sealMatches('attestation', { type: 'VERDICT', verdict: facts }, key, attestation.mac);
}
