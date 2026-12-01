/**
 * The three agent tools. Agents decide what, code decides whether: a tool explains, predicts or
 * asks people to look, and nothing it can reach signs, approves, overrides or releases anything.
 *
 * Every tool first establishes that the principal may know about the repository. Until it has, the
 * only answers are "not found" and "try again", so nothing can be learnt by probing.
 */
import {
  CONTRACT_VERSION,
  DIFF_COMMAND,
  MIN_PETITION_CHARS,
  analysisKeyString,
  err,
  errorMessage,
  getBlockingPoliciesInputSchema,
  getBlockingPoliciesOutputSchema,
  isoNow,
  ok,
  parseAccountId,
  parsePetitionPr,
  parseSpaceKey,
  petitionConsentInputSchema,
  petitionConsentOutputSchema,
  prKeyString,
  simulateImpactInputSchema,
  simulateImpactOutputSchema,
  type AccountId,
  type AnalysisKey,
  type CompleteVerdict,
  type GetBlockingPoliciesInput,
  type InspectResponse,
  type IsoTimestamp,
  type JiraIssueKey,
  type McpToolError,
  type MergeStatus,
  type PetitionConsentInput,
  type PetitionTarget,
  type PolicyBlocker,
  type Result,
  type RosterMember,
  type SignoffRequirement,
  type SimulateImpactInput,
  type SimulateResponse,
  type SpaceKey,
} from '@ripple/contracts';
import type { z } from 'zod';
import { audit } from '../audit.ts';
import { openMissingCard, repointCard } from '../consent.ts';
import { approvalsNeeded, eligibleSigners, officerRefusal, requestedOverride, subject, type Subject } from '../eligibility.ts';
import { resolveOwnership } from '../ownership.ts';
import { workspaceMatches } from '../pairing.ts';
import type { BrainDeps } from '../ports.ts';
import { BRAIN_STORAGE, MAX_PETITIONS_PER_PR, MAX_PETITION_ATTEMPTS, MAX_SPONSORS, type PetitionRecord } from '../types.ts';
import { POSTING_STUCK_MS, contentHash, documentFits, endAttempt, endPetitions, petitionDocument, petitionId, sanitise, spelledOut, sponsors, visibleLength, voidedAt } from './petition.ts';
import type { AgentPrincipal, ToolOutcome, ToolRunner } from './ports.ts';

export const ROSTER_ESTIMATE_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
export const INVALID_CONFIG_RULE = 'CONFIG.invalid-ripple-yml';

// --- errors -------------------------------------------------------------------

const toolError = (code: McpToolError['code'], message: string, retryable = false): McpToolError => ({ code, message, retryable });

