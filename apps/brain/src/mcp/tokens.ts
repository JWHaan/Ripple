/**
 * Credentials for agents outside Atlassian: `rpl_<id>_<secret>`. The id names a record, the
 * secret proves it, and only the secret's hash is stored. A token does nothing but say who is
 * calling and which repositories they may know about; what they may do is decided elsewhere.
 *
 * The machinery (issuing under a cap, constant-time checks, revoking) is generic over the record,
 * so Reprobase's capsule CLI tokens (`rpb_`, capsule-tokens.ts) share it without sharing records.
 */
import { createHash, randomBytes, randomInt, timingSafeEqual } from 'node:crypto';
import {
  CONTRACT_VERSION,
  claimPeriods,
  decodeValue,
  err,
  getBlockingPoliciesInputSchema,
  isoNow,
  ok,
  type AccountId,
  type Result,
  type WorkspaceUuid,
} from '@ripple/contracts';
import { z } from 'zod';
import type { AgentTokenStore } from '../ports.ts';
import { BRAIN_STORAGE, type AgentTokenRecord } from '../types.ts';
import type { AgentTokenView } from '../ui-contract.ts';
import type { AgentPrincipal } from './ports.ts';

export const MAX_ACTIVE_TOKENS = 20;
export const CALLS_PER_MINUTE = 30;
/** Dead tokens stay listed for the record, but the admin page must not grow without end. */
const MAX_LISTED_TOKENS = 50;

const MINUTE_MS = 60_000;
const DAY_MS = 86_400_000;
const TOKEN_ID = /^[0-9a-f]{16}$/;
/** Reviewers read the label as the agent's name, so nothing invisible or direction-changing. */
const LABEL = /^(?!.*\p{M}{3})[^\u2800\u{1d159}\u{13441}\u{13442}\ufffc\p{C}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}]{1,60}$/u;
/** Names that would make a token look like something it is not, compared without spacing, case or accents. */
const RESERVED = ['ripple', 'atlassian', 'rovo', 'approved'];
const isReserved = (label: string): boolean => {
  const plain = label.normalize('NFKD').replace(/[^\p{L}\p{N}]/gu, '').toLowerCase();
  return RESERVED.some((name) => plain.includes(name));
};

/** A token's name as people will read it: printable, and not posing as Ripple or an approval. */
export const tokenLabelSchema = z
  .string()
  .trim()
  .regex(LABEL, 'must be 1 to 60 printable characters')
  .refine((label) => !isReserved(label), 'may not contain the words Ripple, Atlassian, Rovo or approved');

export const tokenDaysSchema = z.number('must be a whole number from 1 to 90').int('must be a whole number from 1 to 90').min(1, 'must be at least 1').max(90, 'must be at most 90');

/** What every kind of token record has. */
export interface TokenCore {
  readonly id: string;
  readonly secretHash: string;
  readonly expiresAt: string;
  readonly revokedAt: string | null;
}

/** Storage for one kind of token. AgentTokenStore is this for agent tokens. */
export interface TokenRecordStore<T extends TokenCore> {
  getToken(id: string): Promise<T | null>;
  putToken(record: T): Promise<void>;
  listTokenIds(): Promise<readonly string[]>;
  putTokenIds(ids: readonly string[]): Promise<void>;
  claimOnce(name: string): Promise<boolean>;
}

export interface TokenKind {
  /** `rpl` for agents, `rpb` for capsule CLIs. */
  readonly prefix: string;
  /** Names the one-issuer-at-a-time claims of this kind. */
  readonly turn: string;
  readonly maxActive: number;
}

export const AGENT_TOKENS: TokenKind = { prefix: 'rpl', turn: 'agent-token-turn', maxActive: MAX_ACTIVE_TOKENS };

const tokenPattern = (kind: TokenKind): RegExp => new RegExp(`^${kind.prefix}_([0-9a-f]{16})_([A-Za-z0-9_-]{43})$`);

/** `workspaceUuid` is the workspace of an ACTIVE pairing; null when there is none. */
export interface TokenContext {
  readonly now: () => Date;
  readonly workspaceUuid: WorkspaceUuid | null;
}

export type TokenStatus = AgentTokenView['status'];

const sha256 = (text: string): string => createHash('sha256').update(text, 'utf8').digest('hex');

/** Compared in constant time: how long a wrong guess takes must not say how close it was. */
function hashMatches(secret: string, storedHash: string): boolean {
  const given = Buffer.from(sha256(secret), 'hex');
  const stored = Buffer.from(storedHash, 'hex');
  return given.length === stored.length && timingSafeEqual(given, stored);
}

