/**
 * Integrity checks Gate applies to what it stores: sealed audit events, and the attestations
 * Brain puts on every sign-off and accepted risk. All of them are HMACs under the pairing key,
 * so a stored value that no longer matches its seal has been changed after it was written.
 */
import {
  attestationHolds,
  factsOf,
  sealMatches,
  sealOf,
  type AnalysisKey,
  type SigningKey,
} from '@ripple/contracts';
import type { AuditEvent, RiskExceptionRecord, SignoffRecord } from './types.ts';

/** An audit event before sealing. */
export type UnsealedAuditEvent = AuditEvent extends infer E ? (E extends unknown ? Omit<E, 'seal' | 'keyId'> : never) : never;

export function sealAudit(event: UnsealedAuditEvent, key: SigningKey): AuditEvent {
  const body = { ...event, keyId: key.id };
  return { ...body, seal: sealOf('audit', body, key) } as AuditEvent;
}

export function auditSealHolds(event: AuditEvent, keys: readonly SigningKey[]): boolean {
  const { seal, ...body } = event;
  const key = keys.find((candidate) => candidate.id === event.keyId);
  return key !== undefined && sealMatches('audit', body, key, seal);
}

/** Whether a stored sign-off still matches the decision Brain attested for this commit. */
export function signoffAttested(key: AnalysisKey, signoff: SignoffRecord, keys: readonly SigningKey[]): boolean {
  return attestationHolds(
    factsOf({
      type: 'SIGNOFF',
      key,
      decidedAt: signoff.signedAt,
      spaceKey: signoff.spaceKey,
      signer: signoff.signer,
      authorization: signoff.authorization,
    }),
    signoff.attestation,
    keys,
  );
}

/** Whether a stored accepted-risk exception still matches the decision Brain attested for this commit. */
export function exceptionAttested(key: AnalysisKey, exception: RiskExceptionRecord, keys: readonly SigningKey[]): boolean {
  return attestationHolds(
    factsOf({
      type: 'RISK_ACCEPTED',
      key,
      decidedAt: exception.acceptedAt,
      acceptedBy: exception.acceptedBy,
      acceptedAs: exception.acceptedAs,
      justification: exception.justification,
      dueDate: exception.dueDate,
      ticket: exception.ticket,
    }),
    exception.attestation,
    keys,
  );
}
