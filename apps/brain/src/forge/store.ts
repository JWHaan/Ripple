/**
 * Forge storage adapter. Secrets (pairing, offer) use Forge secrets; everything else is KVS.
 * Markers and events are written with FAIL_IF_EXISTS, so a second writer loses instead of
 * overwriting.
 */
import { kvs } from '@forge/kvs';
import { parseIsoTimestamp, type AccountId, type AnalysisKey, type CommitSha, type IsoTimestamp, type JiraIssueKey, type PrRef, type SpaceKey } from '@ripple/contracts';
import type { BrainStore } from '../ports.ts';
import { DEFAULT_SETTINGS, BRAIN_STORAGE, MAX_PETITIONS_PER_PR, MAX_PETITION_ATTEMPTS, MAX_SPONSORS, type AnalysisRecord, type BrainAuditEvent, type ConsentRecord, type ConsentTaskRecord, type FinishedAnalysis, type PairingOffer, type PairingRecord, type PetitionRecord, type RiskExceptionRecord, type RosterEstimate } from '../types.ts';
import type { AdminSettings } from '../ui-contract.ts';
import { randomUUID } from 'node:crypto';

/** Writes only if nothing is stored under `key`, and returns what then is. Forge reports a clash as an error, so it is read after one. */
async function claimed<T>(key: string, value: T): Promise<T> {
  try {
    await kvs.set(key, value, { keyPolicy: 'FAIL_IF_EXISTS' });
    return value;
  } catch (cause) {
    const stored = await kvs.get<T>(key);
    if (stored !== undefined) return stored;
    throw cause;
  }
}

async function claimSecret(key: string, value: { readonly claimedAt: string; readonly by: string }): Promise<boolean> {
  try {
    await kvs.setSecret(key, value, { keyPolicy: 'FAIL_IF_EXISTS' });
    return true;
  } catch (cause) {
    const stored = await kvs.getSecret<{ readonly by?: string }>(key);
    if (stored !== undefined) return stored.by === value.by;
    throw cause;
  }
}

