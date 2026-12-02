/** Gate web trigger router: the inbound half of the contract (Brain -> Gate). */
import {
  CONTRACT_VERSION,
  GATE_ROUTES,
  apiError,
  attestationHolds,
  authenticate,
  canonicalDecisionProblem,
  canonicalVerdictProblem,
  decisionPushRequestSchema,
  decodeJson,
  errorMessage,
  factsOf,
  isoNow,
  jsonResponse,
  pairProofRequestSchema,
  statusRequestSchema,
  verdictAttested,
  verdictPushRequestSchema,
  type DecisionPushResponse,
  type StatusResponse,
  type VerdictPushResponse,
  type WebTriggerRequestShape,
  type WebTriggerResponseShape,
  type WorkspaceUuid,
} from '@ripple/contracts';
import { inspect, owner, simulate } from './agent-routes.ts';
import { appendAudit, auditException, auditSignoff, logLabel } from './intake.ts';
import { pairingProof } from './pairing.ts';
import type { GateDeps } from './ports.ts';
import { countedEntries, recordSignoff, signoffSlotLimit } from './signoffs.ts';
import { applyRisk, applyVerdict, awaitsVerdict, approvalsOf, hasVerdict, signerUnauthorized, signoffEligible } from './state.ts';
import type { GateRecord, SignoffRecord } from './types.ts';

const KEYED_STATES = new Set<GateRecord['state']>(['SIGNOFF_REQUIRED', 'CLEARED', 'RISK_ACCEPTED']);

/** The key must belong to the paired workspace. Checked after authentication, on every route that names one. */
const inWorkspace = (deps: GateDeps, workspaceUuid: WorkspaceUuid): boolean => workspaceUuid === deps.workspaceUuid;

const WRONG_WORKSPACE = 'request names a different workspace than this gate is paired with';

/**
 * The attested payload exactly as it arrived, before the decoder lower-cases or unwraps anything.
 * Undefined when the body is not JSON or names no such object: the decoder reports that as malformed.
 */
function pushed(body: string, name: 'decision' | 'verdict'): object | undefined {
  try {
    const raw: unknown = JSON.parse(body);
    const value = typeof raw === 'object' && raw !== null ? (raw as { readonly [field: string]: unknown })[name] : undefined;
    return typeof value === 'object' && value !== null ? value : undefined;
  } catch {
    return undefined;
  }
}

/** A second spelling of an attestation is refused, never repaired: verification fails closed. */
function nonCanonical(what: 'decision' | 'verdict', problem: string): WebTriggerResponseShape {
  console.log(`${what} refused: attestation payload is not in canonical form (${problem})`);
  return apiError('INVALID_ATTESTATION_CANONICAL_FORM', problem);
}

async function storeVerdict(deps: GateDeps, body: string): Promise<WebTriggerResponseShape> {
  const raw = pushed(body, 'verdict');
  const before = raw === undefined ? null : canonicalVerdictProblem(raw);
  if (before !== null) return nonCanonical('verdict', before);
  const decoded = decodeJson(verdictPushRequestSchema, body);
  if (!decoded.ok) return apiError('MALFORMED_PAYLOAD', decoded.error.message);

  const { verdict } = decoded.value;
  const after = canonicalVerdictProblem(raw, verdict);
  if (after !== null) return nonCanonical('verdict', after);
  if (!inWorkspace(deps, verdict.key.workspaceUuid)) return apiError('UNAUTHENTICATED', WRONG_WORKSPACE);
  const { headSha, ...pr } = verdict.key;
  const reply = (outcome: VerdictPushResponse['outcome']) =>
    jsonResponse(200, { v: CONTRACT_VERSION, key: verdict.key, outcome } satisfies VerdictPushResponse);

  if (verdict.status === 'COMPLETE' && !verdictAttested(verdict, deps.verifyKeys)) return apiError('UNAUTHENTICATED', 'verdict attestation does not verify');

  // A verdict for anything but the current head is discarded: it can never gate a merge.
  const label = logLabel(verdict.key);
  const pointer = await deps.store.getPointer(pr);
  if (pointer !== null && pointer.headSha !== headSha) {
    console.log(`verdict for ${label} discarded: head has moved to ${pointer.headSha}`);
    return reply('STALE_SHA');
  }

  const record = await deps.store.getRecord(verdict.key);
  // Gate only accepts verdicts for analyses it asked for.
  if (record === null || record.state === 'NO_SENSITIVE_SURFACE') {
    console.log(`verdict for ${label} refused: no analysis was requested (${record?.state ?? 'no record'})`);
    return apiError('ANALYSIS_NOT_FOUND', 'no analysis was requested for this commit');
  }
  // Redelivery after a decision exists must not reset sign-offs or an accepted risk.
  if (!awaitsVerdict(record)) {
    console.log(`verdict for ${label} redelivered; keeping ${record.state}`);
    return reply('STORED');
  }

  const next = applyVerdict(record, verdict, isoNow(deps.now()));
  await deps.store.putRecord(next);
  await appendAudit(deps, verdict.key, { type: 'VERDICT_RECEIVED', status: verdict.status });
  console.log(`verdict for ${label} (pushed): ${record.state} -> ${next.state} (${verdict.status})`);
  return reply('STORED');
}

