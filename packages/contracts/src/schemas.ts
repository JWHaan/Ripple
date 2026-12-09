/**
 * Runtime decoders for wire contract v1. Every payload that crosses the Gate <-> Brain
 * boundary is decoded with one of these before any handler touches it.
 *
 * Each schema is annotated with the hand-written interface from types.ts, so the
 * compiler rejects any drift between the two.
 */
import { z } from 'zod';
import {
  parseAccountId,
  parseCommitSha,
  parseIsoDate,
  parseIsoTimestamp,
  parseJiraIssueKey,
  parseRepoUuid,
  parseSpaceKey,
  parseTeamAri,
  parseWorkspaceUuid,
} from './ids.ts';
import { canonicalText } from './attest.ts';
import { err, ok, type Result } from './result.ts';
import { MAX_SIMULATED_DIFF_CHARS } from './mcp.ts';
import type { RosterCheckRequest, RosterCheckResponse, InspectRequest, InspectResponse, OwnerRequest, OwnerResponse, SimulateRequest, SimulateResponse, CompleteVerdict, PairProofRequest, PairProofResponse, PairRequest, PairResponse, StatusRequest, StatusResponse, Decision, DecisionPushRequest, DecisionPushResponse, SignoffRequest, SignoffResponse } from './types.ts';
import {
  CONTRACT_VERSION,
  MAX_APPROVALS,
  MAX_DOWNSTREAM_SPACES,
  MAX_EXCERPT_CHARS,
  MAX_FINDINGS,
  MAX_JUSTIFICATION_CHARS,
  MAX_ROSTER_CHECK_NONCE_CHARS,
  MAX_ROSTER_CHECK_SIGNERS,
  MIN_JUSTIFICATION_CHARS,
  MIN_ROSTER_CHECK_NONCE_CHARS,
  type AcceptRiskRequest,
  type AcceptRiskResponse,
  type AnalysisKey,
  type AnalyzeRequest,
  type AnalyzeResponse,
  type ApiErrorResponse,
  type DiffSummary,
  type ImpactNarrative,
  type PullRequestDescriptor,
  type ServiceDeclaration,
  type SpaceKey,
  type SpaceOwnership,
  type SignoffRoster,
  type TeamRef,
  type Verdict,
  type VerdictPushRequest,
  type VerdictPushResponse,
  type VerdictQueryRequest,
  type VerdictQueryResponse,
} from './types.ts';

function branded<T>(parse: (raw: string) => T | null, label: string) {
  return z.string().transform((raw, ctx): T => {
    const value = parse(raw);
    if (value === null) {
      ctx.addIssue({ code: 'custom', message: `invalid ${label}` });
      return z.NEVER;
    }
    return value;
  });
}

function nonEmpty<S extends z.ZodType>(item: S) {
  return z.tuple([item], item);
}

const text = (max: number) => z.string().max(max);
const version = z.literal(CONTRACT_VERSION);

const workspaceUuid = branded(parseWorkspaceUuid, 'workspace uuid');
const repoUuid = branded(parseRepoUuid, 'repository uuid');
const commitSha = branded(parseCommitSha, '40-character commit sha');
const accountId = branded(parseAccountId, 'account id');
const spaceKey = branded(parseSpaceKey, 'Jira space key');
export const spaceKeySchema: z.ZodType<SpaceKey> = spaceKey;
const teamAri = branded(parseTeamAri, 'team ARI');
const isoTimestamp = branded(parseIsoTimestamp, 'ISO timestamp');
const isoDate = branded(parseIsoDate, 'ISO date');
const jiraIssueKey = branded(parseJiraIssueKey, 'Jira issue key');

export const analysisKeySchema: z.ZodType<AnalysisKey> = z.object({
  workspaceUuid,
  repoUuid,
  prId: z.number().int().positive(),
  headSha: commitSha,
});

