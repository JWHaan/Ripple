/**
 * Reprobase CLI tokens: `rpb_<id>_<secret>`, for `npx reprobase run` on a laptop or in a pipeline.
 * Issued, checked and revoked by the same machinery as agent tokens (mcp/tokens.ts), in their own
 * records: a CLI token cannot call the agent tools, and an agent token cannot read capsules.
 *
 * A CLI token needs no Bitbucket pairing (the Demo Lab path is Jira only). It may read capsules,
 * and, when the admin allows it, record reruns from a pipeline.
 */
import { CONTRACT_VERSION, decodeValue, err, isoNow, type AccountId, type ContractVersion, type IsoTimestamp, type Result } from '@ripple/contracts';
import { z } from 'zod';
import { issueRecord, listRecords, revokeToken, tokenDaysSchema, tokenLabelSchema, tokenStatus, verifyBearer, type IssuedRecord, type RevokedToken, type TokenKind, type TokenRecordStore } from './mcp/tokens.ts';
import type { CapsuleTokenView } from './ui-contract.ts';

export type CapsuleScope = 'read' | 'rerun';

export interface CapsuleTokenRecord {
  readonly v: ContractVersion;
  readonly id: string;
  readonly secretHash: string;
  readonly label: string;
  readonly issuedBy: AccountId;
  readonly scopes: readonly CapsuleScope[];
  readonly issuedAt: IsoTimestamp;
  readonly expiresAt: IsoTimestamp;
  readonly revokedAt: IsoTimestamp | null;
}

export type CapsuleTokenStore = TokenRecordStore<CapsuleTokenRecord>;

export const CAPSULE_TOKENS: TokenKind = { prefix: 'rpb', turn: 'capsule-token-turn', maxActive: 20 };
export const CAPSULE_TOKEN_STORAGE = {
  token: (id: string) => `capsule-token:${id}`,
  index: 'capsule-tokens',
} as const;

const DAY_MS = 86_400_000;

const requestSchema = z.strictObject({ label: tokenLabelSchema, days: tokenDaysSchema, rerun: z.boolean() });

/** Built field by field: neither the secret nor its hash may reach a page. */
export function capsuleTokenView(record: CapsuleTokenRecord, now: Date): CapsuleTokenView {
  return { id: record.id, label: record.label, issuedBy: record.issuedBy, scopes: record.scopes, issuedAt: record.issuedAt, expiresAt: record.expiresAt, status: tokenStatus(record, now) };
}

export async function listCapsuleTokens(store: CapsuleTokenStore, now: Date): Promise<readonly CapsuleTokenView[]> {
  return (await listRecords(store)).map((record) => capsuleTokenView(record, now));
}

export async function issueCapsuleToken(store: CapsuleTokenStore, now: Date, issuedBy: AccountId, request: unknown): Promise<Result<IssuedRecord<CapsuleTokenRecord>, string>> {
  const decoded = decodeValue(requestSchema, request);
  if (!decoded.ok) return err(`Token not created: ${decoded.error.message}`);
  const { label, days, rerun } = decoded.value;
  return issueRecord(store, CAPSULE_TOKENS, now, (id, secretHash) => ({
    v: CONTRACT_VERSION,
    id,
    secretHash,
    label,
    issuedBy,
    scopes: rerun ? ['read', 'rerun'] : ['read'],
    issuedAt: isoNow(now),
    expiresAt: isoNow(new Date(now.getTime() + days * DAY_MS)),
    revokedAt: null,
  }));
}

export function revokeCapsuleToken(store: CapsuleTokenStore, now: Date, id: string): Promise<RevokedToken<CapsuleTokenRecord> | null> {
  return revokeToken(store, now, id);
}

export interface CapsuleCaller {
  readonly tokenId: string;
  readonly label: string;
  readonly issuedBy: AccountId;
  readonly scopes: readonly CapsuleScope[];
}

/** The caller a bearer token proves, or null; every refusal is the same null. */
export async function authenticateCapsuleToken(store: Pick<CapsuleTokenStore, 'getToken'>, now: Date, bearer: string): Promise<CapsuleCaller | null> {
  const record = await verifyBearer(store, CAPSULE_TOKENS, now, bearer);
  return record === null ? null : { tokenId: record.id, label: record.label, issuedBy: record.issuedBy, scopes: record.scopes };
}
