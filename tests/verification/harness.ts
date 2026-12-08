/**
 * What all four tiers stand on: both real apps, wired over the in-memory transport of tests/wiring.ts,
 * in a monorepo whose four services are the ones the tests talk about. Only Bitbucket, Jira, the
 * Teamwork Graph, the model and storage are stand-ins. No rule of Ripple is reimplemented here.
 */
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import {
  GATE_ROUTES,
  analysisKeyString,
  attest,
  factsOf,
  parseCommitSha,
  signRequest,
  type AnalysisKey,
  type CommitSha,
  type CapsuleToolName,
  type Decision,
  type McpToolName,
  type RosterMember,
  type SigningKey,
} from '@ripple/contracts';
import { expect, onTestFinished, test } from 'vitest';
import { approveConsent } from '../../apps/brain/src/consent.ts';
import { handleMcp } from '../../apps/brain/src/mcp/protocol.ts';
import { authenticateToken, claimCall, issueToken } from '../../apps/brain/src/mcp/tokens.ts';
import { capsuleToolRunner, tokenCapsuleAccess } from '../../apps/brain/src/mcp/capsule-tools.ts';
import type { AgentPrincipal } from '../../apps/brain/src/mcp/ports.ts';
import { toolRunner } from '../../apps/brain/src/mcp/tools.ts';
import { memoryCapsules } from '../../apps/brain/src/testing/capsule-fakes.ts';
import type { AgentTokenStore } from '../../apps/brain/src/ports.ts';
import { person, space, team } from '../../apps/brain/src/testing/fakes.ts';
import type { AdfDocument, AgentTokenRecord } from '../../apps/brain/src/types.ts';
import { runAnalysisJob } from '../../apps/brain/src/worker.ts';
import { requestSignoff } from '../../apps/gate/src/actions.ts';
import { evaluateMergeCheck, toMergeCheckResponse, type MergeCheckOutcome } from '../../apps/gate/src/merge-check.ts';
import { handleGateRequest } from '../../apps/gate/src/router.ts';
import { TEST_PR } from '../../apps/gate/src/testing/fakes.ts';
import type { MergeCheckEvent, SignoffRecord } from '../../apps/gate/src/types.ts';
import { SHARED, checkEvent, wire } from '../wiring.ts';

export function must<T>(value: T | null | undefined, what = 'a value'): T {
  if (value === null || value === undefined) throw new Error(`test setup: expected ${what}`);
  return value;
}

/**
 * An invariant that does not hold today. `holds` reports whether it does; the test passes while it does
 * not, and fails as soon as it does, so that a fix cannot go unnoticed. Unlike `test.fails`, broken
 * setup (anything thrown) is a failure and is never taken for the gap.
 */
export function knownGap(id: string, invariant: string, holds: () => Promise<boolean>): void {
  test(`[KNOWN GAP ${id}] does not hold yet: ${invariant}`, async () => {
    expect(await holds(), `${id} appears to be fixed. Make this an ordinary test and remove it from the README.`).toBe(false);
  });
}

// --- the monorepo -------------------------------------------------------------------

/** Ripple knows Jira spaces, not services, so each service is the space its team works in. */
export const SERVICES = { BILLING: 'billing-service', PORTAL: 'user-portal', MARKETING: 'marketing-site' } as const;
export type DownstreamSpace = keyof typeof SERVICES;

export const TOKENS_FILE = 'core-auth/src/tokens.ts';
export const MONOREPO_YML = `service:
  id: core-auth
  jiraSpaceKey: AUTH
downstream:
  - { space: BILLING, paths: ['core-auth/src/tokens.ts'] }
  - { space: PORTAL, paths: ['core-auth/src/tokens.ts'] }
  - { space: MARKETING, paths: ['core-auth/src/branding/**'] }
`;

