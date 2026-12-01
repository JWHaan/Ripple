/**
 * What a petition is made of: its cleaned-up text, the Jira comment, who it disqualifies, and how
 * it ends. Kept apart from tools.ts so the consent card, sign-off and override can use it.
 *
 * Text from an agent is untrusted. Here it is only ever put in plain text nodes, under a heading
 * that says nobody verified it.
 */
import { createHash } from 'node:crypto';
import { CONTRACT_VERSION, analysisKeyString, errorMessage, ok, stableJson, type AccountId, type AnalysisKey, type IsoTimestamp, type RosterMember, type SpaceKey } from '@ripple/contracts';
import { adfCode, adfDocument, adfHeading, adfMention, adfPanel, adfParagraph, adfText } from '../adf.ts';
import { audit } from '../audit.ts';
import { eligibleSigners, subject } from '../eligibility.ts';
import type { BrainDeps, BrainStore } from '../ports.ts';
import { BRAIN_STORAGE, type AdfBlock, type AdfDocument, type AdfInline, type PetitionRecord } from '../types.ts';

export const MAX_PETITION_LINES = 60;
/** Jira refuses a comment over 32,767 characters; the rest is room for the VOID panel. */
export const MAX_DOCUMENT_CHARS = 30_000;
const MAX_MENTIONS = 10;

/**
 * Everything that could make the text look like something it is not, or say something nobody sees:
 * controls, formatting and direction characters, everything Unicode calls ignorable (variation
 * selectors, tags, fillers), private-use and unassigned code points, and half surrogate pairs.
 */
const UNSAFE = /[\p{Cc}\p{Cf}\p{Co}\p{Cn}\p{Cs}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}]/gu;
/** Symbols to Unicode, blank to a reader: an empty braille cell, a note without a head, a placeholder, two empty hieroglyphs. */
const BLANK = /[\u2800\u{1d159}\u{13441}\u{13442}\ufffc]/gu;
/** Spaces that look like a space: a run of them can spell out what nobody sees. */
const ODD_SPACE = /(?! )\p{Zs}/gu;
/** Everything in a name that a reader would not see, or would take for an ordinary space. */
const UNSEEN = new RegExp(`${UNSAFE.source}|${BLANK.source}|${ODD_SPACE.source}`, 'gu');
/** Enough for every written language; more only serves to paint over the lines around it. */
const STACKED_MARKS = /(\p{M}{4})\p{M}+/gu;

/** Pure: agent text as it is stored and shown. May come out shorter than it went in, or empty. */
export function sanitise(raw: string): string {
  const unbroken = raw.replace(/\r\n|[\r\u2028\u2029]/g, '\n').split('\n').map((line) => line.replace(/\t/g, ' ').replace(UNSAFE, '').replace(BLANK, ' ').replace(ODD_SPACE, ' '));
  const lines = unbroken.join('\n').normalize('NFC').replace(STACKED_MARKS, '$1').trim().split('\n');
  if (lines.length <= MAX_PETITION_LINES) return lines.join('\n');
  const excess = lines.slice(MAX_PETITION_LINES - 1).filter((line) => line.trim() !== '');
  return [...lines.slice(0, MAX_PETITION_LINES - 1), excess.join(' ')].join('\n');
}

/** How much of a text a reader can actually see. */
export const visibleLength = (text: string): number => (text.match(/[\p{L}\p{N}\p{P}\p{S}]/gu) ?? []).length;

/**
 * Pure: repository and Jira text as it is given to an agent. A file name can be anything, so what
 * cannot be seen is spelled out instead of passed on: a person reading along sees what the agent sees.
 */
export function spelledOut(text: string, limit = 200): string {
  const spelled = text.replace(UNSEEN, (char) => `\\u{${(char.codePointAt(0) ?? 0).toString(16)}}`).replace(STACKED_MARKS, '$1');
  if (spelled.length <= limit) return spelled;
  // Never half of a character that takes two places.
  return `${spelled.slice(0, limit - 1).replace(/[\ud800-\udbff]$/, '')}…`;
}

