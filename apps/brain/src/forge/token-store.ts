/**
 * Forge storage adapter for agent credentials and their rate limit. Kept apart from store.ts so
 * that the protocol layer can reach tokens and nothing else. Records hold a hash, not the secret.
 */
import { randomUUID } from 'node:crypto';
import { kvs } from '@forge/kvs';
import type { AgentTokenStore } from '../ports.ts';
import { BRAIN_STORAGE, type AgentTokenRecord } from '../types.ts';

export const tokenStore: AgentTokenStore = {
  async getToken(id: string): Promise<AgentTokenRecord | null> {
    return (await kvs.get<AgentTokenRecord>(BRAIN_STORAGE.agentToken(id))) ?? null;
  },
  async putToken(record: AgentTokenRecord): Promise<void> {
    await kvs.set(BRAIN_STORAGE.agentToken(record.id), record);
  },
  async listTokenIds(): Promise<readonly string[]> {
    return (await kvs.get<readonly string[]>(BRAIN_STORAGE.agentTokenIndex)) ?? [];
  },
  async putTokenIds(ids: readonly string[]): Promise<void> {
    await kvs.set(BRAIN_STORAGE.agentTokenIndex, ids);
  },
  async claimOnce(name: string): Promise<boolean> {
    const claim = { claimedAt: new Date().toISOString(), by: randomUUID() };
    try {
      // Every name carries its minute, so none is ever claimed again and late expiry is harmless.
      await kvs.set(name, claim, { keyPolicy: 'FAIL_IF_EXISTS', ttl: { value: 1, unit: 'DAYS' } });
      return true;
    } catch (cause) {
      // Forge reports a clash as an error; anything else must not pass for a lost claim.
      const stored = await kvs.get<typeof claim>(name);
      if (stored !== undefined) return stored.by === claim.by;
      throw cause;
    }
  },
};