/** User U: wrote the change, and is on BILLING's own roster, so that only the exclusion stands in the way. */
export const USER_U = person('712020:user-u', 'Uma Author');
export const BILLING_LEAD = person('712020:bill-lead', 'Bo Billing');
export const BILLING_DEV = person('712020:bill-dev', 'Bea Billing');
export const PORTAL_LEAD = person('712020:port-lead', 'Pia Portal');
export const MARKETING_LEAD = person('712020:mark-lead', 'Max Marketing');
/** The human behind the agent unless a test says otherwise. On no roster. */
export const SPONSOR = person('712020:sponsor', 'Sam Sponsor');
export const OUTSIDER = person('712020:outsider', 'Otto Outsider');

export const BILLING_TEAM = team('billing', 'Billing');

export const V1_TOKENS = `export interface TokenPayload {
  sub: string;
  exp: number;
}

function pad(value: string): string {
  return value.padEnd(8, '0');
}

export const encode = (payload: TokenPayload): string => pad(payload.sub);
`;
export const V2_TOKENS = V1_TOKENS.replace('  sub: string;', '  sub: string;\n  tenant: string;');

// --- a real git repository ----------------------------------------------------------

export interface Git {
  run(...args: string[]): string;
  write(path: string, content: string): void;
  commit(message: string): CommitSha;
  head(): CommitSha;
  tree(): string;
  /** As Bitbucket shows a pull request: from the merge base with main to the head. */
  diff(): string;
}

/** Real git, so that SHAs, trees and diffs are not whatever the test would like them to be. */
export function gitRepo(): Git {
  const dir = mkdtempSync(join(tmpdir(), 'ripple-verify-'));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  let tick = 0;
  // Nothing of the developer's configuration, hooks or signing keys takes part.
  const run = (...args: string[]): string => {
    const date = `${1_790_000_000 + (tick += 1)} +0000`;
    return execFileSync('git', args, {
      cwd: dir,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { PATH: process.env['PATH'] ?? '', HOME: dir, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_AUTHOR_NAME: 'u', GIT_AUTHOR_EMAIL: 'u@example.invalid', GIT_COMMITTER_NAME: 'u', GIT_COMMITTER_EMAIL: 'u@example.invalid', GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date },
    });
  };
  const git: Git = {
    run,
    write(path, content) {
      mkdirSync(dirname(join(dir, path)), { recursive: true });
      writeFileSync(join(dir, path), content);
    },
    commit(message) {
      run('add', '-A');
      run('commit', '--allow-empty', '-m', message);
      return git.head();
    },
    head: () => must(parseCommitSha(run('rev-parse', 'HEAD').trim()), 'a 40-character SHA'),
    tree: () => run('rev-parse', 'HEAD^{tree}').trim(),
    diff: () => run('diff', '--no-color', '--full-index', 'main...HEAD'),
  };
  run('init', '-q', '-b', 'main');
  git.write('ripple.yml', MONOREPO_YML);
  git.write(TOKENS_FILE, V1_TOKENS);
  git.write('core-auth/src/internal/hash.ts', "const salt = (value: string) => `${value}!`;\nexport const hash = (value: string) => salt(value);\n");
  git.write('billing-service/src/invoice.ts', "import type { TokenPayload } from '../../core-auth/src/tokens';\nexport const owner = (t: TokenPayload) => t.sub;\n");
  git.write('user-portal/src/login.ts', "import { encode } from '../../core-auth/src/tokens';\nexport const login = encode;\n");
  git.write('marketing-site/src/home.ts', "export const title = 'Welcome';\n");
  git.commit('base');
  run('checkout', '-q', '-b', 'feature');
  return git;
}

export function fileDiff(path: string, removed: readonly string[], added: readonly string[]): string {
  const lines = [...removed.map((line) => `-${line}`), ...added.map((line) => `+${line}`)];
  return [`diff --git a/${path} b/${path}`, `--- a/${path}`, `+++ b/${path}`, `@@ -1,${removed.length} +1,${added.length} @@`, ...lines, ''].join('\n');
}