/** One value for "does not exist" and "you may not know": they must not differ by a byte. */
export const NOT_FOUND = toolError('NOT_FOUND', 'There is no such repository or pull request, or you may not see it, or that could not be checked just now.');
export const INTERNAL = toolError('INTERNAL', 'Ripple hit an internal error.');
const NOT_PAIRED = toolError('NOT_PAIRED', 'Ripple is not paired with a Bitbucket workspace. A Jira admin has to pair it first.');
const UNAVAILABLE = toolError('UPSTREAM_UNAVAILABLE', 'Ripple could not read everything it needs from Bitbucket and Jira. Try again in a minute.', true);
const PR_NOT_OPEN = toolError('PR_NOT_OPEN', 'This pull request is not open.');
const NOT_A_DIFF = toolError('INVALID_INPUT', `diff: this is not complete, unedited git diff output. Commit everything, run \`${DIFF_COMMAND}\` and send all of it.`);
const NO_ELIGIBLE_SIGNER = toolError('NO_ELIGIBLE_SIGNER', 'Nobody can consent for this space on this commit, so there is nobody to petition. Only a risk officer can release it.');
const ALREADY_PETITIONED = toolError('ALREADY_PETITIONED', 'Another agent already petitioned this space for this commit. Its owners have been asked; wait for them.');
const PRINCIPAL_ALREADY_SIGNED = toolError('PRINCIPAL_ALREADY_SIGNED', 'The person you act for has signed this commit, or has tried to, so you may not petition for it.');
const AUTHOR_UNKNOWN = toolError('NO_ELIGIBLE_SIGNER', 'The author of this pull request has no Atlassian account, so nobody can consent to it or override it. Somebody with an account has to open it.');
const FORBIDDEN_SPACE = toolError('FORBIDDEN_SPACE', 'You may not be told who owns this space or write to its card. Ask a person who can see it.');
const NOT_CAUGHT_UP = toolError('UPSTREAM_UNAVAILABLE', 'Ripple has not caught up with the newest push to this pull request. Try again in a minute.', true);
const NO_CARD = toolError('UPSTREAM_UNAVAILABLE', 'The consent card of this space is not ready yet. Try again in a few minutes.', true);
const IN_PROGRESS = toolError('RATE_LIMITED', 'This petition is being posted, or its last attempt ended moments ago. Try again in two minutes.', true);
const QUOTA_USED = toolError('RATE_LIMITED', `This pull request has used all ${MAX_PETITIONS_PER_PR} of its petitions to this space. Ask its owners directly.`);
const TOO_MANY_SPONSORS = toolError('RATE_LIMITED', 'Agents have petitioned for too many people on this commit. Ask its owners directly.');
const EXHAUSTED = toolError('UPSTREAM_UNAVAILABLE', 'The petition could not be posted after several attempts. Ask the owners of this space directly.');
/** In place of a team's name, for a principal that may not be told it. */
export const WITHHELD = 'Withheld';
const principalNeeded = (spaceKey: SpaceKey): McpToolError =>
  toolError('PRINCIPAL_NEEDED', `${spaceKey} cannot be signed without the person you act for, and petitioning would exclude them. Ask them to review it, or have somebody else's agent petition.`);
const invalid = (field: string, rule: string): McpToolError => toolError('INVALID_INPUT', `${field}: ${rule}.`);

const tooShort = (field: string): McpToolError => invalid(field, `must be at least ${MIN_PETITION_CHARS} visible characters`);

/** Names the field and the rule. The value stays out: it is the agent's text, and errors get read by models. */
function invalidArguments(issue: z.core.$ZodIssue | undefined): McpToolError {
  const field = issue?.path[0];
  if (issue === undefined || typeof field !== 'string') return toolError('INVALID_INPUT', 'arguments: must be an object with only the documented fields.');
  switch (issue.code) {
    case 'too_small':
      return invalid(field, `must be at least ${issue.minimum} characters`);
    case 'too_big':
      return invalid(field, `must be at most ${issue.maximum} characters`);
    case 'invalid_type':
      return invalid(field, 'is missing or is not a string');
    default:
      return invalid(field, 'does not have the documented form');
  }
}

// --- finding the pull request, and who may know about it ----------------------

/** Null = the principal may know about this repository. */
async function denied(principal: AgentPrincipal, fullName: string, serviceSpace: SpaceKey | null): Promise<McpToolError | null> {
  const access = await principal.mayAccess({ fullName, serviceSpace });
  if (!access.ok) {
    // Only of a repository that exists can this fail, so "try again" would say that it does.
    console.error(`agent access to ${fullName} could not be checked: ${access.error}`);
    return NOT_FOUND;
  }
  return access.value ? null : NOT_FOUND;
}

type Found = Extract<InspectResponse, { outcome: 'FOUND' }>;

/**
 * Null = the principal may know about this repository. Settled before anything else is done with it,
 * and until it is, every answer is the same, however it came about.
 */
async function mayKnow(deps: BrainDeps, principal: AgentPrincipal, workspace: string, repoSlug: string): Promise<McpToolError | null> {
  // A token's access depends on names alone, so nobody is asked about a repository it does not list.
  if (principal.kind === 'TOKEN') return denied(principal, `${workspace}/${repoSlug}`, null);
  const owner = await deps.gate.owner({ v: CONTRACT_VERSION, workspace, repoSlug });
  if (owner.ok && owner.value.outcome === 'FOUND') return denied(principal, owner.value.fullName, owner.value.serviceSpace);
  console.error(`owner of ${workspace}/${repoSlug}: ${owner.ok ? owner.value.outcome : `${owner.error.kind}: ${owner.error.message}`}`);
  return NOT_FOUND;
}

