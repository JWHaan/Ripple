/**
 * Pairing: how the Jira app (Brain) and the Bitbucket app (Gate) come to share a secret.
 *
 *   1. A Jira admin asks Brain for a connection string: Brain's URL plus a one-time code.
 *   2. The Bitbucket admin pastes it; Gate redeems it at POST /v1/pair, the only unsigned route.
 *   3. Brain answers with a fresh secret bound to that workspace. The code is now spent.
 *   4. Gate stores it as PENDING and confirms with a signed call; Brain calls Gate back with
 *      the same secret before answering. Both directions proven, both sides become ACTIVE.
 *
 * Six characters are about 30 bits, so the code is protected by being short-lived, single-use
 * and limited to a handful of guesses in total, not by its length.
 */
import { hkdfSync, randomBytes, randomInt, timingSafeEqual } from 'node:crypto';
import type { SigningKey } from './signing.ts';
import type { WorkspaceUuid } from './types.ts';

export const PAIRING_TTL_MS = 15 * 60 * 1000;
export const MAX_PAIRING_ATTEMPTS = 5;
export const PAIRING_CODE_LENGTH = 6;
/** No 0/O or 1/I: the code may be read aloud. 32 symbols. */
const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

export const newPairingCode = (): string => Array.from({ length: PAIRING_CODE_LENGTH }, () => ALPHABET[randomInt(ALPHABET.length)]).join('');
export const newPairingSeed = (): string => randomBytes(32).toString('hex');
export const newKeyId = (): string => `pair-${randomBytes(6).toString('hex')}`;

export function codeMatches(expected: string, given: string): boolean {
  const a = Buffer.from(expected, 'utf8');
  const b = Buffer.from(given, 'utf8');
  return a.length === b.length && timingSafeEqual(a, b);
}

/** The shared secret is derived for one workspace, so it means nothing in another. */
export function pairedKey(seed: string, keyId: string, workspaceUuid: WorkspaceUuid): SigningKey {
  const secret = Buffer.from(hkdfSync('sha256', Buffer.from(seed, 'hex'), keyId, `ripple/pairing/v1/${workspaceUuid}`, 32));
  return { id: keyId, secret: secret.toString('hex') };
}

/** Only Forge web triggers may be called: this is what stops a pairing from naming any other host. */
const WEB_TRIGGER = /^https:\/\/[a-z0-9][a-z0-9-]*\.webtrigger\.atlassian\.app\/[A-Za-z0-9/_-]{1,400}$/;
export const isWebTriggerUrl = (url: string): boolean => WEB_TRIGGER.test(url);

export const connectionString = (brainUrl: string, code: string): string => `${brainUrl}#${code}`;

export function parseConnectionString(raw: string): { readonly brainUrl: string; readonly code: string } | null {
  const [brainUrl, code, ...rest] = raw.trim().split('#');
  if (brainUrl === undefined || code === undefined || rest.length > 0) return null;
  const normalised = code.toUpperCase();
  if (normalised.length !== PAIRING_CODE_LENGTH || [...normalised].some((c) => !ALPHABET.includes(c))) return null;
  return isWebTriggerUrl(brainUrl) ? { brainUrl, code: normalised } : null;
}