export const TOKEN_PAYLOAD_DIFF = fileDiff(TOKENS_FILE, ['  sub: string;'], ['  sub: string;', '  tenant: string;']);

export const sha = (digit: string): CommitSha => must(parseCommitSha(digit.repeat(40)));

// --- the agent ----------------------------------------------------------------------

class Tokens implements AgentTokenStore {
  readonly records = new Map<string, AgentTokenRecord>();
  readonly claims = new Set<string>();
  ids: readonly string[] = [];
  async getToken(id: string) { return this.records.get(id) ?? null; }
  async putToken(record: AgentTokenRecord) { this.records.set(record.id, record); }
  async listTokenIds() { return this.ids; }
  async putTokenIds(ids: readonly string[]) { this.ids = ids; }
  async claimOnce(name: string) { return this.claims.has(name) ? false : (this.claims.add(name), true); }
}

export interface Rpc {
  readonly status: number;
  readonly headers: Readonly<Record<string, readonly string[]>>;
  readonly body: { readonly jsonrpc?: string; readonly id?: unknown; readonly result?: Record<string, unknown>; readonly error?: { readonly code: number; readonly message: string } };
}

export interface ToolAnswer {
  readonly output: unknown;
  readonly error: { readonly code: string; readonly message: string; readonly retryable: boolean } | null;
}

export const RATIONALE = 'Migrated TokenPayload to v2 with backward-compatible fallback.';
export const REPO = { workspace: 'acme', repo_slug: 'auth-service' } as const;

export const eventFor = (prId = TEST_PR.prId): MergeCheckEvent => ({ ...checkEvent, pullrequest: { id: prId } });
export const keyFor = (headSha: CommitSha, prId = TEST_PR.prId): AnalysisKey => ({ ...TEST_PR, prId, headSha });

