/**
 * Pairing, Brain's side. Pure logic behind ports: the router and the admin resolver call these.
 *
 *   generateCode  admin asks for a connection string; one offer at a time, never while ACTIVE
 *   redeem        Gate's unsigned POST /v1/pair; every refusal is the same REFUSED
 *   confirm       Gate's signed POST /v1/pair/confirm; Brain pings Gate, verifies, goes ACTIVE
 *   unpair        admin; Gate is told first, unless force says otherwise
 *
 * Proofs are MACs over {step, workspaceUuid, nonce} under the pairing key, so each side shows
 * it holds the same secret without ever sending it.
 */
import { randomBytes, randomUUID } from 'node:crypto';
import {
  PAIRING_TTL_MS,
  MAX_PAIRING_ATTEMPTS,
  codeMatches,
  connectionString,
  err,
  isWebTriggerUrl,
  isoNow,
  ok,
  newKeyId,
  newPairingCode,
  newPairingSeed,
  pairedKey,
  sealMatches,
  sealOf,
  type PairProofRequest,
  type PairProofResponse,
  type PairRequest,
  type PairResponse,
  type Result,
  type WorkspaceUuid,
} from '@ripple/contracts';
import { audit } from './audit.ts';
import type { BrainDeps } from './ports.ts';
import { BRAIN_STORAGE, type PairingOffer, type PairingPhase, type PairingRecord } from './types.ts';

const newNonce = (): string => randomBytes(16).toString('hex');

export function phaseOf(record: PairingRecord | null): PairingPhase {
  return record === null ? 'UNPAIRED' : record.status;
}

/** Pure: does the request name the paired workspace? Null pairing names nothing. */
export function workspaceMatches(deps: Pick<BrainDeps, 'workspaceUuid'>, workspaceUuid: WorkspaceUuid): boolean {
  return deps.workspaceUuid !== null && deps.workspaceUuid === workspaceUuid;
}

export type GenerateFailure = 'ALREADY_PAIRED' | 'NOT_WEBTRIGGER';

export async function generateCode(deps: BrainDeps, brainUrl: string): Promise<Result<{ readonly connection: string; readonly expiresAt: string }, GenerateFailure>> {
  if (deps.pairing === 'ACTIVE') return err('ALREADY_PAIRED');
  if (!isWebTriggerUrl(brainUrl)) return err('NOT_WEBTRIGGER');
  const now = deps.now();
  const expiresAt = isoNow(new Date(now.getTime() + PAIRING_TTL_MS));
  const offer: PairingOffer = { id: randomUUID(), code: newPairingCode(), seed: newPairingSeed(), keyId: newKeyId(), expiresAt };
  // A new offer replaces the old one; its attempt and use markers are keyed by the old id and stay inert.
  await deps.store.putOffer(offer);
  console.log(`pairing code issued, valid until ${expiresAt}`);
  return ok({ connection: connectionString(brainUrl, offer.code), expiresAt });
}

/**
 * Redeems a code. Every refusal returns the same value, so the caller cannot tell which check
 * failed. The reason is logged, never returned.
 */
export async function redeem(deps: BrainDeps, request: PairRequest): Promise<Result<PairResponse, 'REFUSED'>> {
  const refuse = (why: string): Result<never, 'REFUSED'> => {
    console.log(`pairing refused: ${why}`);
    return err('REFUSED');
  };
  if (!isWebTriggerUrl(request.gateUrl)) return refuse('gate url is not a web trigger');
  const current = await deps.store.getPairing();
  if (current?.status === 'ACTIVE') return refuse('already paired');
  const offer = await deps.store.getOffer();
  if (offer === null) return refuse('no offer outstanding');
  // Checked here, not by storage: the KVS may keep an expired value for a while.
  if (deps.now().getTime() >= Date.parse(offer.expiresAt)) return refuse('offer expired');

  // Each guess spends a slot before it is compared, so concurrent guesses cannot exceed the limit.
  let slotClaimed = false;
  for (let n = 1; n <= MAX_PAIRING_ATTEMPTS && !slotClaimed; n += 1) {
    slotClaimed = await deps.store.claimOnce(BRAIN_STORAGE.attemptSlot(offer.id, n));
  }
  if (!slotClaimed) return refuse('no attempts left');
  if (!codeMatches(offer.code, request.code)) return refuse('wrong code');
  // Single use: of two correct redemptions racing, only one claims the marker.
  if (!(await deps.store.claimOnce(BRAIN_STORAGE.pairingUsed(offer.id)))) return refuse('offer already used');

  // The one it replaces is over before this one exists, and if it has become active meanwhile it stays.
  const replaced = await deps.store.getPairing();
  if (replaced?.status === 'ACTIVE') return refuse('already paired');
  if (replaced !== null) await deps.store.claimOnce(BRAIN_STORAGE.pairingEnded(replaced.key.id));
  const key = pairedKey(offer.seed, offer.keyId, request.workspaceUuid);
  await deps.store.putPairing({ status: 'PENDING', key, workspaceUuid: request.workspaceUuid, gateUrl: request.gateUrl, pairedAt: null });
  await deps.store.deleteOffer();
  await audit(deps.store, key, 'PAIRED', { keyId: key.id }, deps.now());
  return ok({ v: 'v1', keyId: key.id, secret: key.secret });
}

