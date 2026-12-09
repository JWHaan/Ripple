/**
 * RIPPLE-V3 / V8 at merge time. Gate asks, for every sign-off it is about to count, whether the
 * signer is still on their space's live roster. Each answer is resolved afresh with the same
 * `liveMembership` that guards signing, so the two checks can never disagree about who is a member.
 *
 * Read-only and deterministic; no LLM. Anything short of a VERIFIED live roster is UNVERIFIABLE,
 * and Gate blocks on it. The answer is sealed with the request's nonce so Gate can tell it is the
 * paired Brain's reply to this very request.
 */
import {
  CONTRACT_VERSION,
  apiError,
  attestRosterCheck,
  decodeJson,
  errorMessage,
  isoNow,
  jsonResponse,
  rosterCheckRequestSchema,
  type AccountId,
  type LiveRosterStatus,
  type RosterCheckResponse,
  type RosterCheckResult,
  type SpaceKey,
  type WebTriggerResponseShape,
} from '@ripple/contracts';
import { liveMembership } from './ownership.ts';
import { workspaceMatches } from './pairing.ts';
import type { BrainDeps } from './ports.ts';

type RosterDeps = Pick<BrainDeps, 'spaces' | 'graphAs'>;

/** One signer's live status. A lookup that throws is UNVERIFIABLE, never MEMBER. */
export async function liveStatus(deps: RosterDeps, spaceKey: SpaceKey, accountId: AccountId): Promise<LiveRosterStatus> {
  try {
    // Read as the signer, exactly as at sign time: the Teamwork Graph is only readable as a user.
    const live = await liveMembership({ spaces: deps.spaces, graph: deps.graphAs(accountId) }, spaceKey, accountId);
    if (live.status === 'UNVERIFIABLE') console.warn(`live roster of ${spaceKey} for ${accountId}: ${live.why}`);
    return live.status;
  } catch (cause) {
    console.warn(`live roster of ${spaceKey} for ${accountId} failed: ${errorMessage(cause)}`);
    return 'UNVERIFIABLE';
  }
}

export async function handleRosterCheck(deps: BrainDeps, body: string): Promise<WebTriggerResponseShape> {
  const decoded = decodeJson(rosterCheckRequestSchema, body);
  if (!decoded.ok) return apiError('MALFORMED_PAYLOAD', decoded.error.message);
  const { key, nonce, signers } = decoded.value;
  if (!workspaceMatches(deps, key.workspaceUuid)) return apiError('UNAUTHENTICATED', 'request is not for this workspace');
  if (deps.signingKey === null) return apiError('NOT_PAIRED', 'Ripple is not paired with a Bitbucket workspace');

  // Each distinct signer once, in the order asked; sequential so a slow graph is not hit in a burst.
  const seen = new Set<string>();
  const results: RosterCheckResult[] = [];
  for (const { spaceKey, accountId } of signers) {
    const id = `${spaceKey}\n${accountId}`;
    if (seen.has(id)) continue;
    seen.add(id);
    results.push({ spaceKey, accountId, status: await liveStatus(deps, spaceKey, accountId) });
  }

  const facts = { key, nonce, checkedAt: isoNow(deps.now()), results };
  const revoked = results.filter((result) => result.status !== 'MEMBER').map((result) => `${result.spaceKey}:${result.accountId}=${result.status}`);
  console.log(`roster check for PR ${key.prId} @ ${key.headSha}: ${results.length} signer(s)${revoked.length === 0 ? ', all members' : `; ${revoked.join(', ')}`}`);
  return jsonResponse(200, { v: CONTRACT_VERSION, ...facts, attestation: attestRosterCheck(facts, deps.signingKey) } satisfies RosterCheckResponse);
}