export async function world(options: { readonly yml?: string; readonly diff?: string } = {}) {
  const wired = wire();
  const { gate, brain, gateDeps, brainDeps } = wired;
  const capsuleDeps = memoryCapsules(gateDeps.now);
  gate.bitbucket.files.set('ripple.yml', options.yml ?? MONOREPO_YML);
  gate.bitbucket.diff = options.diff ?? TOKEN_PAYLOAD_DIFF;
  gate.bitbucket.authorAccountId = USER_U.accountId;
  brain.spaces.add('AUTH', 'Core Auth', USER_U).add('BILLING', 'Billing Service', BILLING_LEAD).add('PORTAL', 'User Portal', PORTAL_LEAD).add('MARKETING', 'Marketing Site', MARKETING_LEAD);
  brain.graph.spaceTeams.set(space('BILLING'), [BILLING_TEAM]);
  brain.graph.members.set(BILLING_TEAM.teamAri, [BILLING_LEAD, BILLING_DEV, USER_U]);
  for (const [key, lead] of [['PORTAL', PORTAL_LEAD], ['MARKETING', MARKETING_LEAD]] as const) {
    brain.graph.spaceTeams.set(space(key), [team(key.toLowerCase())]);
    brain.graph.members.set(team(key.toLowerCase()).teamAri, [lead]);
  }

  const tokens = new Tokens();
  const context = { now: gateDeps.now, workspaceUuid: TEST_PR.workspaceUuid };
  const tokenFor = async (who: RosterMember): Promise<string> => {
    const issued = await issueToken(tokens, context, who.accountId, { label: 'Migration bot', repositories: ['acme/auth-service'], days: 30 });
    if (!issued.ok) throw new Error(`test setup: ${issued.error}`);
    tokens.claims.clear(); // Issuing takes turns, one a minute: let the next one in.
    return issued.value.token;
  };
  const token = await tokenFor(SPONSOR);

  let id = 0;
  /** One HTTP request to the MCP endpoint, exactly as an agent's client sends it. */
  const http = async (method: string, params: object, as: string | null = token): Promise<Rpc> => {
    const ports = {
      authenticate: (bearer: string) => authenticateToken(tokens, context, bearer),
      allowCall: (tokenId: string) => claimCall(tokens, tokenId, gateDeps.now()),
      run: toolRunner(brainDeps),
      runCapsule: (principal: AgentPrincipal, name: CapsuleToolName, args: object) => capsuleToolRunner(capsuleDeps)(tokenCapsuleAccess(principal), name, args),
      log: () => undefined,
    };
    const headers: Record<string, string[]> = { 'Content-Type': ['application/json'], Accept: ['application/json, text/event-stream'] };
    if (as !== null) headers['Authorization'] = [`Bearer ${as}`];
    const response = await handleMcp(ports, { method: 'POST', userPath: '/mcp', headers, body: JSON.stringify({ jsonrpc: '2.0', id: (id += 1), method, params }) });
    return { status: response.statusCode, headers: response.headers as Rpc['headers'], body: JSON.parse(response.body) };
  };
  const tool = async (name: McpToolName, args: object, as: string = token): Promise<ToolAnswer> => {
    const { body } = await http('tools/call', { name, arguments: args }, as);
    const result = must(body.result, `a tool result, got ${JSON.stringify(body)}`);
    const [content] = result['content'] as { text: string }[];
    return { output: result['structuredContent'] ?? null, error: JSON.parse(must(content).text).error ?? null };
  };

  const check = (prId?: number): Promise<MergeCheckOutcome> => evaluateMergeCheck(gateDeps, eventFor(prId));

  return {
    ...wired,
    token,
    tokenFor,
    http,
    tool,
    check,
    policies: async (as?: string, prId = TEST_PR.prId) => (await tool('ripple_get_blocking_policies', { ...REPO, pr_id: String(prId) }, as)),
    simulate: (diff: string, as?: string) => tool('ripple_simulate_impact', { ...REPO, diff }, as),
    petition: (change: object = {}, as?: string) => tool('ripple_petition_consent', { pr_id: '7', downstream_space: 'BILLING', justification: RATIONALE, ...change }, as),
    /** What Bitbucket is told: does the merge button work? */
    async merge(prId?: number): Promise<'MERGE_PERMITTED' | 'MERGE_BLOCKED'> {
      return toMergeCheckResponse(await check(prId)).success ? 'MERGE_PERMITTED' : 'MERGE_BLOCKED';
    },
    /** Moves the branch. Gate sees it, and Brain analyses whatever Gate then asks for. */
    async push(headSha: CommitSha, diff?: string, prId?: number): Promise<void> {
      gate.bitbucket.headSha = headSha;
      if (diff !== undefined) gate.bitbucket.diff = diff;
      await check(prId);
      for (const job of brain.queue.jobs.splice(0)) await runAnalysisJob(brainDeps, job);
      gate.clock.now = new Date(gate.clock.now.getTime() + 1000);
    },
    /** A person signs in Bitbucket. Returns Ripple's refusal, or null if it was recorded. */
    async sign(who: RosterMember, spaceKey: string, headSha = gate.bitbucket.headSha, prId?: number): Promise<string | null> {
      const result = await requestSignoff(gateDeps, keyFor(headSha, prId), space(spaceKey), who);
      if (!result.ok) return result.error.kind === 'REJECTED' ? result.error.reason : `BRAIN: ${JSON.stringify(result.error.error)}`;
      return result.value.outcome === 'REJECTED' ? result.value.reason : null;
    },
    /** A person presses Approve & Sign on the Jira card. */
    approveInJira(who: RosterMember, spaceKey: string) {
      const card = this.card(spaceKey);
      return approveConsent(brainDeps, card.issueKey, who.accountId, card.key.headSha);
    },
    card: (spaceKey: string) => must([...brain.store.consents.values()].find((entry) => entry.spaceKey === spaceKey), `a consent card in ${spaceKey}`),
    /** Every signature the change needs, from people who may give them. */
    async signEverything(prId?: number): Promise<void> {
      for (const [who, spaceKey] of [[BILLING_DEV, 'BILLING'], [PORTAL_LEAD, 'PORTAL']] as const) {
        const refused = await this.sign(who, spaceKey, gate.bitbucket.headSha, prId);
        if (refused !== null) throw new Error(`test setup: ${who.displayName} could not sign ${spaceKey}: ${refused}`);
      }
    },
    /** The stored signature itself, as somebody who can read storage would extract it. */
    storedSignoff(headSha: CommitSha, spaceKey: string, prId?: number): SignoffRecord {
      return must(gate.store.signoffs.get(`${analysisKeyString(keyFor(headSha, prId))}:${spaceKey}`)?.get(1), `a stored sign-off of ${spaceKey}`);
    },
    /** A correctly signed request to Gate, around whatever decision is in it. */
    async pushDecision(decision: unknown, key: SigningKey = SHARED) {
      const body = JSON.stringify({ v: 'v1', decision });
      const headers = Object.fromEntries(Object.entries(signRequest({ method: 'POST', path: GATE_ROUTES.decision, body }, key, gate.clock.now.getTime())).map(([name, value]) => [name, [value]]));
      const response = await handleGateRequest(gateDeps, { method: 'POST', userPath: GATE_ROUTES.decision, headers, body });
      return { status: response.statusCode, body: JSON.parse(response.body) as { outcome?: string; state?: string; error?: { code?: string } } };
    },
    /** Everything Gate decides from. No tool may change a byte of it. */
    gateState: () => JSON.stringify([[...gate.store.records], [...gate.store.signoffs].map(([name, slots]) => [name, [...slots]]), [...gate.store.pointers], [...gate.store.destinations]]),
  };
}

