/**
 * Folds a pull request's commits into the people Brain must exclude from signing: commit authors,
 * matched by account where Bitbucket knows the account, otherwise by the name on the commit, and
 * every name in a Co-authored-by trailer. Anything that cannot be attributed is an error, so an
 * incomplete list never silently lets someone sign for their own change.
 */
import { err, ok, parseAccountId, type AccountId, type Result } from '@ripple/contracts';

export interface RawCommit {
  readonly message: string;
  readonly author?: {
    readonly raw?: string | undefined;
    readonly user?: { readonly account_id?: string | undefined; readonly display_name?: string | undefined } | undefined;
  } | null | undefined;
}

export interface FoldedContributors {
  readonly accountIds: readonly AccountId[];
  readonly names: readonly string[];
}

const TRAILER = /^[ \t]*co-authored-by:\s*(.+)$/gim;

/** `Name <email>` -> `Name`. */
const nameOf = (raw: string): string => raw.replace(/<[^>]*>/g, '').trim();

export function contributorsOf(commits: readonly RawCommit[]): Result<FoldedContributors, string> {
  const accountIds = new Set<AccountId>();
  const names = new Set<string>();
  for (const commit of commits) {
    const author = commit.author;
    const id = parseAccountId(author?.user?.account_id ?? '');
    if (id !== null) {
      accountIds.add(id);
    } else {
      // Bots and deleted users have a Bitbucket user but no Atlassian account: exclude by name.
      const name = author?.user?.display_name?.trim() || nameOf(author?.raw ?? '');
      if (name === '') return err('a commit has no attributable author');
      names.add(name);
    }
    for (const match of commit.message.matchAll(TRAILER)) {
      // An email-only trailer still names someone: keep it as written rather than dropping it.
      const raw = (match[1] ?? '').trim();
      const name = nameOf(raw) || raw;
      if (name !== '') names.add(name);
    }
  }
  return ok({ accountIds: [...accountIds], names: [...names] });
}
