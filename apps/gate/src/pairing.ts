/**
 * Gate's side of pairing (see packages/contracts/src/pairing.ts for the protocol).
 *
 *   redeem    unsigned POST /v1/pair with the Jira connection string. Stored PENDING.
 *   confirm   signed POST /v1/pair/confirm. Brain pings this Gate first and proves it holds the
 *             same secret. Only a correct proof from Brain makes the pairing ACTIVE.
 *
 * Nothing here reads the environment. An unpaired Gate is one with no stored pairing at all.
 */
import { randomUUID } from 'node:crypto';
import {
  BRAIN_ROUTES,
  err,
  errorMessage,
  isoNow,
  ok,
  pairProofResponseSchema,
  pairResponseSchema,
  parseConnectionString,
  sealMatches,
  sealOf,
  signedCall,
  decodeJson,
  apiErrorResponseSchema,
  CONTRACT_VERSION,
  type HttpPost,
  type IsoTimestamp,
  type Result,
  type SigningKey,
  type WorkspaceUuid,
} from '@ripple/contracts';
import type { CapsulePort } from './capsule-gate.ts';
import type { BrainClient, GateDeps, GateStore, PairingStore, BitbucketPort } from './ports.ts';
import type { PairingRecord } from './types.ts';

export type PairingFailure =
  | { readonly kind: 'ALREADY_PAIRED'; readonly message: string }
  | { readonly kind: 'BAD_CONNECTION'; readonly message: string }
  | { readonly kind: 'GATE_URL_UNAVAILABLE'; readonly message: string }
  | { readonly kind: 'UNREACHABLE'; readonly message: string }
  | { readonly kind: 'REFUSED'; readonly message: string }
  | { readonly kind: 'MALFORMED'; readonly message: string }
  /** Brain was reached but did not prove it holds the secret. The pairing stays PENDING. */
  | { readonly kind: 'NOT_CONFIRMED'; readonly message: string };

export interface PairingPorts {
  readonly store: PairingStore;
  readonly post: HttpPost;
  readonly now: () => Date;
  readonly nonce: () => string;
}

/** Keyed by step so a proof for one step cannot be replayed as another. */
export type PairingStep = 'confirm' | 'ping' | 'unpair';

export const pairingProof = (step: PairingStep, workspaceUuid: WorkspaceUuid, nonce: string, key: SigningKey): string =>
  sealOf('pairing', { step, workspaceUuid, nonce }, key);

export const pairingProofHolds = (step: PairingStep, workspaceUuid: WorkspaceUuid, nonce: string, key: SigningKey, proof: string): boolean =>
  sealMatches('pairing', { step, workspaceUuid, nonce }, key, proof);

/** Key ids Brain generates are short ASCII labels; anything else is not a key we can sign with. */
const KEY_ID = /^[A-Za-z0-9._-]{1,32}$/;

const refusedMessage = (raw: string): string => {
  const parsed = decodeJson(apiErrorResponseSchema, raw);
  return parsed.ok ? parsed.value.error.message : 'Jira refused the pairing code.';
};

/**
 * Redeems a connection string. Every refusal before the POST happens without any call: a bad
 * string, an unusable URL, or a workspace already ACTIVE.
 */