const sha256 = (text: string): string => createHash('sha256').update(text, 'utf8').digest('hex');

export const petitionId = (key: AnalysisKey, spaceKey: SpaceKey): string => `pet_${sha256(`${analysisKeyString(key)}:${spaceKey}`).slice(0, 32)}`;

/** Everything the comment shows. All of it is known before anything is written. */
export type PetitionContent = Pick<PetitionRecord, 'id' | 'attempt' | 'key' | 'spaceKey' | 'agent' | 'credential' | 'onBehalfOf' | 'justification' | 'migrationStrategy' | 'evidenceUrl'>;

/** The agent as people see it: a label alone could be another token's, too. */
export const agentName = ({ agent, credential }: Pick<PetitionRecord, 'agent' | 'credential'>): string => `${agent} (${credential})`;

/** Binds the audit entry to the exact words the reviewers were shown. */
export const contentHash = ({ justification, migrationStrategy, evidenceUrl }: Omit<PetitionContent, 'attempt'>): string => sha256(stableJson({ justification, migrationStrategy, evidenceUrl }));

/** The people agents petitioned for on this commit, in whatever pull request and for whatever space. */
export const sponsors = async (store: Pick<BrainStore, 'sponsorsOf'>, key: AnalysisKey): Promise<ReadonlySet<AccountId>> => new Set(await store.sponsorsOf(key));

/**
 * Called last before a person's consent is sent: announces it, then looks again whether an agent
 * petitioned for them. A petition makes them a sponsor and then looks for the announcement, so the
 * two cannot slip past each other. At worst both give way, and the person stays out.
 */
export async function petitionedMeanwhile(deps: BrainDeps, key: AnalysisKey, accountId: AccountId): Promise<boolean> {
  await deps.store.claimOnce(BRAIN_STORAGE.deciding(key, accountId));
  return (await sponsors(deps.store, key)).has(accountId);
}

// --- the comment --------------------------------------------------------------

const BREAK: AdfInline = { type: 'hardBreak' };

/** Jira rejects a document that contains an empty text node, so there never is one. */
const paragraph = (...content: AdfInline[]) => adfParagraph(...content.filter((node) => node.type !== 'text' || node.text !== ''));

const labelled = (label: string, ...content: AdfInline[]) => paragraph(adfText(label, true), BREAK, ...content);

const multiline = (text: string): AdfInline[] => text.split('\n').flatMap((line, index) => (index === 0 ? [adfText(line)] : [BREAK, adfText(line)]));

function mentions(people: readonly RosterMember[]): AdfInline[] {
  const named = people.slice(0, MAX_MENTIONS).flatMap((member, index) => (index === 0 ? [adfMention(member.accountId)] : [adfText(', '), adfMention(member.accountId)]));
  return people.length > MAX_MENTIONS ? [...named, adfText(` and ${people.length - MAX_MENTIONS} more`)] : named;
}

/** The line a comment is known by: of one attempt, so that nobody who ends an old one can take a newer one for it. */
const signature = (petitionId: string, attempt: number): string => `Petition ${petitionId}, attempt ${attempt}`;