async function storeDecision(deps: GateDeps, body: string): Promise<WebTriggerResponseShape> {
  const raw = pushed(body, 'decision');
  const problem = raw === undefined ? null : canonicalDecisionProblem(raw);
  if (problem !== null) return nonCanonical('decision', problem);
  const decoded = decodeJson(decisionPushRequestSchema, body);
  if (!decoded.ok) return apiError('MALFORMED_PAYLOAD', decoded.error.message);
  const { decision } = decoded.value;
  if (!inWorkspace(deps, decision.key.workspaceUuid)) return apiError('UNAUTHENTICATED', WRONG_WORKSPACE);
  const { headSha, ...pr } = decision.key;
  const keyed = { v: CONTRACT_VERSION, key: decision.key };
  const reply = (response: DecisionPushResponse) => jsonResponse(200, response);
  const label = logLabel(decision.key);

  // Nothing is stored for a decision whose attestation does not verify for this exact commit,
  // space, signer and time. A decision Gate cannot verify is not a decision.
  if (!attestationHolds(factsOf(decision), decision.attestation, deps.verifyKeys)) {
    console.log(`decision ${decision.type} for ${label} refused: attestation does not verify`);
    return apiError('UNAUTHENTICATED', 'decision attestation does not verify');
  }

  // A decision about anything but the current head can never unblock a merge.
  const pointer = await deps.store.getPointer(pr);
  if (pointer !== null && pointer.headSha !== headSha) return reply({ ...keyed, outcome: 'STALE_SHA' });
  const record = await deps.store.getRecord(decision.key);
  if (record === null) return apiError('ANALYSIS_NOT_FOUND', 'no analysis exists for this commit');

  let current: GateRecord = record;
  if (decision.type === 'SIGNOFF') {
    if (!signoffEligible(record, decision.spaceKey) || !hasVerdict(record)) {
      console.log(`decision SIGNOFF for ${label} refused: gate is ${record.state}`);
      return reply({ ...keyed, outcome: 'WRONG_STATE' });
    }
    // RIPPLE-V5: a MAC that holds is not authority. The signer must be on the roster attested for this space.
    const unauthorized = signerUnauthorized(record.verdict, decision);
    if (unauthorized !== null) {
      console.log(`decision SIGNOFF for ${label} (${decision.spaceKey}) refused: ATTESTATION_SIGNER_UNAUTHORIZED: ${unauthorized}`);
      return apiError('ATTESTATION_SIGNER_UNAUTHORIZED', unauthorized);
    }
    const requirement = record.verdict.signoffRequirements.find((entry) => entry.spaceKey === decision.spaceKey);
    const approvals = requirement === undefined ? 1 : approvalsOf(requirement);
    const signoff: SignoffRecord = {
      spaceKey: decision.spaceKey,
      signer: decision.signer,
      authorization: decision.authorization,
      headSha: record.key.headSha,
      signedAt: decision.decidedAt,
      attestation: decision.attestation,
    };
    const outcome = await recordSignoff(
      {
        read: async () => deps.store.readSignoffs(decision.key, decision.spaceKey, signoffSlotLimit(approvals)),
        write: (slot, entry) => deps.store.writeSignoffSlot(decision.key, decision.spaceKey, slot, entry),
      },
      signoff,
      approvals,
    );
    console.log(`decision SIGNOFF for ${label} (${decision.spaceKey}): ${outcome}`);
    if (outcome === 'RECORDED' || outcome === 'ALREADY_SIGNED') {
      // The one that is stored, which may be an earlier one whose entry was never written.
      const counted = countedEntries(await deps.store.readSignoffs(decision.key, decision.spaceKey, signoffSlotLimit(approvals)), approvals);
      const own = counted.find((entry) => entry.signoff.signer.accountId === signoff.signer.accountId);
      if (own !== undefined) await auditSignoff(deps, decision.key, own.signoff);
    }
    if (outcome === 'FULL') return reply({ ...keyed, outcome: 'WRONG_STATE' });
    // Re-read: other signers may have landed since `record` was loaded.
    current = (await deps.store.getRecord(decision.key)) ?? record;
  } else {
    const effect = applyRisk(record, decision);
    if (effect.kind === 'WRONG_STATE') {
      console.log(`decision RISK_ACCEPTED for ${label} refused: gate is ${record.state}`);
      return reply({ ...keyed, outcome: 'WRONG_STATE' });
    }
    if (effect.changed) {
      await deps.store.putRecord(effect.record);
    }
    if (effect.record.state === 'RISK_ACCEPTED') await auditException(deps, decision.key, effect.record.exception);
    console.log(`decision RISK_ACCEPTED for ${label}: ${record.state} -> ${effect.record.state}${effect.changed ? '' : ' (no change)'}`);
    current = effect.record;
  }

  if (!KEYED_STATES.has(current.state)) return reply({ ...keyed, outcome: 'WRONG_STATE' });
  return reply({ ...keyed, outcome: 'APPLIED', state: current.state as 'SIGNOFF_REQUIRED' | 'CLEARED' | 'RISK_ACCEPTED' });
}