export async function pairGate(
  ports: PairingPorts,
  connection: string,
  workspaceUuid: WorkspaceUuid,
  gateUrl: () => Promise<string>,
): Promise<Result<PairingRecord, PairingFailure>> {
  const current = await ports.store.read();
  if (current?.status === 'ACTIVE') {
    return err({ kind: 'ALREADY_PAIRED', message: 'This workspace is already paired with Jira. A Jira admin must unpair it first.' });
  }

  const parsed = parseConnectionString(connection);
  if (parsed === null) {
    return err({ kind: 'BAD_CONNECTION', message: 'That connection string is not valid. Copy it again from Ripple\'s Jira settings.' });
  }

  let url: string;
  try {
    url = await gateUrl();
  } catch (cause) {
    return err({ kind: 'GATE_URL_UNAVAILABLE', message: `Ripple could not find its own web trigger address: ${errorMessage(cause)}` });
  }

  let status: number;
  let text: string;
  try {
    const body = JSON.stringify({ v: CONTRACT_VERSION, code: parsed.code, workspaceUuid, gateUrl: url });
    const response = await ports.post(`${parsed.brainUrl}${BRAIN_ROUTES.pair}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body,
    });
    status = response.status;
    text = await response.text();
  } catch (cause) {
    return err({ kind: 'UNREACHABLE', message: `Jira could not be reached: ${errorMessage(cause)}` });
  }
  if (status < 200 || status >= 300) return err({ kind: 'REFUSED', message: refusedMessage(text) });

  const redeemed = decodeJson(pairResponseSchema, text);
  if (!redeemed.ok || !KEY_ID.test(redeemed.value.keyId)) {
    return err({ kind: 'MALFORMED', message: 'Jira answered the pairing request with something Ripple does not understand.' });
  }
  const key: SigningKey = { id: redeemed.value.keyId, secret: redeemed.value.secret };

  // PENDING is written before the proof call, so a failed confirmation can be seen and retried.
  const pending: PairingRecord = { status: 'PENDING', key, workspaceUuid, brainUrl: parsed.brainUrl, pairedAt: null };
  await ports.store.writePending(pending);

  const nonce = ports.nonce();
  const confirmed = await signedCall(
    ports.post,
    parsed.brainUrl,
    BRAIN_ROUTES.pairConfirm,
    { v: CONTRACT_VERSION, workspaceUuid, nonce },
    pairProofResponseSchema,
    key,
    ports.now().getTime(),
  );
  if (!confirmed.ok) {
    return err({ kind: 'NOT_CONFIRMED', message: `Jira did not confirm the pairing (${confirmed.error.kind.toLowerCase()}). It stays pending until you pair again.` });
  }
  if (!pairingProofHolds('confirm', workspaceUuid, nonce, key, confirmed.value.proof)) {
    return err({ kind: 'NOT_CONFIRMED', message: 'Jira could not prove it holds the pairing secret. The pairing stays pending.' });
  }

  const active: PairingRecord = { ...pending, status: 'ACTIVE', pairedAt: isoNow(ports.now()) as IsoTimestamp };
  // Write-once: whoever confirms first wins, so a pairing stalled on purpose cannot replace it later.
  if (!(await ports.store.activate(active))) {
    return err({ kind: 'ALREADY_PAIRED', message: 'This workspace was paired by someone else in the meantime. A Jira admin must unpair it first.' });
  }
  return ok(active);
}

/** What the settings page shows. The host is shown, not the full URL. */
export function brainHostOf(brainUrl: string): string {
  try {
    return new URL(brainUrl).host;
  } catch {
    return 'unknown host';
  }
}

/** Builds the deps a loaded pairing implies. The only place the paired key reaches the rest of Gate. */
export function depsFor(
  shared: {
    readonly store: GateStore;
    readonly pairings: PairingStore;
    readonly bitbucket: BitbucketPort;
    readonly capsules: CapsulePort;
    readonly now: () => Date;
    readonly newId: () => string;
    readonly brainFor: (record: PairingRecord) => BrainClient;
  },
  record: PairingRecord,
): GateDeps {
  return {
    store: shared.store,
    pairings: shared.pairings,
    bitbucket: shared.bitbucket,
    capsules: shared.capsules,
    brain: shared.brainFor(record),
    verifyKeys: [record.key],
    signingKey: record.key,
    workspaceUuid: record.workspaceUuid,
    pairingStatus: record.status,
    now: shared.now,
    newId: shared.newId,
  };
}

/** A fresh nonce that satisfies the wire format: unique, URL-safe, 16 to 64 characters. */
export const newNonce = (): string => randomUUID();