const surfaceFinding = z.object({
  ruleId: text(100),
  kind: z.enum(['SCHEMA_MIGRATION', 'API_CONTRACT', 'AUTH_TOKEN', 'CONFIG_CONTRACT', 'SHARED_LIBRARY', 'DECLARED_PATH']),
  method: z.enum(['PATH_PATTERN', 'CONTENT_PATTERN', 'SPEC_AWARE']),
  severity: z.enum(['LOW', 'MEDIUM', 'HIGH', 'CRITICAL']),
  filePath: text(1000),
  statement: text(1000),
  excerpt: text(MAX_EXCERPT_CHARS),
  breaking: z.boolean().nullable(),
});

const diffSummary: z.ZodType<DiffSummary> = z.object({
  filesChanged: z.number().int().nonnegative(),
  linesAdded: z.number().int().nonnegative(),
  linesRemoved: z.number().int().nonnegative(),
  findings: z.array(surfaceFinding).max(MAX_FINDINGS),
  truncated: z.boolean(),
});

const approvals = z.number().int().min(1).max(MAX_APPROVALS);

const serviceDeclaration: z.ZodType<ServiceDeclaration> = z.object({
  id: z.string().min(1).max(100),
  spaceKey,
  downstream: z.array(spaceKey).max(MAX_DOWNSTREAM_SPACES),
  approvals: z.record(z.string(), approvals).optional(),
  touched: z.record(z.string(), z.array(text(1000)).max(50)).optional(),
  configPath: text(200),
  configSource: z.enum(['DESTINATION_BRANCH', 'PR_HEAD']),
});

const pullRequestDescriptor: z.ZodType<PullRequestDescriptor> = z.object({
  title: text(1000),
  url: z.url(),
  authorAccountId: accountId.nullable(),
  authorDisplayName: text(300).optional(),
  coAuthors: z.object({ accountIds: z.array(accountId).max(1000), names: z.array(text(300)).max(1000) }).optional(),
  sourceBranch: text(500),
  destinationBranch: text(500),
});

const teamRef: z.ZodType<TeamRef> = z.object({ teamAri, displayName: text(300) });
const rosterMember = z.object({ accountId, displayName: text(300) });

const signoffRoster: z.ZodType<SignoffRoster> = z.discriminatedUnion('status', [
  z.object({ status: z.literal('VERIFIED'), members: nonEmpty(rosterMember) }),
  z.object({ status: z.literal('DEGRADED'), reason: z.enum(['EMPTY_RESULT', 'GRAPH_ERROR']) }),
]);

const spaceOwnership: z.ZodType<SpaceOwnership> = z.object({
  source: z.enum(['SPACE_TEAM', 'LEAD_TEAM', 'LEAD_ONLY', 'UNRESOLVED']),
  teams: z.array(teamRef).max(10),
  lead: rosterMember.nullable(),
});

const impactNarrative: z.ZodType<ImpactNarrative> = z.discriminatedUnion('status', [
  z.object({
    status: z.literal('GROUNDED'),
    summary: text(4000),
    breakingLikelihood: z.enum(['LOW', 'MEDIUM', 'HIGH']),
    spaceImpacts: z.array(z.object({ spaceKey, explanation: text(2000) })).max(MAX_DOWNSTREAM_SPACES),
    droppedClaims: z.number().int().nonnegative(),
  }),
  z.object({
    status: z.literal('UNAVAILABLE'),
    reason: z.enum(['LLM_ERROR', 'LLM_TIMEOUT', 'VALIDATION_REJECTED', 'MODERATION_BLOCKED']),
  }),
]);

const attestation = z.object({ keyId: text(32), mac: z.string().regex(/^[0-9a-f]{64}$/) });

const verdictBase = { v: version, key: analysisKeySchema, analyzedAt: isoTimestamp };

export const verdictSchema: z.ZodType<Verdict> = z.discriminatedUnion('status', [
  z.object({
    ...verdictBase,
    status: z.literal('COMPLETE'),
    service: serviceDeclaration,
    impacted: z.array(z.object({ spaceKey, name: text(300), ownership: spaceOwnership })).max(MAX_DOWNSTREAM_SPACES),
    signoffRequirements: z
      .array(z.object({ spaceKey, spaceName: text(300), ownership: spaceOwnership, roster: signoffRoster, approvals: approvals.optional() }))
      .max(MAX_DOWNSTREAM_SPACES),
    narrative: impactNarrative,
    attestation: attestation.optional(),
  }),
  z.object({
    ...verdictBase,
    status: z.literal('FAILED'),
    error: z.object({
      code: z.enum(['JIRA_UNAVAILABLE', 'JIRA_FORBIDDEN', 'UNKNOWN_SPACE', 'INTERNAL']),
      message: text(1000),
      retryable: z.boolean(),
    }),
  }),
]);