export type ConfirmFailure = 'NOT_PAIRED' | 'WRONG_WORKSPACE' | 'GATE_UNREACHABLE' | 'GATE_PROOF_WRONG';

/** Gate has redeemed the code and asks Brain to confirm. Brain proves itself, then checks Gate. */
export async function confirm(deps: BrainDeps, request: PairProofRequest): Promise<Result<PairProofResponse, ConfirmFailure>> {
  const record = await deps.store.getPairing();
  if (record === null) return err('NOT_PAIRED');
  if (request.workspaceUuid !== record.workspaceUuid) return err('WRONG_WORKSPACE');
  const proofFor = (step: 'confirm') => sealOf('pairing', { step, workspaceUuid: record.workspaceUuid, nonce: request.nonce }, record.key);
  if (record.status === 'ACTIVE') return ok({ v: 'v1', proof: proofFor('confirm') });

  const nonce = newNonce();
  const pinged = await deps.gate.ping({ v: 'v1', workspaceUuid: record.workspaceUuid, nonce });
  if (!pinged.ok) return err('GATE_UNREACHABLE');
  const proofOk = sealMatches('pairing', { step: 'ping', workspaceUuid: record.workspaceUuid, nonce }, record.key, pinged.value.proof);
  if (!proofOk) return err('GATE_PROOF_WRONG');

  // That answer may have taken its time, and whose it is. Since then the pairing may have been ended or
  // replaced: then this one is over, and must not come back.
  const current = await deps.store.getPairing();
  const ended = (await deps.store.claimedAt(BRAIN_STORAGE.pairingEnded(record.key.id))) !== null;
  if (ended || current === null || current.key.id !== record.key.id) return err('NOT_PAIRED');
  if (current.status === 'PENDING') await deps.store.putPairing({ ...record, status: 'ACTIVE', pairedAt: isoNow(deps.now()) });
  await audit(deps.store, record.key, 'PAIRING_CONFIRMED', { keyId: record.key.id }, deps.now());
  return ok({ v: 'v1', proof: proofFor('confirm') });
}

export type UnpairFailure = 'GATE_UNREACHABLE' | 'GATE_PROOF_WRONG';

/**
 * Brain's side of unpairing. Gate is asked first and must prove it deleted its pairing. If Gate
 * cannot be reached, nothing is deleted here unless `force` is set: otherwise Gate would still
 * sign with a key Brain no longer accepts, and the two sides would disagree silently.
 */
export async function unpair(deps: BrainDeps, force: boolean): Promise<Result<{ readonly gateConfirmed: boolean }, UnpairFailure>> {
  const record = await deps.store.getPairing();
  if (record === null) return ok({ gateConfirmed: true });
  const nonce = newNonce();
  const answered = await deps.gate.unpair({ v: 'v1', workspaceUuid: record.workspaceUuid, nonce });
  const gateConfirmed =
    answered.ok && sealMatches('pairing', { step: 'unpair', workspaceUuid: record.workspaceUuid, nonce }, record.key, answered.value.proof);
  if (!gateConfirmed && !force) {
    return err(answered.ok ? 'GATE_PROOF_WRONG' : 'GATE_UNREACHABLE');
  }
  await deps.store.claimOnce(BRAIN_STORAGE.pairingEnded(record.key.id));
  await audit(deps.store, record.key, 'UNPAIRED', { keyId: record.key.id, gateConfirmed }, deps.now());
  await deps.store.deletePairing();
  await deps.store.deleteOffer();
  return ok({ gateConfirmed });
}