/** What is on record for the live pull request, once the principal is known to be allowed to know it. */
async function inspect(deps: BrainDeps, principal: AgentPrincipal, workspace: string, repoSlug: string, prId: number): Promise<Result<Found, McpToolError>> {
  const hidden = await mayKnow(deps, principal, workspace, repoSlug);
  if (hidden !== null) return err(hidden);
  const response = await deps.gate.inspect({ v: CONTRACT_VERSION, workspace, repoSlug, prId });
  if (!response.ok) {
    console.error(`inspect failed: ${response.error.kind}: ${response.error.message}`);
    return err(UNAVAILABLE);
  }
  const found = response.value;
  switch (found.outcome) {
    case 'UNAVAILABLE':
      console.error(`inspect unavailable: ${found.message}`);
      return err(UNAVAILABLE);
    case 'NOT_FOUND':
      return err(NOT_FOUND);
    case 'NOT_OPEN':
      return err((await denied(principal, found.fullName, found.serviceSpace)) ?? PR_NOT_OPEN);
    case 'FOUND': {
      if (!workspaceMatches(deps, found.key.workspaceUuid) || found.key.prId !== prId) {
        console.error('inspect answered for another pull request');
        return err(UNAVAILABLE);
      }
      const refused = await denied(principal, found.fullName, found.serviceSpace);
      return refused === null ? ok(found) : err(refused);
    }
  }
}

type Blocked = Found & { readonly verdict: CompleteVerdict };

/** Waiting for people, and provably so: what a tampered record is waiting for means nothing. */
const isBlocked = (found: Found): found is Blocked => found.state === 'SIGNOFF_REQUIRED' && found.intact && found.verdict !== null;

const signatures = (found: Found, requirement: SignoffRequirement): number => found.signed.filter((entry) => entry.spaceKey === requirement.spaceKey).length;

const isShort = (found: Found, requirement: SignoffRequirement): boolean => signatures(found, requirement) < approvalsNeeded(requirement);

/**
 * The spaces of this commit whose owners the principal may be told. Only those that the main branch
 * declares: otherwise whoever wrote the change, or the branch it aims at, chose whom to ask about.
 * Nothing that depends on the people of any other space may show in an answer.
 */
async function disclosed(principal: AgentPrincipal, found: Blocked): Promise<Result<ReadonlySet<SpaceKey>, string>> {
  const spaces = found.verdict.signoffRequirements.map(({ spaceKey }) => spaceKey).filter((spaceKey) => found.mainSpaces.includes(spaceKey));
  const visible = new Set<SpaceKey>();
  for (const [index, answer] of (await Promise.all(spaces.map((spaceKey) => principal.maySeeSpace(spaceKey)))).entries()) {
    const spaceKey = spaces[index];
    if (!answer.ok) return answer;
    if (answer.value && spaceKey !== undefined) visible.add(spaceKey);
  }
  return ok(visible);
}

/**
 * Could some officer still override this commit? Judged as the override is, with the names that are
 * known here: of somebody on no roster the principal may see there is none, so they count as able
 * until they try.
 */
async function exceptionPossible(deps: BrainDeps, key: AnalysisKey, { verdict, pullRequest }: Subject, sponsored: ReadonlySet<AccountId>, visible: ReadonlySet<SpaceKey>): Promise<boolean> {
  const { riskProjectKey, overrideStatus, riskOfficers } = await deps.store.getSettings();
  if (riskProjectKey === '' || overrideStatus === '' || pullRequest.authorAccountId === null) return false;
  const filed = await deps.store.getException(key);
  const known = verdict.signoffRequirements
    .filter(({ spaceKey }) => visible.has(spaceKey))
    .flatMap(({ roster, ownership }) => [...(roster.status === 'VERIFIED' ? roster.members : []), ...(ownership.lead === null ? [] : [ownership.lead])]);
  const names = new Map(known.map((person) => [person.accountId, person.displayName]));
  const refused = await Promise.all(
    riskOfficers.map(async (id) => {
      const officer = parseAccountId(id);
      if (officer === null) return true;
      const requested = await requestedOverride(deps.store, key, officer, filed);
      return officerRefusal(pullRequest, officer, names.get(officer) ?? null, requested, sponsored) !== null;
    }),
  );
  return refused.includes(false);
}