export const analyzeRequestSchema: z.ZodType<AnalyzeRequest> = z.object({
  v: version,
  key: analysisKeySchema,
  repo: z.object({ fullName: text(500), url: z.url() }),
  pullRequest: pullRequestDescriptor,
  diff: diffSummary,
  service: serviceDeclaration,
});

const keyed = { v: version, key: analysisKeySchema };

export const analyzeResponseSchema: z.ZodType<AnalyzeResponse> = z.discriminatedUnion('state', [
  z.object({ ...keyed, state: z.literal('ACCEPTED') }),
  z.object({ ...keyed, state: z.literal('IN_PROGRESS') }),
  z.object({ ...keyed, state: z.literal('COMPLETE'), verdict: verdictSchema }),
]);

export const verdictQueryRequestSchema: z.ZodType<VerdictQueryRequest> = z.object(keyed);

export const verdictQueryResponseSchema: z.ZodType<VerdictQueryResponse> = z.discriminatedUnion('state', [
  z.object({ ...keyed, state: z.literal('UNKNOWN') }),
  z.object({ ...keyed, state: z.literal('IN_PROGRESS') }),
  z.object({ ...keyed, state: z.literal('COMPLETE'), verdict: verdictSchema }),
]);

const rejection = z.enum([
  'AUTHOR_CANNOT_SIGN',
  'AUTHOR_UNKNOWN',
  'NOT_ON_ROSTER',
  'SIGNER_REVOKED',
  'PETITIONER_CANNOT_SIGN',
  'SPACE_NOT_REQUIRED',
  'UNVERIFIABLE_DOWNSTREAM_OWNER',
  'NOT_AUTHORIZED',
  'ANALYSIS_NOT_COMPLETE',
  'STALE_HEAD',
  'WRONG_STATE',
]);
const gateState = z.enum(['SIGNOFF_REQUIRED', 'CLEARED', 'RISK_ACCEPTED']);
const riskTicket = z.object({ issueKey: jiraIssueKey, issueUrl: z.url() });
/** What a person typed: brought to canonical form here, once, so what Brain signs has one spelling. */
const typedJustification = z.string().transform(canonicalText).pipe(z.string().min(MIN_JUSTIFICATION_CHARS).max(MAX_JUSTIFICATION_CHARS));
/** What Brain attested: taken as it is. Gate refuses a second spelling rather than normalising it. */
const attestedJustification = z.string().min(MIN_JUSTIFICATION_CHARS).max(MAX_JUSTIFICATION_CHARS);
const rejected = z.object({ ...keyed, outcome: z.literal('REJECTED'), reason: rejection });

export const signoffRequestSchema: z.ZodType<SignoffRequest> = z.object({ ...keyed, spaceKey, actor: rosterMember });

export const signoffResponseSchema: z.ZodType<SignoffResponse> = z.discriminatedUnion('outcome', [
  z.object({ ...keyed, outcome: z.literal('RECORDED'), gateState }),
  rejected,
]);

export const acceptRiskRequestSchema: z.ZodType<AcceptRiskRequest> = z.object({
  ...keyed,
  actor: rosterMember,
  justification: typedJustification,
  dueDate: isoDate,
  outstandingSpaces: z.array(spaceKey).max(MAX_DOWNSTREAM_SPACES).optional(),
});

export const acceptRiskResponseSchema: z.ZodType<AcceptRiskResponse> = z.discriminatedUnion('outcome', [
  z.object({ ...keyed, outcome: z.literal('RECORDED'), ticket: riskTicket, created: z.boolean(), gateState: z.literal('SIGNOFF_REQUIRED') }),
  rejected,
]);

