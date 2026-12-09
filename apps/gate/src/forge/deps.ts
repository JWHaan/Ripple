/**
 * Wires the real Forge adapters for the PAIRED state. Nothing is read from the environment: the
 * shared secret and the Brain URL come from the pairing stored as a KVS secret.
 */
import { randomUUID } from 'node:crypto';
import { fetch } from '@forge/api';
import {
  BRAIN_ROUTES,
  acceptRiskResponseSchema,
  analyzeResponseSchema,
  rosterCheckResponseSchema,
  signoffResponseSchema,
  signedCall,
  type HttpPost,
} from '@ripple/contracts';
import { depsFor } from '../pairing.ts';
import type { BrainClient, GateDeps } from '../ports.ts';
import type { PairingRecord } from '../types.ts';
import { bitbucket } from './bitbucket.ts';
import { capsulePort } from './capsules.ts';
import { pairingStore, store } from './store.ts';

export type LoadedGate = { readonly kind: 'UNPAIRED' } | { readonly kind: 'PAIRED'; readonly deps: GateDeps };

const post: HttpPost = (url, init) => fetch(url, init);

/** The Brain client for one pairing. Every call is signed with that pairing's key and sent to its URL. */
function brainClient(record: PairingRecord): BrainClient {
  const { key, brainUrl } = record;
  return {
    analyze: (request) => signedCall(post, brainUrl, BRAIN_ROUTES.analyze, request, analyzeResponseSchema, key),
    signoff: (request) => signedCall(post, brainUrl, BRAIN_ROUTES.signoff, request, signoffResponseSchema, key),
    acceptRisk: (request) => signedCall(post, brainUrl, BRAIN_ROUTES.acceptRisk, request, acceptRiskResponseSchema, key),
    rosterCheck: (request) => signedCall(post, brainUrl, BRAIN_ROUTES.rosterCheck, request, rosterCheckResponseSchema, key),
  };
}

/** Throws only if the KVS itself fails; callers treat that as "cannot establish state" and fail closed. */
export async function loadGate(): Promise<LoadedGate> {
  const record = await pairingStore.read();
  if (record === null) return { kind: 'UNPAIRED' };
  return {
    kind: 'PAIRED',
    deps: depsFor(
      {
        store,
        pairings: pairingStore,
        bitbucket,
        capsules: capsulePort(bitbucket),
        now: () => new Date(),
        newId: randomUUID,
        brainFor: brainClient,
      },
      record,
    ),
  };
}
