/** Forge KVS adapter. Values are only ever written by this app, so reads are trusted; integrity is checked by seals and attestations. */
import { kvs } from '@forge/kvs';
import { isoNow, type AnalysisKey, type PrRef, type SpaceKey } from '@ripple/contracts';
import type { GateStore, PairingStore } from '../ports.ts';
import { hasVerdict, approvalsOf, withSignoffs } from '../state.ts';
import { signoffSlotLimit, type StoredSignoff } from '../signoffs.ts';
import {
  DISPATCH_CLAIM_TTL_SECONDS,
  GATE_STORAGE,
  type AuditEvent,
  type DestinationBinding,
  type DispatchClaim,
  type GateRecord,
  type PairingRecord,
  type PrPointer,
  type SignoffRecord,
} from '../types.ts';

async function readSignoffs(key: AnalysisKey, spaceKey: SpaceKey, limit: number): Promise<readonly StoredSignoff[]> {
  const slots = Array.from({ length: limit }, (_, index) => index + 1);
  const found = await Promise.all(
    slots.map(async (slot): Promise<StoredSignoff | null> => {
      const signoff = await kvs.get<SignoffRecord>(GATE_STORAGE.signoffSlot(key, spaceKey, slot));
      return signoff === undefined ? null : { slot, signoff };
    }),
  );
  return found.filter((entry): entry is StoredSignoff => entry !== null);
}

export const store: GateStore = {
  async getPointer(pr: PrRef): Promise<PrPointer | null> {
    return (await kvs.get<PrPointer>(GATE_STORAGE.pointer(pr))) ?? null;
  },
  async setPointer(pointer: PrPointer): Promise<void> {
    await kvs.set(GATE_STORAGE.pointer(pointer.pr), pointer);
  },
  async getRecord(key: AnalysisKey): Promise<GateRecord | null> {
    const record = (await kvs.get<GateRecord>(GATE_STORAGE.record(key))) ?? null;
    if (record === null || !hasVerdict(record)) return record;
    const slots = await Promise.all(
      record.verdict.signoffRequirements.map((requirement) =>
        readSignoffs(key, requirement.spaceKey, signoffSlotLimit(approvalsOf(requirement))),
      ),
    );
    return withSignoffs(record, slots.flat().map((entry) => entry.signoff));
  },
  async putRecord(record: GateRecord): Promise<void> {
    await kvs.set(GATE_STORAGE.record(record.key), record);
  },
  readSignoffs,
  async writeSignoffSlot(key: AnalysisKey, spaceKey: SpaceKey, slot: number, signoff: SignoffRecord): Promise<boolean> {
    const slotKey = GATE_STORAGE.signoffSlot(key, spaceKey, slot);
    try {
      await kvs.set(slotKey, signoff, { keyPolicy: 'FAIL_IF_EXISTS' });
      return true;
    } catch (cause) {
      // FAIL_IF_EXISTS surfaces as an API error; only treat it as "taken" if the slot really holds something.
      if ((await kvs.get<SignoffRecord>(slotKey)) !== undefined) return false;
      throw cause;
    }
  },
  async bindDestination(key: AnalysisKey, branch: string): Promise<string> {
    const bindingKey = GATE_STORAGE.destination(key);
    const existing = await kvs.get<DestinationBinding>(bindingKey);
    if (existing !== undefined) return existing.branch;
    try {
      await kvs.set(bindingKey, { branch } satisfies DestinationBinding, { keyPolicy: 'FAIL_IF_EXISTS' });
      return branch;
    } catch (cause) {
      const winner = await kvs.get<DestinationBinding>(bindingKey);
      if (winner !== undefined) return winner.branch;
      throw cause;
    }
  },
  async claimDispatch(key: AnalysisKey, attempt: number): Promise<boolean> {
    const claimKey = GATE_STORAGE.claim(key, attempt);
    const claim: DispatchClaim = { attempt, claimedAt: isoNow(new Date()) };
    try {
      await kvs.set(claimKey, claim, { keyPolicy: 'FAIL_IF_EXISTS', ttl: { value: DISPATCH_CLAIM_TTL_SECONDS, unit: 'SECONDS' } });
      return true;
    } catch (cause) {
      // FAIL_IF_EXISTS surfaces as an API error; only treat it as "lost" if the claim is really there.
      if ((await kvs.get<DispatchClaim>(claimKey)) !== undefined) return false;
      throw cause;
    }
  },
  async appendAudit(event: AuditEvent): Promise<void> {
    // Write-once: an audit event is never overwritten, so a seal cannot be replaced.
    await kvs.set(GATE_STORAGE.audit(event), event, { keyPolicy: 'FAIL_IF_EXISTS' });
  },
};

/** The pairing is one KVS secret: secret storage keeps the paired key out of plain KVS reads. */
export const pairingStore: PairingStore = {
  async read(): Promise<PairingRecord | null> {
    return (await kvs.getSecret<PairingRecord>(GATE_STORAGE.activePairing)) ?? (await kvs.getSecret<PairingRecord>(GATE_STORAGE.pairing)) ?? null;
  },
  async writePending(record: PairingRecord): Promise<void> {
    await kvs.setSecret(GATE_STORAGE.pairing, record);
  },
  async activate(record: PairingRecord): Promise<boolean> {
    try {
      await kvs.setSecret(GATE_STORAGE.activePairing, record, { keyPolicy: 'FAIL_IF_EXISTS' });
    } catch (cause) {
      if ((await kvs.getSecret<PairingRecord>(GATE_STORAGE.activePairing)) !== undefined) return false;
      throw cause;
    }
    return true;
  },
  async clear(): Promise<void> {
    // The pending one first: a failure in between must not leave an old key able to answer.
    await kvs.deleteSecret(GATE_STORAGE.pairing);
    await kvs.deleteSecret(GATE_STORAGE.activePairing);
  },
};