export function tokenStatus(record: Pick<TokenCore, 'revokedAt' | 'expiresAt'>, now: Date): TokenStatus {
  if (record.revokedAt !== null) return 'REVOKED';
  // Written so that an unreadable expiry counts as expired.
  return now.getTime() < Date.parse(record.expiresAt) ? 'ACTIVE' : 'EXPIRED';
}

/** Built field by field, so nothing secret added to the record can ever reach a page. */
export function tokenView(record: AgentTokenRecord, now: Date): AgentTokenView {
  return {
    id: record.id,
    label: record.label,
    issuedBy: record.issuedBy,
    repositories: record.repositories,
    issuedAt: record.issuedAt,
    expiresAt: record.expiresAt,
    status: tokenStatus(record, now),
  };
}

export function principalOf(record: AgentTokenRecord): AgentPrincipal {
  return {
    kind: 'TOKEN',
    agent: record.label,
    onBehalfOf: record.issuedBy,
    credential: `token ${record.id}`,
    repositories: record.repositories,
    // The Jira admin who issued it chose its repositories, and with them the spaces they declare.
    maySeeSpace: async () => ok(true),
    mayAccess: async ({ fullName }) => ok(record.repositories.includes(fullName.toLowerCase())),
  };
}

// --- authentication -----------------------------------------------------------------

export interface AuthenticatedAgent {
  readonly principal: AgentPrincipal;
  readonly tokenId: string;
}

/** Stands in for the hash of a token that does not exist, so that path compares one too. */
const NO_HASH = '0'.repeat(64);

/** The ACTIVE record a bearer token proves, or null. Every refusal is the same null. */
export async function verifyBearer<T extends TokenCore>(store: Pick<TokenRecordStore<T>, 'getToken'>, kind: TokenKind, now: Date, bearer: string): Promise<T | null> {
  const [, id, secret] = tokenPattern(kind).exec(bearer) ?? [];
  if (id === undefined || secret === undefined) return null;
  const record = await store.getToken(id);
  const genuine = hashMatches(secret, record?.secretHash ?? NO_HASH);
  if (record === null || !genuine) return null;
  return tokenStatus(record, now) === 'ACTIVE' ? record : null;
}

/** Every refusal is the same: the caller must not learn which tokens exist or why one failed. */
export async function authenticateToken(store: Pick<AgentTokenStore, 'getToken'>, context: TokenContext, bearer: string): Promise<Result<AuthenticatedAgent, null>> {
  const record = await verifyBearer(store, AGENT_TOKENS, context.now(), bearer);
  if (record === null) return err(null);
  // A token outlives an unpairing. It must not come to mean another workspace's repositories.
  if (context.workspaceUuid === null || record.workspaceUuid !== context.workspaceUuid) return err(null);
  return ok({ principal: principalOf(record), tokenId: record.id });
}

// --- rate limit ---------------------------------------------------------------------

/**
 * Takes one of this minute's slots; false = none is left. Slots are write-once, so calls running
 * at the same time cannot share one. Starting anywhere keeps them from queueing for the same slot.
 */
export async function claimCall(store: Pick<AgentTokenStore, 'claimOnce'>, callerId: string, now: Date): Promise<boolean> {
  const minute = Math.floor(now.getTime() / MINUTE_MS);
  const start = randomInt(CALLS_PER_MINUTE);
  for (let step = 0; step < CALLS_PER_MINUTE; step += 1) {
    if (await store.claimOnce(BRAIN_STORAGE.agentCall(callerId, minute, (start + step) % CALLS_PER_MINUTE))) return true;
  }
  return false;
}

// --- issuing and revoking -----------------------------------------------------------

/** The contract's own rule for slugs, applied to both halves. */
function isRepository(text: string): boolean {
  const [workspace, repo_slug, ...rest] = text.split('/');
  return rest.length === 0 && decodeValue(getBlockingPoliciesInputSchema, { pr_id: '1', workspace, repo_slug }).ok;
}

const requestSchema = z.strictObject({
  label: tokenLabelSchema,
  repositories: z
    .array(z.string())
    .min(1, 'name at least one repository')
    .max(20, 'name at most 20 repositories')
    // Checked before lower-casing: some non-ASCII letters have an ASCII lower case.
    .refine((names) => names.every(isRepository), 'each must look like workspace/repository')
    .transform((names) => names.map((name) => name.toLowerCase()))
    .refine((names) => new Set(names).size === names.length, 'each must be listed once'),
  days: tokenDaysSchema,
});

