/**
 * Both real apps, wired to each other over a transport that carries only what HTTP would: URL,
 * headers and body. Storage, Bitbucket, Jira, the graph and the model are fakes.
 */
import assert from 'node:assert/strict';
import {
  BRAIN_ROUTES,
  GATE_ROUTES,
  acceptRiskResponseSchema,
  analyzeResponseSchema,
  decisionPushResponseSchema,
  inspectResponseSchema,
  ownerResponseSchema,
  pairProofResponseSchema,
  rosterCheckResponseSchema,
  signedCall,
  signoffResponseSchema,
  simulateResponseSchema,
  statusResponseSchema,
  verdictPushResponseSchema,
  type HttpPost,
  type SigningKey,
  type WebTriggerRequestShape,
  type WebTriggerResponseShape,
} from '@ripple/contracts';
import type { GateClient } from '../apps/brain/src/ports.ts';
import { handleBrainRequest } from '../apps/brain/src/router.ts';
import { brainHarness } from '../apps/brain/src/testing/fakes.ts';
import { handleGateRequest } from '../apps/gate/src/router.ts';
import { TEST_PR, gateHarness } from '../apps/gate/src/testing/fakes.ts';
import type { MergeCheckEvent, PullRequestEvent } from '../apps/gate/src/types.ts';

export const GATE_URL = 'https://gate-install.webtrigger.atlassian.app/public/gate-id';
export const BRAIN_URL = 'https://brain-install.webtrigger.atlassian.app/public/brain-id';
export const SHARED: SigningKey = { id: '2026-11', secret: 'shared-secret-'.repeat(4) };

export type Router = (request: WebTriggerRequestShape) => Promise<WebTriggerResponseShape>;

/** Delivers a POST to whichever app owns the URL, the way Forge would. */
export function transport(routers: Record<string, Router>, log: string[], sent: string[] = []): HttpPost {
  return async (url, init) => {
    const base = Object.keys(routers).find((candidate) => url.startsWith(candidate));
    assert.ok(base, `egress to unexpected host: ${url}`);
    const userPath = url.slice(base.length);
    const headers = Object.fromEntries(Object.entries(init.headers).map(([name, value]) => [name, [value]]));
    sent.push(init.body);
    const response = await routers[base]!({ method: init.method, userPath, headers, body: init.body });
    log.push(`POST ${userPath} -> ${response.statusCode}`);
    return { status: response.statusCode, text: async () => response.body };
  };
}

export function wire(gateKey: SigningKey = SHARED, brainKey: SigningKey = SHARED) {
  const log: string[] = [];
  const routers: Record<string, Router> = {};
  /** Every body that crossed between the apps, in either direction. */
  const sent: string[] = [];
  const post = transport(routers, log, sent);
  const brain = brainHarness();
  const send = { ...gateClientOver(post, GATE_URL, brainKey, () => gate.clock.now.getTime()) };
  const gate = gateHarness({
    analyze: (request) => signedCall(post, BRAIN_URL, BRAIN_ROUTES.analyze, request, analyzeResponseSchema, gateKey, gate.clock.now.getTime()),
    signoff: (request) => signedCall(post, BRAIN_URL, BRAIN_ROUTES.signoff, request, signoffResponseSchema, gateKey, gate.clock.now.getTime()),
    acceptRisk: (request) => signedCall(post, BRAIN_URL, BRAIN_ROUTES.acceptRisk, request, acceptRiskResponseSchema, gateKey, gate.clock.now.getTime()),
    rosterCheck: (request) => signedCall(post, BRAIN_URL, BRAIN_ROUTES.rosterCheck, request, rosterCheckResponseSchema, gateKey, gate.clock.now.getTime()),
  });
  const gateDeps = { ...gate.deps, verifyKeys: [gateKey], signingKey: gateKey };
  brain.store.clock = gate.clock;
  const brainDeps = { ...brain.deps, gate: send, verifyKeys: [brainKey], signingKey: brainKey, now: gate.deps.now };
  routers[GATE_URL] = (request) => handleGateRequest(gateDeps, request);
  routers[BRAIN_URL] = (request) => handleBrainRequest(brainDeps, request);
  return { gate, brain, gateDeps, brainDeps, log, sent };
}

/** The same calls apps/brain/src/forge/gate-client.ts makes, over the in-memory transport. */
export function gateClientOver(post: HttpPost, url: string, key: SigningKey, now: () => number): GateClient {
  return {
    pushVerdict: (verdict) => signedCall(post, url, GATE_ROUTES.verdict, { v: 'v1', verdict }, verdictPushResponseSchema, key, now()),
    pushDecision: (decision) => signedCall(post, url, GATE_ROUTES.decision, { v: 'v1', decision }, decisionPushResponseSchema, key, now()),
    status: (request) => signedCall(post, url, GATE_ROUTES.status, request, statusResponseSchema, key, now()),
    owner: (request) => signedCall(post, url, GATE_ROUTES.owner, request, ownerResponseSchema, key, now()),
    inspect: (request) => signedCall(post, url, GATE_ROUTES.inspect, request, inspectResponseSchema, key, now()),
    simulate: (request) => signedCall(post, url, GATE_ROUTES.simulate, request, simulateResponseSchema, key, now()),
    ping: (request) => signedCall(post, url, GATE_ROUTES.ping, request, pairProofResponseSchema, key, now()),
    unpair: (request) => signedCall(post, url, GATE_ROUTES.unpair, request, pairProofResponseSchema, key, now()),
  };
}

const wrapped = { workspace: { uuid: `{${TEST_PR.workspaceUuid}}` }, repository: { uuid: `{${TEST_PR.repoUuid}}` } };
export const prEvent = { ...wrapped, eventType: 'avi:bitbucket:created:pullrequest', pullrequest: { id: TEST_PR.prId } } as unknown as PullRequestEvent;
export const checkEvent: MergeCheckEvent = { ...wrapped, pullrequest: { id: TEST_PR.prId }, trigger: { type: 'on-merge' } };
