/**
 * Reprobase's mode. Demo Lab reads Ledgerly in-process. Live reads the site's own state export
 * (docs/state-format.md, "Live mode protocol") with a shared secret kept in Forge secret storage.
 * Pure: validation only.
 */
import { decodeValue, err, ok, type Result } from '@ripple/contracts';
import { z } from 'zod';
import type { ReprobaseMode } from './ui-contract.ts';

export interface ReprobaseConfig {
  readonly mode: ReprobaseMode;
  /** Base URL of the state export, without a trailing slash. Empty when not set. */
  readonly exportUrl: string;
}

export const DEFAULT_REPROBASE_CONFIG: ReprobaseConfig = { mode: 'DEMO_LAB', exportUrl: '' };
export const REPROBASE_CONFIG_KEY = 'reprobase:config';
export const LIVE_SECRET_KEY = 'reprobase:live-secret';
export const MIN_LIVE_SECRET = 32;
export const MAX_LIVE_SECRET = 256;

export interface ReprobaseConfigStore {
  getConfig(): Promise<ReprobaseConfig>;
  putConfig(config: ReprobaseConfig): Promise<void>;
  hasSecret(): Promise<boolean>;
  putSecret(secret: string): Promise<void>;
}

/** https only, no credentials, query or fragment in it: the secret travels in a header, nowhere else. */
export function parseExportUrl(raw: string): Result<string, string> {
  const text = raw.trim();
  if (text === '') return ok('');
  if (text.length > 300) return err('the export URL is longer than 300 characters');
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    return err('the export URL is not a URL');
  }
  if (url.protocol !== 'https:') return err('the export URL must start with https://');
  if (url.username !== '' || url.password !== '') return err('the export URL must not contain a user name or password');
  if (url.search !== '' || url.hash !== '') return err('the export URL must not have a query or fragment');
  return ok(`${url.origin}${url.pathname}`.replace(/\/+$/, ''));
}

const request = z.strictObject({
  mode: z.enum(['DEMO_LAB', 'LIVE']),
  exportUrl: z.string().max(400),
  secret: z.string().max(MAX_LIVE_SECRET).nullable(),
});

export interface ModeChange {
  readonly config: ReprobaseConfig;
  /** A new secret to store, or null to keep the stored one. */
  readonly secret: string | null;
}

/** Live mode needs an export URL and a secret, either new or already stored. */
export function parseModeChange(raw: unknown, secretStored: boolean): Result<ModeChange, string> {
  const decoded = decodeValue(request, raw);
  if (!decoded.ok) return err(decoded.error.message);
  const url = parseExportUrl(decoded.value.exportUrl);
  if (!url.ok) return url;
  const secret = decoded.value.secret === null || decoded.value.secret === '' ? null : decoded.value.secret;
  if (secret !== null && (secret.length < MIN_LIVE_SECRET || /\s/.test(secret))) return err(`the secret must be at least ${MIN_LIVE_SECRET} characters, without spaces`);
  if (decoded.value.mode === 'LIVE') {
    if (url.value === '') return err('Live mode needs the export URL');
    if (secret === null && !secretStored) return err('Live mode needs the shared secret');
  }
  return ok({ config: { mode: decoded.value.mode, exportUrl: url.value }, secret });
}