const rosterCheckNonce = z.string().regex(/^[0-9A-Za-z_-]+$/).min(MIN_ROSTER_CHECK_NONCE_CHARS).max(MAX_ROSTER_CHECK_NONCE_CHARS);
const rosterCheckSigner = { spaceKey, accountId };

export const rosterCheckRequestSchema: z.ZodType<RosterCheckRequest> = z.object({
  ...keyed,
  nonce: rosterCheckNonce,
  signers: z.array(z.object(rosterCheckSigner)).min(1).max(MAX_ROSTER_CHECK_SIGNERS),
});

export const rosterCheckResponseSchema: z.ZodType<RosterCheckResponse> = z.object({
  ...keyed,
  nonce: rosterCheckNonce,
  checkedAt: isoTimestamp,
  results: z.array(z.object({ ...rosterCheckSigner, status: z.enum(['MEMBER', 'REVOKED', 'UNVERIFIABLE']) })).max(MAX_ROSTER_CHECK_SIGNERS),
  attestation,
});

export const decisionSchema: z.ZodType<Decision> = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('SIGNOFF'),
    key: analysisKeySchema,
    spaceKey,
    signer: rosterMember,
    authorization: z.literal('ROSTER_MEMBER'),
    decidedAt: isoTimestamp,
    attestation,
  }),
  z.object({
    type: z.literal('RISK_ACCEPTED'),
    key: analysisKeySchema,
    acceptedBy: rosterMember,
    acceptedAs: z.literal('RISK_OFFICER'),
    justification: attestedJustification,
    dueDate: isoDate,
    ticket: riskTicket,
    decidedAt: isoTimestamp,
    attestation,
  }),
]);

export const decisionPushRequestSchema: z.ZodType<DecisionPushRequest> = z.object({ v: version, decision: decisionSchema });

export const decisionPushResponseSchema: z.ZodType<DecisionPushResponse> = z.discriminatedUnion('outcome', [
  z.object({ ...keyed, outcome: z.literal('APPLIED'), state: gateState }),
  z.object({ ...keyed, outcome: z.literal('STALE_SHA') }),
  z.object({ ...keyed, outcome: z.literal('WRONG_STATE') }),
]);

export const verdictPushRequestSchema: z.ZodType<VerdictPushRequest> = z.object({
  v: version,
  verdict: verdictSchema,
});

export const verdictPushResponseSchema: z.ZodType<VerdictPushResponse> = z.discriminatedUnion('outcome', [
  z.object({ ...keyed, outcome: z.literal('STORED') }),
  z.object({ ...keyed, outcome: z.literal('STALE_SHA') }),
]);

export const pairRequestSchema: z.ZodType<PairRequest> = z.object({ v: version, code: text(16), workspaceUuid, gateUrl: text(600) });
export const pairResponseSchema: z.ZodType<PairResponse> = z.object({ v: version, keyId: text(32), secret: z.string().regex(/^[0-9a-f]{64}$/) });
export const pairProofRequestSchema: z.ZodType<PairProofRequest> = z.object({ v: version, workspaceUuid, nonce: z.string().min(16).max(64) });
export const pairProofResponseSchema: z.ZodType<PairProofResponse> = z.object({ v: version, proof: z.string().regex(/^[0-9a-f]{64}$/) });
export const statusRequestSchema: z.ZodType<StatusRequest> = z.object(keyed);
export const statusResponseSchema: z.ZodType<StatusResponse> = z.object({
  ...keyed,
  current: z.boolean(),
  head: commitSha.optional(),
  state: text(50),
  signed: z.array(z.object({ spaceKey, signer: rosterMember })).max(MAX_DOWNSTREAM_SPACES * MAX_APPROVALS),
});

