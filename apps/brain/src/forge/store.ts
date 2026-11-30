/**
 * Forge storage adapter. Secrets (pairing, offer) use Forge secrets; everything else is KVS.
 * Markers and events are written with FAIL_IF_EXISTS, so a second writer loses instead of
 * overwriting.
 */
import { kvs } from '@forge/kvs';
import type { AnalysisKey, JiraIssueKey, SpaceKey } from '@ripple/contracts';
import type { BrainStore } from '../ports.ts';
import { DEFAULT_SETTINGS, BRAIN_STORAGE, type AnalysisRecord, type BrainAuditEvent, type ConsentRecord, type ConsentTaskRecord, type PairingOffer, type PairingRecord, type RiskExceptionRecord } from '../types.ts';
import type { AdminSettings } from '../ui-contract.ts';
import { randomUUID } from 'node:crypto';

/** Writes only if nothing is stored under `key`. Forge reports a clash as an error, so check after it. */
async function claim(key: string, value: unknown): Promise<boolean> {
  try {
    await kvs.set(key, value, { keyPolicy: 'FAIL_IF_EXISTS' });
    return true;
  } catch (cause) {
    if ((await kvs.get(key)) !== undefined) return false;
    throw cause;
  }
}

async function claimSecret(key: string, value: unknown): Promise<boolean> {
  try {
    await kvs.setSecret(key, value, { keyPolicy: 'FAIL_IF_EXISTS' });
    return true;
  } catch (cause) {
    if ((await kvs.getSecret(key)) !== undefined) return false;
    throw cause;
  }
}

export const store: BrainStore = {
  async getAnalysis(key: AnalysisKey): Promise<AnalysisRecord | null> {
    return (await kvs.get<AnalysisRecord>(BRAIN_STORAGE.analysis(key))) ?? null;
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
  async putConsentTask(record: ConsentTaskRecord): Promise<void> {
    await kvs.set(BRAIN_STORAGE.consentTask(record.prKey, record.spaceKey), record);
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
    return claimSecret(name, { claimedAt: new Date().toISOString() });
  },
  async appendAudit(event: BrainAuditEvent): Promise<void> {
    const written = await claim(BRAIN_STORAGE.audit(`${event.at}:${randomUUID()}`), event);
    if (!written) throw new Error('audit entry id collided');
  },
};