/** Pure: the comment on the consent card. Mentions nobody but `reviewers` and the person the agent acts for. */
export function petitionDocument(petition: PetitionContent, reviewers: readonly RosterMember[], pullRequestUrl: string): AdfDocument {
  const request = adfPanel(
    'info',
    adfHeading('AI agent petition: consent requested'),
    paragraph(adfText(agentName(petition), true), adfText(' asks '), adfText(petition.spaceKey), adfText(' to review commit '), adfCode(petition.key.headSha), adfText('. Acting for '), adfMention(petition.onBehalfOf)),
    paragraph(adfText('This is a request from software, not an approval. Only the people below can consent, with Approve & Sign on this card. It is void as soon as a newer commit is pushed.')),
    ...(reviewers.length === 0 ? [] : [paragraph(adfText('Reviewers: '), ...mentions(reviewers))]),
  );
  const claims = adfPanel(
    'note',
    adfHeading('What the agent says (not verified by Ripple)'),
    labelled('Justification', ...multiline(petition.justification)),
    ...(petition.migrationStrategy === null ? [] : [labelled('Migration strategy', ...multiline(petition.migrationStrategy))]),
    // Code, never a link: Ripple does not vouch for where it leads.
    ...(petition.evidenceUrl === null ? [] : [labelled('Test evidence', adfCode(petition.evidenceUrl))]),
    paragraph(adfText(signature(petition.id, petition.attempt)), ...(pullRequestUrl === '' ? [] : [BREAK, adfText(pullRequestUrl)])),
  );
  return adfDocument([request, claims]);
}

const VOID_PANEL: AdfBlock = adfPanel('warning', adfParagraph(adfText('VOID: this petition has ended, because a newer commit replaced this one or because it was made again. Nothing here was approved.')));

export const documentFits = (document: AdfDocument): boolean => JSON.stringify(document).length <= MAX_DOCUMENT_CHARS;

type Structure = { readonly type?: unknown; readonly text?: unknown; readonly attrs?: { readonly panelType?: unknown }; readonly content?: readonly unknown[] };
const structure = (value: unknown): Structure => (typeof value === 'object' && value !== null ? value : {});
const last = (value: unknown): Structure => structure(structure(value).content?.at(-1));

/**
 * Is this the live comment of that attempt? Decided by where the id stands, at the start of the
 * last paragraph: the agent's own words are never there, so they cannot claim to be another petition.
 */
export function namesPetition(body: unknown, petitionId: string, attempt: number): boolean {
  const first = structure(structure(body).content?.[0]);
  if (first.type !== 'panel' || first.attrs?.panelType !== 'info') return false;
  const closing = last(last(body));
  return closing.type === 'paragraph' && structure(closing.content?.[0]).text === signature(petitionId, attempt);
}

// --- the end of a petition ----------------------------------------------------

/** A call that posts ends sooner than this, one way or another: Forge ends every invocation within 55 seconds. */
export const POSTING_STUCK_MS = 2 * 60 * 1000;

/** When this attempt became void; null while it stands. */
export const voidedAt = (store: Pick<BrainStore, 'claimedAt'>, { key, spaceKey, attempt }: PetitionRecord): Promise<IsoTimestamp | null> =>
  store.claimedAt(BRAIN_STORAGE.petitionVoid(key, spaceKey, attempt));

/** Nothing of it was ever put on record or in front of anybody. */
const isUnasked = ({ state }: PetitionRecord): boolean => state === 'OPENED' || state === 'REFUSED';

const isSettled = async (store: Pick<BrainStore, 'claimedAt'>, { key, spaceKey, attempt }: PetitionRecord): Promise<boolean> =>
  (await store.claimedAt(BRAIN_STORAGE.petitionSettled(key, spaceKey, attempt))) !== null;

/**
 * Ends one attempt, on record and on its card. True = nothing is left to do. Anything else is safe to
 * repeat, and is, whenever the card is opened: every step is written once, and touches this attempt alone.
 */
