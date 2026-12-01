/**
 * Multi-approval sign-offs. Each space's sign-offs live in their own write-once slots, so two
 * people signing at the same moment cannot overwrite each other. Only the first `approvals`
 * DISTINCT people, in slot order, count; anyone else is stored but neither counted nor audited.
 */
import type { SignoffRecord } from './types.ts';

/** Slots beyond the approvals needed, so a lost race can still find a free one. */
export const SIGNOFF_SLOT_HEADROOM = 4;

export const signoffSlotLimit = (approvals: number): number => approvals + SIGNOFF_SLOT_HEADROOM;

export interface StoredSignoff {
  readonly slot: number;
  readonly signoff: SignoffRecord;
}

/** The first `approvals` distinct signers of one space, in slot order. */
export function countedEntries(entries: readonly StoredSignoff[], approvals: number): StoredSignoff[] {
  const seen = new Set<string>();
  const counted: StoredSignoff[] = [];
  for (const entry of entries) {
    if (counted.length >= approvals) break;
    if (seen.has(entry.signoff.signer.accountId)) continue;
    seen.add(entry.signoff.signer.accountId);
    counted.push(entry);
  }
  return counted;
}

export interface SignoffSlots {
  /** One space's stored entries, in slot order. */
  read(): Promise<readonly StoredSignoff[]>;
  /** Writes once, failing if the slot is taken. `false` = already taken. */
  write(slot: number, signoff: SignoffRecord): Promise<boolean>;
}

export type SignoffOutcome =
  /** This signer is now counted. Audit it. */
  | 'RECORDED'
  /** This signer already counts for the space. Nothing written. */
  | 'ALREADY_SIGNED'
  /** The space already has all the approvals it needs. Nothing written. */
  | 'NOT_NEEDED'
  /** Stored, but the approvals were filled by others first. Not counted, not audited. */
  | 'SURPLUS'
  /** No free slot left (every slot was taken by a racing writer). Nothing counted. */
  | 'FULL';

/**
 * Records one sign-off. The count is decided by a re-read after writing, so the order every
 * writer sees is the same order in storage.
 */
export async function recordSignoff(slots: SignoffSlots, signoff: SignoffRecord, approvals: number): Promise<SignoffOutcome> {
  const before = await slots.read();
  const counted = countedEntries(before, approvals);
  if (counted.some((entry) => entry.signoff.signer.accountId === signoff.signer.accountId)) return 'ALREADY_SIGNED';
  if (counted.length >= approvals) return 'NOT_NEEDED';

  const taken = new Set(before.map((entry) => entry.slot));
  let written: number | null = null;
  for (let slot = 1; slot <= signoffSlotLimit(approvals) && written === null; slot += 1) {
    if (taken.has(slot)) continue;
    if (await slots.write(slot, signoff)) written = slot;
    // Lost to the same person, signing twice at once? Then one slot is enough: a few of those would
    // otherwise leave none for anybody else.
    else if ((await slots.read()).some((entry) => entry.signoff.signer.accountId === signoff.signer.accountId)) return 'ALREADY_SIGNED';
  }
  if (written === null) return 'FULL';

  const after = countedEntries(await slots.read(), approvals);
  return after.some((entry) => entry.slot === written) ? 'RECORDED' : 'SURPLUS';
}
