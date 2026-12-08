/**
 * Forge storage for Reprobase settings and CLI tokens, and the HTTPS client for Live mode. The
 * Live secret is a Forge secret: written here, read only to sign a request, never returned.
 */
import { fetch } from '@forge/api';
import { kvs } from '@forge/kvs';
import { err, errorMessage, ok, type Result } from '@ripple/contracts';
import { CAPSULE_TOKEN_STORAGE, type CapsuleTokenRecord, type CapsuleTokenStore } from '../capsule-tokens.ts';
import type { LiveHttp } from '../live-source.ts';
import { DEFAULT_REPROBASE_CONFIG, LIVE_SECRET_KEY, REPROBASE_CONFIG_KEY, type ReprobaseConfig, type ReprobaseConfigStore } from '../reprobase-config.ts';
import { tokenStore } from './token-store.ts';

export const reprobaseConfigStore: ReprobaseConfigStore = {
  async getConfig(): Promise<ReprobaseConfig> {
    return (await kvs.get<ReprobaseConfig>(REPROBASE_CONFIG_KEY)) ?? DEFAULT_REPROBASE_CONFIG;
  },
  async putConfig(config: ReprobaseConfig): Promise<void> {
    await kvs.set(REPROBASE_CONFIG_KEY, config);
  },
  async hasSecret(): Promise<boolean> {
    return (await kvs.getSecret<string>(LIVE_SECRET_KEY)) !== undefined;
  },
  async putSecret(secret: string): Promise<void> {
    await kvs.setSecret(LIVE_SECRET_KEY, secret);
  },
};

export const capsuleTokenStore: CapsuleTokenStore = {
  async getToken(id: string): Promise<CapsuleTokenRecord | null> {
    return (await kvs.get<CapsuleTokenRecord>(CAPSULE_TOKEN_STORAGE.token(id))) ?? null;
  },
  async putToken(record: CapsuleTokenRecord): Promise<void> {
    await kvs.set(CAPSULE_TOKEN_STORAGE.token(record.id), record);
  },
  async listTokenIds(): Promise<readonly string[]> {
    return (await kvs.get<readonly string[]>(CAPSULE_TOKEN_STORAGE.index)) ?? [];
  },
  async putTokenIds(ids: readonly string[]): Promise<void> {
    await kvs.set(CAPSULE_TOKEN_STORAGE.index, ids);
  },
  // Same write-once markers as agent tokens; the names differ by kind.
  claimOnce: (name: string) => tokenStore.claimOnce(name),
};

/** Larger answers are refused rather than read: a population of 5000 states fits well within this. */
const MAX_RESPONSE_BYTES = 8 * 1024 * 1024;

/**
 * Needs an `external.fetch.backend` entry for the export's host in manifest.yml, which Brain does
 * not declare yet (docs/platform-checks.md 4.4): until it does, every Live call fails and says so.
 */
export function liveHttp(baseUrl: string): LiveHttp {
  const call = async (path: string, init: { readonly method: 'GET' | 'POST'; readonly body?: string }): Promise<Result<unknown, string>> => {
    try {
      const secret = await kvs.getSecret<string>(LIVE_SECRET_KEY);
      if (secret === undefined) return err('no Live secret is stored');
      const response = await fetch(`${baseUrl}${path}`, {
        method: init.method,
        headers: { Authorization: `Bearer ${secret}`, Accept: 'application/json', ...(init.body === undefined ? {} : { 'Content-Type': 'application/json' }) },
        ...(init.body === undefined ? {} : { body: init.body }),
      });
      if (!response.ok) return err(`HTTP ${response.status}`);
      const declared = Number(response.headers.get('content-length') ?? '0');
      if (declared > MAX_RESPONSE_BYTES) return err('the answer was too large');
      const text = await response.text();
      if (text.length > MAX_RESPONSE_BYTES) return err('the answer was too large');
      return ok(JSON.parse(text) as unknown);
    } catch (cause) {
      return err(errorMessage(cause));
    }
  };
  return {
    get: (path) => call(path, { method: 'GET' }),
    post: (path, body) => call(path, { method: 'POST', body: JSON.stringify(body) }),
  };
}