export async function endAttempt(deps: BrainDeps, petition: PetitionRecord): Promise<boolean> {
  if (isUnasked(petition) || (await isSettled(deps.store, petition))) return true;
  // Unpaired, there is no key to seal the entry with, and once it is settled nobody writes it any more.
  if (deps.signingKey === null) return false;
  const { id, key, spaceKey, issueKey, attempt, agent, credential, onBehalfOf } = petition;
  await deps.store.claimOnce(BRAIN_STORAGE.petitionVoid(key, spaceKey, attempt));
  const at = await voidedAt(deps.store, petition);
  if (at === null) return false;
  // Under the time of that marker, so that however many come this far, there is one entry.
  await audit(deps.store, deps.signingKey, 'AGENT_PETITION_VOIDED', { petitionId: id, issueKey, spaceKey, headSha: key.headSha, agent, credential, onBehalfOf, attempt }, new Date(at), `${id}-${attempt}`);
  // One that ended as POSTING or FAILED may have reached Jira nonetheless.
  const comment = petition.commentId === null ? await deps.comments.find(issueKey, id, attempt) : ok(petition.commentId);
  if (!comment.ok) {
    console.error(`petition ${id}: comments of ${issueKey} could not be read: ${comment.error.message}`);
    return false;
  }
  // Jira may still be at it: what it answers with an error can appear seconds later.
  if (comment.value === null && deps.now().getTime() - Date.parse(petition.updatedAt) < POSTING_STUCK_MS) return false;
  const replaced = comment.value === null ? ok(undefined) : await deps.comments.replace(issueKey, comment.value, await voidedDocument(deps, petition));
  if (!replaced.ok && !(replaced.error.kind === 'GONE' && (await isDeleted(deps, petition)))) {
    console.error(`petition ${id}: comment on ${issueKey} could not be marked void: ${replaced.error.message}`);
    return false;
  }
  await deps.store.claimOnce(BRAIN_STORAGE.petitionSettled(key, spaceKey, attempt));
  return true;
}

/**
 * Ends every attempt for this commit that must not stand any more: all but the last, the last if it is
 * void, and any at all once the commit is not the head. It counts for nothing then in any case: it is
 * addressed by that commit. What cannot be finished is left for the next time.
 */
export async function endPetitions(deps: BrainDeps, key: AnalysisKey, spaceKey: SpaceKey): Promise<void> {
  try {
    const attempts = await deps.store.getPetitions(key, spaceKey);
    for (const [index, petition] of attempts.entries()) {
      if (index === attempts.length - 1 && (await voidedAt(deps.store, petition)) === null) {
        // Whoever is at it right now looks at the card and at Gate, and will notice the new head. If it
        // is only away for a moment, theirs is about to stand.
        const atIt = petition.state === 'OPENED' || petition.state === 'POSTING';
        if (atIt && deps.now().getTime() - Date.parse(petition.updatedAt) < POSTING_STUCK_MS) continue;
        // Asked after the petition was read, so it is this one that is known to be about a commit left
        // behind, and not one that somebody made since, after the head came back to it.
        const status = await deps.gate.status({ v: CONTRACT_VERSION, key });
        if (!status.ok || status.value.current) continue;
      }
      await endAttempt(deps, petition);
    }
  } catch (cause) {
    console.error(`petitions for ${spaceKey} on PR ${key.prId} @ ${key.headSha} could not be ended: ${errorMessage(cause)}`);
  }
}

/** Jira answers the same for a comment that was deleted and for a card that the app may not see. Only then is it gone for good. */
async function isDeleted(deps: BrainDeps, { issueKey, id, attempt }: PetitionRecord): Promise<boolean> {
  const found = await deps.comments.find(issueKey, id, attempt);
  return found.ok && found.value === null;
}

/** The comment again, under a warning. Its reviewers are worked out afresh: the list is not stored. */
async function voidedDocument(deps: BrainDeps, petition: PetitionRecord): Promise<AdfDocument> {
  const { key, spaceKey } = petition;
  const target = await subject(deps, key);
  const requirement = target?.verdict.signoffRequirements.find((entry) => entry.spaceKey === spaceKey);
  let reviewers: RosterMember[] = [];
  if (target !== null && requirement !== undefined) {
    const status = await deps.gate.status({ v: CONTRACT_VERSION, key });
    reviewers = eligibleSigners(target, requirement, status.ok ? status.value.signed : [], await sponsors(deps.store, key));
  }
  return adfDocument([VOID_PANEL, ...petitionDocument(petition, reviewers, target?.pullRequest.url ?? '').content]);
}
