/** Brain web trigger router: the inbound half of the contract (Gate -> Brain). */
import {
  BRAIN_ROUTES,
  CONTRACT_VERSION,
  analyzeRequestSchema,
  apiError,
  attestVerdict,
  authenticate,
  decodeJson,
  errorMessage,
  isoNow,
  jsonResponse,
  pairProofRequestSchema,
  pairRequestSchema,
  verdictQueryRequestSchema,
  type AnalyzeResponse,
  type PairProofResponse,
  type Verdict,
  type VerdictQueryResponse,
  type WebTriggerRequestShape,
  type WebTriggerResponseShape,
} from '@ripple/contracts';
import { handleAcceptRisk, handleSignoff } from './decisions.ts';
import { confirm, redeem, workspaceMatches } from './pairing.ts';
import { handleRosterCheck } from './roster-check.ts';
import type { BrainDeps } from './ports.ts';
import { ANALYSIS_STUCK_MS, type AnalysisRecord } from './types.ts';

function isStuck(record: AnalysisRecord, now: Date): boolean {
  return record.state !== 'COMPLETE' && now.getTime() - Date.parse(record.updatedAt) > ANALYSIS_STUCK_MS;
}

/** A finished analysis is final unless it failed in a way worth retrying. */
function finalVerdict(record: AnalysisRecord): Verdict | null {
  if (record.state !== 'COMPLETE') return null;
  return record.verdict.status === 'FAILED' && record.verdict.error.retryable ? null : record.verdict;
}

/** Attested when sent, not when stored, so it is always under the current pairing's key. */
const signed = (deps: BrainDeps, verdict: Verdict): Verdict => (deps.signingKey === null ? verdict : attestVerdict(verdict, deps.signingKey));

const NOT_FOR_THIS_WORKSPACE = 'request is not for this workspace';

async function analyze(deps: BrainDeps, body: string): Promise<WebTriggerResponseShape> {
  const decoded = decodeJson(analyzeRequestSchema, body);
  if (!decoded.ok) return apiError('MALFORMED_PAYLOAD', decoded.error.message);
  const request = decoded.value;
  if (!workspaceMatches(deps, request.key.workspaceUuid)) return apiError('UNAUTHENTICATED', NOT_FOR_THIS_WORKSPACE);
  const reply = (status: number, response: AnalyzeResponse) => jsonResponse(status, response);
  const keyed = { v: CONTRACT_VERSION, key: request.key };

  const existing = await deps.store.getAnalysis(request.key);
  if (existing !== null) {
    const final = finalVerdict(existing);
    if (final !== null) return reply(200, { ...keyed, state: 'COMPLETE', verdict: signed(deps, final) });
    if (existing.state !== 'COMPLETE' && !isStuck(existing, deps.now())) return reply(200, { ...keyed, state: 'IN_PROGRESS' });
  }

  // Stored before enqueueing so the consumer can never run ahead of its own input.
  await deps.store.putAnalysis({ state: 'QUEUED', v: CONTRACT_VERSION, key: request.key, request, updatedAt: isoNow(deps.now()) });
  const queued = await deps.queue.enqueue(request.key);
  if (!queued.ok) {
    console.error(`enqueue failed: ${queued.error}`);
    // Nobody is at work on it, so the next request must not be told that somebody is.
    await deps.store.putAnalysis({ state: 'QUEUED', v: CONTRACT_VERSION, key: request.key, request, updatedAt: isoNow(new Date(0)) });
    return apiError('INTERNAL', 'analysis could not be queued');
  }
  return reply(202, { ...keyed, state: 'ACCEPTED' });
}