const slugText = z.string().regex(/^(?!\.{1,2}$)[A-Za-z0-9_.-]{1,100}$/);
export const inspectRequestSchema: z.ZodType<InspectRequest> = z.object({ v: version, workspace: slugText, repoSlug: slugText, prId: z.number().int().positive() });
const repositoryOwner = { fullName: text(500), serviceSpace: spaceKey.nullable() };
const unavailable = z.object({ v: version, outcome: z.literal('UNAVAILABLE'), message: text(1000) });
export const ownerRequestSchema: z.ZodType<OwnerRequest> = z.object({ v: version, workspace: slugText, repoSlug: slugText });
export const ownerResponseSchema: z.ZodType<OwnerResponse> = z.discriminatedUnion('outcome', [
  z.object({ v: version, outcome: z.enum(['NOT_FOUND', 'UNAVAILABLE']) }),
  z.object({ v: version, outcome: z.literal('FOUND'), ...repositoryOwner }),
]);
const completeVerdictSchema: z.ZodType<CompleteVerdict> = verdictSchema.refine((verdict): verdict is CompleteVerdict => verdict.status === 'COMPLETE') as z.ZodType<CompleteVerdict>;
export const inspectResponseSchema: z.ZodType<InspectResponse> = z.discriminatedUnion('outcome', [
  z.object({ v: version, outcome: z.literal('NOT_FOUND') }),
  z.object({ v: version, outcome: z.literal('NOT_OPEN'), ...repositoryOwner }),
  unavailable,
  z.object({
    ...keyed,
    outcome: z.literal('FOUND'),
    ...repositoryOwner,
    mainSpaces: z.array(spaceKey).max(MAX_DOWNSTREAM_SPACES),
    state: text(50),
    check: z.object({ status: z.enum(['PASSED', 'FAILED', 'INELIGIBLE']), message: text(4000) }),
    intact: z.boolean(),
    verdict: completeVerdictSchema.nullable(),
    signed: z.array(z.object({ spaceKey, signer: rosterMember })).max(MAX_DOWNSTREAM_SPACES * MAX_APPROVALS),
  }),
]);

export const simulateRequestSchema: z.ZodType<SimulateRequest> = z.object({ v: version, workspace: slugText, repoSlug: slugText, diff: z.string().min(1).max(MAX_SIMULATED_DIFF_CHARS) });
export const simulateResponseSchema: z.ZodType<SimulateResponse> = z.discriminatedUnion('outcome', [
  z.object({ v: version, outcome: z.enum(['NOT_FOUND', 'NOT_A_DIFF']) }),
  unavailable,
  z.object({
    v: version,
    outcome: z.literal('SIMULATED'),
    ...repositoryOwner,
    declaration: z.enum(['VALID', 'INVALID', 'ABSENT', 'PROPOSED', 'REMOVED']),
    rules: z.array(text(100)).max(100),
    affected: z.array(z.object({ spaceKey, approvals })).max(MAX_DOWNSTREAM_SPACES),
  }),
]);

export const apiErrorResponseSchema: z.ZodType<ApiErrorResponse> = z.object({
  v: version,
  error: z.object({
    code: z.enum([
      'UNAUTHENTICATED',
      'UNSUPPORTED_VERSION',
      'MALFORMED_PAYLOAD',
      'INVALID_ATTESTATION_CANONICAL_FORM',
      'ATTESTATION_SIGNER_UNAUTHORIZED',
      'UNKNOWN_ROUTE',
      'METHOD_NOT_ALLOWED',
      'ANALYSIS_NOT_FOUND',
      'JIRA_FAILED',
      'GATE_PUSH_FAILED',
      'NOT_PAIRED',
      'PAIRING_REFUSED',
      'INTERNAL',
    ]),
    message: text(2000),
  }),
});

export interface DecodeError {
  readonly kind: 'INVALID_JSON' | 'SCHEMA_MISMATCH';
  readonly message: string;
}

/** Validates an already-parsed value. */
export function decodeValue<T>(schema: z.ZodType<T>, value: unknown): Result<T, DecodeError> {
  const parsed = schema.safeParse(value);
  if (parsed.success) return ok(parsed.data);
  const issue = parsed.error.issues[0];
  const where = issue === undefined ? '' : `${issue.path.join('.')}: ${issue.message}`;
  return err({ kind: 'SCHEMA_MISMATCH', message: where });
}

/** Parses and validates a raw JSON body. */
export function decodeJson<T>(schema: z.ZodType<T>, raw: string): Result<T, DecodeError> {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return err({ kind: 'INVALID_JSON', message: 'body is not valid JSON' });
  }
  return decodeValue(schema, value);
}