/** Signing is judged by Brain's own analysis, so that is what says who can; Gate says what was signed. */
const signersOf = (local: Subject, requirement: SignoffRequirement, found: Found, excluded: ReadonlySet<AccountId>): RosterMember[] =>
  eligibleSigners(local, local.verdict.signoffRequirements.find((entry) => entry.spaceKey === requirement.spaceKey) ?? requirement, found.signed, excluded);

const missing = (found: Found, requirement: SignoffRequirement): number => approvalsNeeded(requirement) - signatures(found, requirement);

// --- ripple_get_blocking_policies ---------------------------------------------

async function blockingPolicies(deps: BrainDeps, principal: AgentPrincipal, input: GetBlockingPoliciesInput): Promise<ToolOutcome<'ripple_get_blocking_policies'>> {
  const inspected = await inspect(deps, principal, input.workspace, input.repo_slug, Number(input.pr_id));
  if (!inspected.ok) return inspected;
  const found = inspected.value;
  const answer = (merge_status: MergeStatus, blockers: readonly PolicyBlocker[]) => ok({ head_commit_sha: found.key.headSha, merge_status, blockers });
  if (found.check.status !== 'FAILED') return answer('PASSED', []);
  if (!isBlocked(found)) return answer('BLOCKED', []);

  const local = await subject(deps, found.key);
  if (local === null) return err(UNAVAILABLE);
  const sponsored = await sponsors(deps.store, found.key);
  const shown = await disclosed(principal, found);
  if (!shown.ok) return err(UNAVAILABLE);
  const can_request_exception = await exceptionPossible(deps, found.key, local, sponsored, shown.value);
  const short = found.verdict.signoffRequirements.filter((requirement) => isShort(found, requirement));

  let hopeless = false;
  const blockers = short.map((requirement): PolicyBlocker => {
    const signers = signersOf(local, requirement, found, sponsored);
    const visible = shown.value.has(requirement.spaceKey);
    // Even if everybody who still can signs, this space stays short. Only of a space it may see: it says how many there are.
    if (visible && signers.length < missing(found, requirement)) hopeless = true;
    const team = requirement.ownership.teams.map((entry) => entry.displayName).join(' / ') || requirement.ownership.lead?.displayName || 'Unresolved owner';
    return {
      downstream_space: requirement.spaceKey,
      team_name: visible ? spelledOut(team) : WITHHELD,
      files_touched: (found.verdict.service.touched?.[requirement.spaceKey] ?? []).map((path) => spelledOut(path)),
      required_approvals: approvalsNeeded(requirement),
      current_signatures: signatures(found, requirement),
      signers_roster: visible ? signers.map((member) => spelledOut(member.displayName)) : [],
      can_request_exception,
    };
  });
  // With no known author an officer could not act either: there is nobody to send the agent to.
  return answer(hopeless && local.pullRequest.authorAccountId !== null ? 'NEEDS_RISK_OFFICER' : 'BLOCKED', blockers);
}

// --- ripple_simulate_impact ---------------------------------------------------

/** Roughly who would have to sign. Only ever an estimate, so every failure just leaves people out. */
async function likelySigners(deps: BrainDeps, principal: AgentPrincipal, spaceKey: SpaceKey): Promise<readonly RosterMember[]> {
  try {
    const visible = await principal.maySeeSpace(spaceKey);
    if (!visible.ok || !visible.value) return [];
    const space = await deps.spaces.getSpace(spaceKey);
    if (space.ok && space.value !== null) {
      const { roster } = await resolveOwnership(deps.graph, space.value);
      if (roster.status === 'VERIFIED') return roster.members;
    }
    const estimate = await deps.store.getRosterEstimate(spaceKey);
    const fresh = estimate !== null && deps.now().getTime() - Date.parse(estimate.resolvedAt) < ROSTER_ESTIMATE_MAX_AGE_MS;
    return fresh ? estimate.members : [];
  } catch (cause) {
    console.warn(`signers of ${spaceKey} could not be estimated: ${errorMessage(cause)}`);
    return [];
  }
}