async function verdict(deps: BrainDeps, body: string): Promise<WebTriggerResponseShape> {
  const decoded = decodeJson(verdictQueryRequestSchema, body);
  if (!decoded.ok) return apiError('MALFORMED_PAYLOAD', decoded.error.message);
  if (!workspaceMatches(deps, decoded.value.key.workspaceUuid)) return apiError('UNAUTHENTICATED', NOT_FOR_THIS_WORKSPACE);
  const keyed = { v: CONTRACT_VERSION, key: decoded.value.key };
  const record = await deps.store.getAnalysis(decoded.value.key);
  const response: VerdictQueryResponse =
    record === null
      ? { ...keyed, state: 'UNKNOWN' }
      : record.state === 'COMPLETE'
        ? { ...keyed, state: 'COMPLETE', verdict: signed(deps, record.verdict) }
        : { ...keyed, state: 'IN_PROGRESS' };
  return jsonResponse(200, response);
}

/** Unsigned: the one-time code is the only credential, so every refusal looks identical. */
async function pair(deps: BrainDeps, body: string): Promise<WebTriggerResponseShape> {
  const refused = () => apiError('PAIRING_REFUSED', 'pairing was refused');
  const decoded = decodeJson(pairRequestSchema, body);
  if (!decoded.ok) return refused();
  const result = await redeem(deps, decoded.value);
  if (!result.ok) return refused();
  return jsonResponse(200, result.value);
}

async function pairConfirm(deps: BrainDeps, body: string): Promise<WebTriggerResponseShape> {
  const decoded = decodeJson(pairProofRequestSchema, body);
  if (!decoded.ok) return apiError('MALFORMED_PAYLOAD', decoded.error.message);
  const result = await confirm(deps, decoded.value);
  if (result.ok) return jsonResponse(200, { v: CONTRACT_VERSION, proof: result.value.proof } satisfies PairProofResponse);
  switch (result.error) {
    case 'NOT_PAIRED':
      return apiError('NOT_PAIRED', 'Ripple is not paired with a Bitbucket workspace');
    case 'WRONG_WORKSPACE':
      return apiError('UNAUTHENTICATED', NOT_FOR_THIS_WORKSPACE);
    case 'GATE_UNREACHABLE':
      return apiError('GATE_PUSH_FAILED', 'Gate could not be reached to confirm the pairing');
    case 'GATE_PROOF_WRONG':
      return apiError('PAIRING_REFUSED', 'Gate could not prove the pairing');
  }
}

export async function handleBrainRequest(deps: BrainDeps, request: WebTriggerRequestShape): Promise<WebTriggerResponseShape> {
  try {
    const path = (request.userPath.split('?')[0] ?? '').replace(/\/+$/, '') || '/';
    if (path === BRAIN_ROUTES.pair) {
      if (request.method.toUpperCase() !== 'POST') return apiError('METHOD_NOT_ALLOWED', 'only POST is supported');
      return await pair(deps, request.body ?? '');
    }
    // Only a pending pairing may confirm; every other route needs the pairing to be ACTIVE.
    const servable = deps.pairing === 'ACTIVE' || (deps.pairing === 'PENDING' && path === BRAIN_ROUTES.pairConfirm);
    if (!servable) return apiError('NOT_PAIRED', 'Ripple is not paired with a Bitbucket workspace');

    const authenticated = authenticate(request, deps.verifyKeys, deps.now().getTime());
    if (!authenticated.ok) return authenticated.error;
    switch (authenticated.value.path) {
      case BRAIN_ROUTES.analyze:
        return await analyze(deps, authenticated.value.body);
      case BRAIN_ROUTES.verdict:
        return await verdict(deps, authenticated.value.body);
      case BRAIN_ROUTES.signoff:
        return await handleSignoff(deps, authenticated.value.body);
      case BRAIN_ROUTES.acceptRisk:
        return await handleAcceptRisk(deps, authenticated.value.body);
      case BRAIN_ROUTES.rosterCheck:
        return await handleRosterCheck(deps, authenticated.value.body);
      case BRAIN_ROUTES.pairConfirm:
        return await pairConfirm(deps, authenticated.value.body);
      default:
        return apiError('UNKNOWN_ROUTE', 'no such route');
    }
  } catch (cause) {
    console.error('brain router failure', errorMessage(cause));
    return apiError('INTERNAL', 'internal error');
  }
}
