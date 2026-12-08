/** Wires the Reprobase capsule API (web trigger `reprobase-api`) to Forge. */
import type { WebTriggerRequestShape, WebTriggerResponseShape } from '@ripple/contracts';
import { handleCapsuleApi } from '../capsule-api.ts';
import { authenticateCapsuleToken } from '../capsule-tokens.ts';
import { claimCall } from '../mcp/tokens.ts';
import { capsuleStore } from './capsule-store.ts';
import { capsuleTokenStore } from './reprobase-store.ts';

export async function reprobaseApi(request: WebTriggerRequestShape): Promise<WebTriggerResponseShape> {
  return handleCapsuleApi(
    {
      authenticate: (bearer) => authenticateCapsuleToken(capsuleTokenStore, new Date(), bearer),
      // Own slots, apart from the agent's: `cli-` cannot collide with a 16-hex agent token id.
      allowCall: (tokenId) => claimCall(capsuleTokenStore, `cli-${tokenId}`, new Date()),
      findCapsule: (capsuleId) => capsuleStore.findCapsule(capsuleId),
      log: (line) => console.log(line),
    },
    request,
  );
}