export type World = Awaited<ReturnType<typeof world>>;

/** A pull request that everybody has agreed to. */
export async function signedWorld(headSha: CommitSha = sha('a'), diff?: string): Promise<World> {
  const w = await world(diff === undefined ? {} : { diff });
  await w.push(headSha);
  await w.signEverything();
  expect(await w.merge(), 'test setup: a fully signed commit must be mergeable, or the test would prove nothing').toBe('MERGE_PERMITTED');
  return w;
}

export type SignoffDecision = Extract<Decision, { type: 'SIGNOFF' }>;

export function signoffDecision(key: AnalysisKey, who: RosterMember, spaceKey: string, secret: SigningKey = SHARED): SignoffDecision {
  const body = { type: 'SIGNOFF' as const, key, spaceKey: space(spaceKey), signer: who, authorization: 'ROSTER_MEMBER' as const, decidedAt: '2026-11-26T10:00:05.000Z' as SignoffDecision['decidedAt'] };
  return { ...body, attestation: attest(factsOf(body), secret) };
}

/** The decision a stored signature came from, as it would be sent again. */
export function replayOf(stored: SignoffRecord, key: AnalysisKey): SignoffDecision {
  return { type: 'SIGNOFF', key, spaceKey: stored.spaceKey, signer: stored.signer, authorization: stored.authorization, decidedAt: stored.signedAt, attestation: stored.attestation } as SignoffDecision;
}

// --- Atlassian Document Format ------------------------------------------------------

export interface AdfNode {
  readonly type: string;
  readonly text?: string;
  readonly attrs?: { readonly id?: string; readonly panelType?: string };
  readonly marks?: readonly { readonly type: string }[];
  readonly content?: readonly AdfNode[];
}
export const nodesOf = (node: AdfNode): AdfNode[] => [node, ...(node.content ?? []).flatMap(nodesOf)];
export const adfNodes = (document: AdfDocument | undefined): AdfNode[] => nodesOf(must(document, 'a Jira comment') as unknown as AdfNode);
/** Text as a reader sees it: hard breaks are line breaks. */
export const adfText = (document: AdfDocument | undefined): string => adfNodes(document).map((node) => (node.type === 'hardBreak' ? '\n' : (node.text ?? ''))).join('');