/** Would the analysis fail because Jira does not know the service's own space? Asked if there would be one, and nothing else decides. */
async function unknownService(deps: BrainDeps, { serviceSpace, rules, affected }: Extract<SimulateResponse, { outcome: 'SIMULATED' }>): Promise<Result<boolean, McpToolError>> {
  // Null unless the main branch declares it: a space that only the diff names is not looked up for whoever wrote the diff.
  if (serviceSpace === null || rules.length === 0 || affected.length > 0) return ok(false);
  const space = await deps.spaces.getSpace(serviceSpace);
  if (space.ok) return ok(space.value === null);
  console.error(`simulate: space ${serviceSpace}: ${space.error.message}`);
  return err(UNAVAILABLE);
}

async function simulateImpact(deps: BrainDeps, principal: AgentPrincipal, input: SimulateImpactInput): Promise<ToolOutcome<'ripple_simulate_impact'>> {
  const { workspace, repo_slug: repoSlug, diff } = input;
  const hidden = await mayKnow(deps, principal, workspace, repoSlug);
  if (hidden !== null) return err(hidden);
  const response = await deps.gate.simulate({ v: CONTRACT_VERSION, workspace, repoSlug, diff });
  if (!response.ok) {
    console.error(`simulate failed: ${response.error.kind}: ${response.error.message}`);
    return err(UNAVAILABLE);
  }
  const simulated = response.value;
  switch (simulated.outcome) {
    case 'UNAVAILABLE':
      console.error(`simulate unavailable: ${simulated.message}`);
      return err(UNAVAILABLE);
    case 'NOT_FOUND':
      return err(NOT_FOUND);
    case 'NOT_A_DIFF':
      return err(NOT_A_DIFF);
    case 'SIMULATED': {
      const refused = await denied(principal, simulated.fullName, simulated.serviceSpace);
      if (refused !== null) return err(refused);
      // Blocked by its analysis failing, even if it would affect nobody: the space it names has to exist.
      const gone = await unknownService(deps, simulated);
      if (!gone.ok) return gone;
      const broken = simulated.declaration === 'INVALID' || gone.value;
      // The analysis would look up spaces that only the diff names. Whether it would find them is not
      // for whoever wrote the diff to learn, so it counts as if it would not.
      // One that only the branch still has cannot be read from a diff at all.
      const unproven = (simulated.declaration === 'PROPOSED' || simulated.declaration === 'REMOVED') && simulated.rules.length > 0;
      // Spaces that only the diff itself names are not looked up for whoever wrote the diff.
      const trusted = simulated.declaration === 'VALID' ? simulated.affected : [];
      const signers = await Promise.all(trusted.map(({ spaceKey }) => likelySigners(deps, principal, spaceKey)));
      return ok({
        triggered_rules: broken ? [...simulated.rules, INVALID_CONFIG_RULE] : simulated.rules,
        impacted_downstream_spaces: simulated.affected.map(({ spaceKey }) => spaceKey),
        will_block_merge: broken || unproven || simulated.affected.length > 0,
        estimated_signers: [...new Set(signers.flat().map((member) => spelledOut(member.displayName)))].sort(),
      });
    }
  }
}

// --- ripple_petition_consent --------------------------------------------------

/** The pull request the agent means. A number alone is enough only where it cannot mean two. */
async function locate(deps: BrainDeps, principal: AgentPrincipal, { workspace, repoSlug, prId }: PetitionTarget): Promise<Result<Found, McpToolError>> {
  if (workspace !== null && repoSlug !== null) return inspect(deps, principal, workspace, repoSlug, prId);
  const names = (principal.repositories ?? []).map((name) => `${name}#${prId}`);
  const only = names.length === 1 ? parsePetitionPr(names[0] ?? '') : null;
  if (only !== null && only.workspace !== null && only.repoSlug !== null) return inspect(deps, principal, only.workspace, only.repoSlug, prId);
  const which = names.length === 0 ? `workspace/repository#${prId}` : [...names].sort().join(', ');
  return err(toolError('AMBIGUOUS_PR', `Name the repository, since the number alone can mean several pull requests: ${which}.`));
}

type NextStep = { readonly kind: 'ANSWER'; readonly petition: PetitionRecord } | { readonly kind: 'POST'; readonly attempt: number };

