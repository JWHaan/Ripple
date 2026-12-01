/**
 * Brain's sealed audit log. Each event is HMAC-sealed under the pairing key it was written
 * with, so an entry cannot be edited without the secret. Events are written with
 * FAIL_IF_EXISTS (one key per event), so nothing is overwritten.
 */
import { isoNow, sealMatches, sealOf, type IsoTimestamp, type SigningKey } from '@ripple/contracts';
import type { BrainStore } from './ports.ts';
import type { AuditDetail, BrainAuditEvent, BrainAuditKind } from './types.ts';

/** Pure: the sealed event for `kind`, under `key`. */
export function sealedEvent(kind: BrainAuditKind, detail: AuditDetail, key: SigningKey, at: IsoTimestamp): BrainAuditEvent {
  const body = { kind, at, detail, keyId: key.id };
  return { ...body, seal: sealOf('audit', body, key) };
}

export function auditHolds(event: BrainAuditEvent, key: SigningKey): boolean {
  const { seal, ...body } = event;
  return sealMatches('audit', body, key, seal);
}

/**
 * Writes one sealed entry. With no key yet (nothing paired) there is nothing to seal with, so
 * the event is logged to the console only; callers say so in their message. With an `id`, the same
 * entry can be written again, by whoever finds it missing, without there being two.
 */
export async function audit(store: BrainStore, key: SigningKey | null, kind: BrainAuditKind, detail: AuditDetail, now: Date, id?: string): Promise<void> {
  if (key === null) {
    console.log(`brain audit (unsealed, not paired): ${kind} ${JSON.stringify(detail)}`);
    return;
  }
  const event = sealedEvent(kind, detail, key, isoNow(now));
  await store.appendAudit(event, id);
  console.log(`brain audit: ${kind} ${JSON.stringify(detail)}`);
}