export const store: BrainStore = {
  async getAnalysis(key: AnalysisKey): Promise<AnalysisRecord | null> {
    return (await kvs.get<FinishedAnalysis>(BRAIN_STORAGE.finished(key))) ?? (await kvs.get<AnalysisRecord>(BRAIN_STORAGE.analysis(key))) ?? null;
  },
  async finishAnalysis(record: FinishedAnalysis): Promise<FinishedAnalysis> {
    return claimed(BRAIN_STORAGE.finished(record.key), record);
  },
  async putAnalysis(record: AnalysisRecord): Promise<void> {
    await kvs.set(BRAIN_STORAGE.analysis(record.key), record);
  },
  async getException(key: AnalysisKey): Promise<RiskExceptionRecord | null> {
    return (await kvs.get<RiskExceptionRecord>(BRAIN_STORAGE.exception(key))) ?? null;
  },
  async putException(record: RiskExceptionRecord): Promise<void> {
    await kvs.set(BRAIN_STORAGE.exception(record.key), record);
  },
  async getRisk(issueKey: JiraIssueKey): Promise<RiskExceptionRecord | null> {
    return (await kvs.get<RiskExceptionRecord>(BRAIN_STORAGE.risk(issueKey))) ?? null;
  },
  async putRisk(issueKey: JiraIssueKey, record: RiskExceptionRecord): Promise<void> {
    await kvs.set(BRAIN_STORAGE.risk(issueKey), record);
  },
  async getConsentTask(prKey: string, spaceKey: SpaceKey): Promise<ConsentTaskRecord | null> {
    return (await kvs.get<ConsentTaskRecord>(BRAIN_STORAGE.consentTask(prKey, spaceKey))) ?? null;
  },
  async claimConsentTask(record: ConsentTaskRecord): Promise<ConsentTaskRecord> {
    return claimed(BRAIN_STORAGE.consentTask(record.prKey, record.spaceKey), record);
  },
  async getConsent(issueKey: JiraIssueKey): Promise<ConsentRecord | null> {
    return (await kvs.get<ConsentRecord>(BRAIN_STORAGE.consent(issueKey))) ?? null;
  },
  async putConsent(record: ConsentRecord): Promise<void> {
    await kvs.set(BRAIN_STORAGE.consent(record.issueKey), record);
  },
  async getSettings(): Promise<AdminSettings> {
    return (await kvs.get<AdminSettings>(BRAIN_STORAGE.settings)) ?? DEFAULT_SETTINGS;
  },
  async putSettings(settings: AdminSettings): Promise<void> {
    await kvs.set(BRAIN_STORAGE.settings, settings);
  },
  async getPairing(): Promise<PairingRecord | null> {
    return (await kvs.getSecret<PairingRecord>(BRAIN_STORAGE.pairing)) ?? null;
  },
  async putPairing(record: PairingRecord): Promise<void> {
    await kvs.setSecret(BRAIN_STORAGE.pairing, record);
  },
  async deletePairing(): Promise<void> {
    await kvs.deleteSecret(BRAIN_STORAGE.pairing);
  },
  async getOffer(): Promise<PairingOffer | null> {
    return (await kvs.getSecret<PairingOffer>(BRAIN_STORAGE.offer)) ?? null;
  },
  async putOffer(offer: PairingOffer): Promise<void> {
    await kvs.setSecret(BRAIN_STORAGE.offer, offer);
  },
  async deleteOffer(): Promise<void> {
    await kvs.deleteSecret(BRAIN_STORAGE.offer);
  },
  async claimOnce(name: string): Promise<boolean> {
    // `by` tells this claim from another: the answer to a write that succeeded can get lost.
    return claimSecret(name, { claimedAt: new Date().toISOString(), by: randomUUID() });
  },
  async claimedAt(name: string): Promise<IsoTimestamp | null> {
    const claim = await kvs.getSecret<{ readonly claimedAt: string }>(name);
    return claim === undefined ? null : parseIsoTimestamp(claim.claimedAt);
  },
  async appendAudit(event: BrainAuditEvent, id: string = randomUUID()): Promise<void> {
    await claimed(BRAIN_STORAGE.audit(`${event.at}:${id}`), event);
  },
  async getPetitions(key: AnalysisKey, spaceKey: SpaceKey): Promise<readonly PetitionRecord[]> {
    const attempts: PetitionRecord[] = [];
    // Attempts are opened in order, so the first that is missing ends the list. `get` is strongly consistent.
    for (let attempt = 1; attempt <= MAX_PETITION_ATTEMPTS; attempt += 1) {
      const record = await kvs.get<PetitionRecord>(BRAIN_STORAGE.petition(key, spaceKey, attempt));
      if (record === undefined) break;
      attempts.push(record);
    }
    return attempts;
  },
  async openPetition(record: PetitionRecord): Promise<boolean> {
    // `by` tells this call's record from another's, should the answer to this write get lost.
    const mine = { ...record, by: randomUUID() };
    return (await claimed(BRAIN_STORAGE.petition(record.key, record.spaceKey, record.attempt), mine)).by === mine.by;
  },
  async putPetition(record: PetitionRecord): Promise<void> {
    await kvs.set(BRAIN_STORAGE.petition(record.key, record.spaceKey, record.attempt), record);
  },
  async rememberPetitioned(key: AnalysisKey, spaceKey: SpaceKey): Promise<boolean> {
    const known = await store.petitionedCommits(key, spaceKey);
    if (known.includes(key.headSha)) return true;
    for (let slot = known.length + 1; slot <= MAX_PETITIONS_PER_PR; slot += 1) {
      const entry = await claimed(BRAIN_STORAGE.petitioned(key, spaceKey, slot), { headSha: key.headSha });
      if (entry.headSha === key.headSha) return true;
    }
    return false;
  },
  async petitionedCommits(pr: PrRef, spaceKey: SpaceKey): Promise<readonly CommitSha[]> {
    const commits: CommitSha[] = [];
    for (let slot = 1; slot <= MAX_PETITIONS_PER_PR; slot += 1) {
      const entry = await kvs.get<{ readonly headSha: CommitSha }>(BRAIN_STORAGE.petitioned(pr, spaceKey, slot));
      if (entry === undefined) break;
      commits.push(entry.headSha);
    }
    return commits;
  },
  async sponsorsOf(key: AnalysisKey): Promise<readonly AccountId[]> {
    const sponsors: AccountId[] = [];
    // Slots are filled in order, so the first empty one ends the list. `get` is strongly consistent.
    for (let slot = 1; slot <= MAX_SPONSORS; slot += 1) {
      const entry = await kvs.get<{ readonly accountId: AccountId }>(BRAIN_STORAGE.sponsor(key, slot));
      if (entry === undefined) break;
      sponsors.push(entry.accountId);
    }
    return sponsors;
  },
  async addSponsor(key: AnalysisKey, accountId: AccountId, slot: number): Promise<boolean> {
    return (await claimed(BRAIN_STORAGE.sponsor(key, slot), { accountId })).accountId === accountId;
  },
  async getRosterEstimate(spaceKey: SpaceKey): Promise<RosterEstimate | null> {
    return (await kvs.get<RosterEstimate>(BRAIN_STORAGE.rosterEstimate(spaceKey))) ?? null;
  },
  async putRosterEstimate(estimate: RosterEstimate): Promise<void> {
    await kvs.set(BRAIN_STORAGE.rosterEstimate(estimate.spaceKey), estimate);
  },
};