/** Pure: what the last attempt for this commit and space, void since `ended` if at all, leaves to do. */
function nextStep(last: PetitionRecord | undefined, ended: IsoTimestamp | null, onBehalfOf: AccountId, now: Date): Result<NextStep, McpToolError> {
  if (last === undefined) return ok({ kind: 'POST', attempt: 1 });
  if (ended === null && last.state === 'POSTED') return last.onBehalfOf === onBehalfOf ? ok({ kind: 'ANSWER', petition: last }) : err(ALREADY_PETITIONED);
  // However it went, whoever was at it, in Jira too, may still be at it for this long.
  const resting = now.getTime() - Date.parse(ended ?? last.updatedAt) < POSTING_STUCK_MS;
  if (resting && last.state !== 'REFUSED') return err(IN_PROGRESS);
  // Nobody is being asked right now: it died, it failed, or its commit went and came back. Anyone may ask.
  return last.attempt >= MAX_PETITION_ATTEMPTS ? err(EXHAUSTED) : ok({ kind: 'POST', attempt: last.attempt + 1 });
}

/**
 * The space's consent card, showing exactly this commit: opened if the worker could not, moved here
 * if it shows another, since Gate has just said that this is the head. Null if neither worked.
 */
async function consentCard(deps: BrainDeps, key: AnalysisKey, local: Subject, spaceKey: SpaceKey): Promise<JiraIssueKey | null> {
  const read = async () => {
    const task = await deps.store.getConsentTask(prKeyString(key), spaceKey);
    return task === null ? null : deps.store.getConsent(task.issueKey);
  };
  let record = await read();
  if (record === null) await openMissingCard(deps, key, local, spaceKey);
  else if (analysisKeyString(record.key) !== analysisKeyString(key)) await repointCard(deps, record, key);
  record = await read();
  return record !== null && record.spaceKey === spaceKey && analysisKeyString(record.key) === analysisKeyString(key) ? record.issueKey : null;
}

/** The space the principal may see, if any, that could be signed as things stand, but not without the person it acts for. */
function needing(local: Subject, found: Blocked, visible: ReadonlySet<SpaceKey>, onBehalfOf: AccountId, sponsored: ReadonlySet<AccountId>): SignoffRequirement | undefined {
  const without = new Set([...sponsored, onBehalfOf]);
  const enough = (requirement: SignoffRequirement, excluded: ReadonlySet<AccountId>) => signersOf(local, requirement, found, excluded).length >= missing(found, requirement);
  return found.verdict.signoffRequirements.find((requirement) => visible.has(requirement.spaceKey) && enough(requirement, sponsored) && !enough(requirement, without));
}