async function listed<T extends TokenCore>(store: Pick<TokenRecordStore<T>, 'getToken'>, ids: readonly string[]): Promise<readonly T[]> {
  const records = await Promise.all(ids.map((id) => store.getToken(id)));
  return records.filter((record) => record !== null);
}

/** Newest first. */
export async function listTokens(store: AgentTokenStore, now: Date): Promise<readonly AgentTokenView[]> {
  return (await listed(store, await store.listTokenIds())).map((record) => tokenView(record, now));
}

/** Newest first, for any kind. */
export async function listRecords<T extends TokenCore>(store: TokenRecordStore<T>): Promise<readonly T[]> {
  return listed(store, await store.listTokenIds());
}

export interface IssuedRecord<T> {
  /** The only copy there will ever be. */
  readonly token: string;
  readonly record: T;
}

export type IssuedToken = IssuedRecord<AgentTokenRecord>;

const BUSY = 'Another token is being created right now. Try again in two minutes.';

/** The error is a message for the admin page. `issuedBy` is the person every call will act for. */
export async function issueToken(store: AgentTokenStore, context: TokenContext, issuedBy: AccountId, request: unknown): Promise<Result<IssuedToken, string>> {
  if (context.workspaceUuid === null) return err('Pair Ripple with a Bitbucket workspace before creating a token.');
  const decoded = decodeValue(requestSchema, request);
  if (!decoded.ok) return err(`Token not created: ${decoded.error.message}`);
  const { label, repositories, days } = decoded.value;

  const now = context.now();
  const { workspaceUuid } = context;
  return issueRecord(store, AGENT_TOKENS, now, (id, secretHash) => ({
    v: CONTRACT_VERSION,
    id,
    secretHash,
    label,
    issuedBy,
    repositories,
    workspaceUuid,
    issuedAt: isoNow(now),
    expiresAt: isoNow(new Date(now.getTime() + days * DAY_MS)),
    revokedAt: null,
  }));
}

/**
 * Issues one token of `kind` under its cap. `build` makes the record from the new id and the
 * secret's hash, with `revokedAt` null. The error is a message for a page.
 */
export async function issueRecord<T extends TokenCore>(store: TokenRecordStore<T>, kind: TokenKind, now: Date, build: (id: string, secretHash: string) => T): Promise<Result<IssuedRecord<T>, string>> {
  const ids = await store.listTokenIds();
  const active = new Set((await listed(store, ids)).filter((record) => tokenStatus(record, now) === 'ACTIVE').map((record) => record.id));
  if (active.size >= kind.maxActive) return err(`There are already ${kind.maxActive} active tokens. Revoke one first.`);

  // One issuer at a time may follow on from this exact list. Otherwise two of them could both
  // be under the cap, or one could overwrite the other's entry and leave a live token unlisted.
  // Two issuers at most a minute apart share one of these names, and none lives longer than that.
  for (const period of claimPeriods(now.getTime(), MINUTE_MS)) {
    if (!(await store.claimOnce(`${kind.turn}:${sha256(ids.join())}:${period}`))) return err(BUSY);
  }
  const id = randomBytes(8).toString('hex');
  await store.putTokenIds([id, ...ids.filter((known, index) => index < MAX_LISTED_TOKENS - 1 || active.has(known))]);
  // Listed before it exists: a token nobody can see could not be revoked either.
  if (!(await store.listTokenIds()).includes(id)) return err(BUSY);

  const secret = randomBytes(32).toString('base64url');
  const record = build(id, sha256(secret));
  await store.putToken(record);
  // And still listed now that it does: an issuer that stood still for minutes may have put its own list over this one.
  if (!(await store.listTokenIds()).includes(id)) {
    await store.putToken({ ...record, revokedAt: isoNow(now) });
    return err(BUSY);
  }
  return ok({ token: `${kind.prefix}_${id}_${secret}`, record });
}

export interface RevokedToken<T extends TokenCore = AgentTokenRecord> {
  readonly record: T;
  /** false = it was revoked before, and nothing was written. */
  readonly changed: boolean;
}

/** Null when there is no such token. Revoking twice is the same as revoking once. */
export async function revokeToken<T extends TokenCore = AgentTokenRecord>(store: Pick<TokenRecordStore<T>, 'getToken' | 'putToken'>, now: Date, id: string): Promise<RevokedToken<T> | null> {
  const record = TOKEN_ID.test(id) ? await store.getToken(id) : null;
  if (record === null) return null;
  if (record.revokedAt !== null) return { record, changed: false };
  const revoked: T = { ...record, revokedAt: isoNow(now) };
  await store.putToken(revoked);
  return { record: revoked, changed: true };
}