async function storeStatus(deps: GateDeps, body: string): Promise<WebTriggerResponseShape> {
  const decoded = decodeJson(statusRequestSchema, body);
  if (!decoded.ok) return apiError('MALFORMED_PAYLOAD', decoded.error.message);
  const { key } = decoded.value;
  if (!inWorkspace(deps, key.workspaceUuid)) return apiError('UNAUTHENTICATED', WRONG_WORKSPACE);
  const { headSha, ...pr } = key;
  const pointer = await deps.store.getPointer(pr);
  const record = await deps.store.getRecord(key);
  if (record === null) return apiError('ANALYSIS_NOT_FOUND', 'no analysis exists for this commit');
  const response: StatusResponse = {
    v: CONTRACT_VERSION,
    key,
    current: pointer?.headSha === headSha,
    ...(pointer === null ? {} : { head: pointer.headSha }),
    state: record.state,
    signed: hasVerdict(record) ? record.signoffs.map((signoff) => ({ spaceKey: signoff.spaceKey, signer: signoff.signer })) : [],
  };
  return jsonResponse(200, response);
}

/** Brain's liveness and pairing proof. Answered under PENDING as well, so confirmation can complete. */
async function storePing(deps: GateDeps, body: string): Promise<WebTriggerResponseShape> {
  const decoded = decodeJson(pairProofRequestSchema, body);
  if (!decoded.ok) return apiError('MALFORMED_PAYLOAD', decoded.error.message);
  if (!inWorkspace(deps, decoded.value.workspaceUuid)) return apiError('UNAUTHENTICATED', WRONG_WORKSPACE);
  const proof = pairingProof('ping', deps.workspaceUuid, decoded.value.nonce, deps.signingKey);
  return jsonResponse(200, { v: CONTRACT_VERSION, proof });
}

/** Brain releases this gate. The proof is computed before the pairing is deleted, so Brain can check it. */
async function storeUnpair(deps: GateDeps, body: string): Promise<WebTriggerResponseShape> {
  const decoded = decodeJson(pairProofRequestSchema, body);
  if (!decoded.ok) return apiError('MALFORMED_PAYLOAD', decoded.error.message);
  if (!inWorkspace(deps, decoded.value.workspaceUuid)) return apiError('UNAUTHENTICATED', WRONG_WORKSPACE);
  const proof = pairingProof('unpair', deps.workspaceUuid, decoded.value.nonce, deps.signingKey);
  await deps.pairings.clear();
  console.log(`gate unpaired from workspace ${deps.workspaceUuid} at Brain's request`);
  return jsonResponse(200, { v: CONTRACT_VERSION, proof });
}

export async function handleGateRequest(deps: GateDeps, request: WebTriggerRequestShape): Promise<WebTriggerResponseShape> {
  try {
    const authenticated = authenticate(request, deps.verifyKeys, deps.now().getTime());
    if (!authenticated.ok) return authenticated.error;
    const { path, body } = authenticated.value;

    switch (path) {
      case GATE_ROUTES.ping:
        return await storePing(deps, body);
      case GATE_ROUTES.unpair:
        // Only an ACTIVE pairing can be released by Brain.
        return deps.pairingStatus === 'ACTIVE' ? await storeUnpair(deps, body) : apiError('NOT_PAIRED', 'this gate is not paired');
      case GATE_ROUTES.verdict:
      case GATE_ROUTES.decision:
      case GATE_ROUTES.status:
      case GATE_ROUTES.owner:
      case GATE_ROUTES.inspect:
      case GATE_ROUTES.simulate:
        break;
      default:
        return apiError('UNKNOWN_ROUTE', 'no such route');
    }

    // Every other route needs a confirmed pairing: a PENDING key cannot push a verdict or a decision.
    if (deps.pairingStatus !== 'ACTIVE') return apiError('NOT_PAIRED', 'this gate is not fully paired with Jira yet');
    switch (path) {
      case GATE_ROUTES.verdict:
        return await storeVerdict(deps, body);
      case GATE_ROUTES.decision:
        return await storeDecision(deps, body);
      case GATE_ROUTES.owner:
        return await owner(deps, body);
      case GATE_ROUTES.inspect:
        return await inspect(deps, body);
      case GATE_ROUTES.simulate:
        return await simulate(deps, body);
      default:
        return await storeStatus(deps, body);
    }
  } catch (cause) {
    console.error('gate router failure', errorMessage(cause));
    return apiError('INTERNAL', 'internal error');
  }
}