async function petitionConsent(deps: BrainDeps, principal: AgentPrincipal, input: PetitionConsentInput): Promise<ToolOutcome<'ripple_petition_consent'>> {
  const { agent, onBehalfOf } = principal;

  // 1. What is asked for, with nothing in its text that could disguise it.
  const named = parsePetitionPr(input.pr_id);
  if (named === null) return err(invalid('pr_id', 'does not have the documented form'));
  const spaceKey = parseSpaceKey(input.downstream_space);
  if (spaceKey === null) return err(invalid('downstream_space', 'does not have the documented form'));
  const justification = sanitise(input.justification);
  if (visibleLength(justification) < MIN_PETITION_CHARS) return err(tooShort('justification'));
  const migrationStrategy = input.migration_strategy === undefined ? null : sanitise(input.migration_strategy);
  if (migrationStrategy !== null && visibleLength(migrationStrategy) < MIN_PETITION_CHARS) return err(tooShort('migration_strategy'));
  const evidenceUrl = input.automated_test_evidence_url ?? null;

  // 2 and 3. Which pull request, live, and only if the principal may know about it.
  const located = await locate(deps, principal, named);
  if (!located.ok) return located;
  const found = located.value;
  const { key } = found;
  if (named.headSha !== null && named.headSha !== key.headSha) {
    return err(toolError('STALE_COMMIT', `That commit is not the head any more; the head is ${key.headSha}. Read its blocking policies before petitioning for it.`));
  }

  // 4. There is something to consent to, the principal may write there, and somebody could consent.
  const requirement = isBlocked(found) ? found.verdict.signoffRequirements.find((entry) => entry.spaceKey === spaceKey) : undefined;
  if (!isBlocked(found) || requirement === undefined || !isShort(found, requirement)) {
    return err(toolError('NOT_BLOCKING', `${spaceKey} is not waiting for anybody's consent to commit ${key.headSha}.`));
  }
  const shown = await disclosed(principal, found);
  if (!shown.ok) return err(UNAVAILABLE);
  const visible = shown.value;
  if (!visible.has(spaceKey)) return err(FORBIDDEN_SPACE);
  const local = await subject(deps, key);
  if (local === null) return err(UNAVAILABLE);
  if (local.pullRequest.authorAccountId === null) return err(AUTHOR_UNKNOWN);
  const sponsored = await sponsors(deps.store, key);
  // From here on the person this agent acts for is out too, so they are not asked either.
  const reviewers = signersOf(local, requirement, found, new Set([...sponsored, onBehalfOf]));

  // 5. Nobody argues through an agent for what they have signed, in any space, or tried to sign.
  if (found.signed.some((entry) => entry.signer.accountId === onBehalfOf)) return err(PRINCIPAL_ALREADY_SIGNED);
  const hasDecided = async () => (await deps.store.claimedAt(BRAIN_STORAGE.deciding(key, onBehalfOf))) !== null;
  if (await hasDecided()) return err(PRINCIPAL_ALREADY_SIGNED);

  // 6. One petition per commit and space, and none that would leave a space without enough signers.
  const attempts = await deps.store.getPetitions(key, spaceKey);
  const last = attempts.at(-1);
  const step = nextStep(last, last === undefined ? null : await voidedAt(deps.store, last), onBehalfOf, deps.now());
  if (!step.ok) return step;
  const answer = (petition: Pick<PetitionRecord, 'id' | 'issueKey'>): ToolOutcome<'ripple_petition_consent'> =>
    ok({ petition_id: petition.id, jira_issue_key: petition.issueKey, status: 'PENDING_HUMAN_REVIEW' });
  if (step.value.kind === 'ANSWER') return answer(step.value.petition);
  // First whether it is the person this agent acts for who is missing: they can still sign.
  const lost = needing(local, found, visible, onBehalfOf, sponsored);
  if (lost !== undefined) {
    return err(principalNeeded(lost.spaceKey));
  }
  if (reviewers.length === 0) return err(NO_ELIGIBLE_SIGNER);

  const { attempt } = step.value;
  const content = { id: petitionId(key, spaceKey), attempt, key, spaceKey, agent, credential: principal.credential, onBehalfOf, justification, migrationStrategy, evidenceUrl };
  const asking = (people: readonly RosterMember[]) => petitionDocument(content, people, local.pullRequest.url);
  // Before anything is written: Jira would refuse it, and the attempt would be spent.
  if (!documentFits(asking(reviewers))) return err(invalid('justification', 'together with migration_strategy is too long for a Jira comment'));

  // 7. Until Gate goes by this head, nobody can sign it, and the petition would be void on arrival.
  const before = await deps.gate.status({ v: CONTRACT_VERSION, key });
  if (!before.ok) return err(UNAVAILABLE);
  if (!before.value.current) return err(NOT_CAUGHT_UP);
  // The card must show this very commit: that is where the reviewers will sign.
  const issueKey = await consentCard(deps, key, local, spaceKey);
  if (issueKey === null) return err(NO_CARD);
  // Every earlier attempt keeps its comment, if it has one, and that has to say that it has ended.
  for (const earlier of attempts) if (!(await endAttempt(deps, earlier))) return err(UNAVAILABLE);
  if (!sponsored.has(onBehalfOf) && sponsored.size >= MAX_SPONSORS) return err(TOO_MANY_SPONSORS);

  // 8. Where whoever moves the card will look for it; then the attempt itself, which only one call ever gets.
  if (!(await deps.store.rememberPetitioned(key, spaceKey))) return err(QUOTA_USED);
  const opened: PetitionRecord = { v: CONTRACT_VERSION, ...content, issueKey, state: 'OPENED', commentId: null, updatedAt: isoNow(deps.now()) };
  if (!(await deps.store.openPetition(opened))) return err(IN_PROGRESS);
  const become = async (change: Partial<PetitionRecord>): Promise<void> => deps.store.putPetition({ ...opened, ...change, updatedAt: isoNow(deps.now()) });
  const refuse = async (error: McpToolError): Promise<Result<never, McpToolError>> => (await become({ state: 'REFUSED' }), err(error));
  // On record first, then one more look at the card: see repointCard, the other side of this.
  const card = await deps.store.getConsent(issueKey);
  if (card === null || analysisKeyString(card.key) !== analysisKeyString(key)) return refuse(NOT_CAUGHT_UP);
  // Judged by exactly the sponsors before it: if somebody else takes the place, it is judged again.
  for (;;) {
    const barred = await sponsors(deps.store, key);
    if (barred.has(onBehalfOf)) break;
    if (barred.size >= MAX_SPONSORS) return refuse(TOO_MANY_SPONSORS);
    const short = needing(local, found, visible, onBehalfOf, barred);
    if (short !== undefined) return refuse(principalNeeded(short.spaceKey));
    if (signersOf(local, requirement, found, new Set([...barred, onBehalfOf])).length === 0) return refuse(NO_ELIGIBLE_SIGNER);
    if (await deps.store.addSponsor(key, onBehalfOf, barred.size + 1)) break;
  }
  // Out of the running first, then one more look: see petitionedMeanwhile, the other side of this.
  if (await hasDecided()) return refuse(PRINCIPAL_ALREADY_SIGNED);
  const document = asking(signersOf(local, requirement, found, await sponsors(deps.store, key)));
  // On the record before it is in front of anybody: no comment without an audit entry.
  const detail = { petitionId: opened.id, issueKey, spaceKey, headSha: key.headSha, agent, credential: opened.credential, onBehalfOf, attempt, contentHash: contentHash(opened) };
  await audit(deps.store, deps.signingKey, 'AGENT_PETITIONED', detail, deps.now());
  await become({ state: 'POSTING' });

  // 9. Ask.
  const posted = await deps.comments.post(issueKey, document);
  if (!posted.ok) {
    console.error(`petition ${opened.id}: comment on ${issueKey} failed: ${posted.error.message}`);
    await become({ state: 'FAILED' });
    return err(UNAVAILABLE);
  }
  await become({ state: 'POSTED', commentId: posted.value.commentId });

  // 10. A push may have landed while the comment was on its way. Not knowing is not "no": asking again answers.
  const status = await deps.gate.status({ v: CONTRACT_VERSION, key });
  if (!status.ok) return err(UNAVAILABLE);
  if (!status.value.current) {
    await endPetitions(deps, key, spaceKey);
    return err(toolError('STALE_COMMIT', 'A newer commit was pushed while the petition was being posted, so it is void. Read the blocking policies of the new head.'));
  }
  return answer(opened);
}

