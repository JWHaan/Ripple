/**
 * Brain -> Gate calls. The URL and key come from the stored pairing, never from the environment.
 * With no pairing every call fails as unreachable; callers only reach here when paired anyway.
 */
import { fetch } from '@forge/api';
import {
  CONTRACT_VERSION,
  GATE_ROUTES,
  decisionPushResponseSchema,
  err,
  inspectResponseSchema,
  ownerResponseSchema,
  pairProofResponseSchema,
  signedCall,
  simulateResponseSchema,
  statusResponseSchema,
  verdictPushResponseSchema,
  type CallError,
  type HttpPost,
} from '@ripple/contracts';
import type { GateClient } from '../ports.ts';
import type { PairingRecord } from '../types.ts';

const post: HttpPost = (url, init) => fetch(url, init);

const NOT_PAIRED: CallError = { kind: 'UNREACHABLE', message: 'Ripple is not paired with a Bitbucket workspace' };

export function gateClient(record: PairingRecord | null): GateClient {
  if (record === null) {
    return {
      pushVerdict: async () => err(NOT_PAIRED),
      pushDecision: async () => err(NOT_PAIRED),
      status: async () => err(NOT_PAIRED),
      owner: async () => err(NOT_PAIRED),
      inspect: async () => err(NOT_PAIRED),
      simulate: async () => err(NOT_PAIRED),
      ping: async () => err(NOT_PAIRED),
      unpair: async () => err(NOT_PAIRED),
    };
  }
  const { gateUrl, key } = record;
  return {
    pushVerdict: (verdict) => signedCall(post, gateUrl, GATE_ROUTES.verdict, { v: CONTRACT_VERSION, verdict }, verdictPushResponseSchema, key),
    pushDecision: (decision) => signedCall(post, gateUrl, GATE_ROUTES.decision, { v: CONTRACT_VERSION, decision }, decisionPushResponseSchema, key),
    status: (request) => signedCall(post, gateUrl, GATE_ROUTES.status, request, statusResponseSchema, key),
    owner: (request) => signedCall(post, gateUrl, GATE_ROUTES.owner, request, ownerResponseSchema, key),
    inspect: (request) => signedCall(post, gateUrl, GATE_ROUTES.inspect, request, inspectResponseSchema, key),
    simulate: (request) => signedCall(post, gateUrl, GATE_ROUTES.simulate, request, simulateResponseSchema, key),
    ping: (request) => signedCall(post, gateUrl, GATE_ROUTES.ping, request, pairProofResponseSchema, key),
    unpair: (request) => signedCall(post, gateUrl, GATE_ROUTES.unpair, request, pairProofResponseSchema, key),
  };
}
