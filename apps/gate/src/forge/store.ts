/** Forge KVS adapter. Values are only ever written by this app, so reads are trusted; integrity is checked by seals and attestations. */
import { kvs } from '@forge/kvs';
import { claimPeriods, isoNow, stableJson, type AnalysisKey, type PrRef, type SpaceKey } from '@ripple/contracts';
import type { GateStore, PairingStore } from '../ports.ts';
import { hasVerdict, approvalsOf, withSignoffs } from '../state.ts';
import { signoffSlotLimit, type StoredSignoff } from '../signoffs.ts';
import {
  DISPATCH_CLAIM_TTL_SECONDS,
  GATE_STORAGE,
  PENDING_STALE_MS,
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
      // FAIL_IF_EXISTS surfaces as an API error, and so does an answer that got lost: only the slot
      // itself says whether it holds this very sign-off, another one, or nothing.
      const stored = await kvs.get<SignoffRecord>(slotKey);
      if (stored !== undefined) return stableJson(stored) === stableJson(signoff);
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
  async getDestination(key: AnalysisKey): Promise<string | null> {
    return (await kvs.get<DestinationBinding>(GATE_STORAGE.destination(key)))?.branch ?? null;
  },
  async claimDispatch(key: AnalysisKey, attempt: number): Promise<boolean> {
    const now = new Date();
    const claim: DispatchClaim = { attempt, claimedAt: isoNow(now) };
    // Two callers less than a period apart share at least one name. Names never come back, because
    // Forge may keep counting an expired one as taken for two days.
    for (const period of claimPeriods(now.getTime(), PENDING_STALE_MS)) {
      const claimKey = GATE_STORAGE.claim(key, attempt, period);
      try {
        await kvs.set(claimKey, claim, { keyPolicy: 'FAIL_IF_EXISTS', ttl: { value: DISPATCH_CLAIM_TTL_SECONDS * 2, unit: 'SECONDS' } });
      } catch (cause) {
        // FAIL_IF_EXISTS surfaces as an API error; only treat it as "lost" if the claim is really there.
        if ((await kvs.get<DispatchClaim>(claimKey)) !== undefined) return false;
        throw cause;
      }
    }
    return true;
  },
  async appendAudit(event: AuditEvent): Promise<void> {
    // Write-once: an audit event is never overwritten, so a seal cannot be replaced.
    const key = GATE_STORAGE.audit(event);
    try {
      await kvs.set(key, event, { keyPolicy: 'FAIL_IF_EXISTS' });
    } catch (cause) {
      const stored = await kvs.get<AuditEvent>(key);
      if (stored === undefined || stableJson(stored) !== stableJson(event)) throw cause;
    }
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