// --- running a tool -----------------------------------------------------------

async function validated<I, O>(input: z.ZodType<I>, output: z.ZodType<O>, args: unknown, tool: (input: I) => Promise<Result<O, McpToolError>>): Promise<Result<O, McpToolError>> {
  const decoded = input.safeParse(args);
  if (!decoded.success) return err(invalidArguments(decoded.error.issues[0]));
  const outcome = await tool(decoded.data);
  if (!outcome.ok) return outcome;
  const checked = output.safeParse(outcome.value);
  if (!checked.success) throw new Error(`output does not match its schema: ${errorMessage(checked.error)}`);
  return ok(checked.data);
}

export function toolRunner(deps: BrainDeps): ToolRunner {
  return async (principal, name, args): Promise<ToolOutcome> => {
    try {
      if (deps.pairing !== 'ACTIVE') return err(NOT_PAIRED);
      switch (name) {
        case 'ripple_get_blocking_policies':
          return await validated(getBlockingPoliciesInputSchema, getBlockingPoliciesOutputSchema, args, (input) => blockingPolicies(deps, principal, input));
        case 'ripple_simulate_impact':
          return await validated(simulateImpactInputSchema, simulateImpactOutputSchema, args, (input) => simulateImpact(deps, principal, input));
        case 'ripple_petition_consent':
          return await validated(petitionConsentInputSchema, petitionConsentOutputSchema, args, (input) => petitionConsent(deps, principal, input));
      }
    } catch (cause) {
      console.error(`${name} failed: ${errorMessage(cause)}`);
      return err(INTERNAL);
    }
  };
}
