/**
 * `@forge/resolver` adapter for the consent panel on a Jira issue. The issue key and the viewer
 * come only from the Forge invocation context; the payload carries just the commit being approved.
 */
import ResolverExport from '@forge/resolver';
import { decodeValue, errorMessage, parseAccountId, parseJiraIssueKey, type AccountId, type JiraIssueKey } from '@ripple/contracts';
import { z } from 'zod';
import { approveConsent, consentView } from '../consent.ts';
import type { ConsentResolverApi, ConsentView } from '../ui-contract.ts';
import { loadBrainDeps } from './deps.ts';

type ResolverClass = typeof ResolverExport;
/** See admin-resolver.ts: `@forge/resolver` is CommonJS and needs the `.default` unwrap under ESM. */
const Resolver: ResolverClass = (ResolverExport as unknown as { readonly default?: ResolverClass }).default ?? ResolverExport;

const invocation = z.object({
  accountId: z.string(),
  extension: z.object({ issue: z.object({ key: z.string() }) }).optional(),
});

function viewerAndIssue(context: unknown): { readonly viewer: AccountId | null; readonly issueKey: JiraIssueKey | null } {
  const decoded = decodeValue(invocation, context);
  if (!decoded.ok) return { viewer: null, issueKey: null };
  return {
    viewer: parseAccountId(decoded.value.accountId),
    issueKey: decoded.value.extension?.issue.key === undefined ? null : parseJiraIssueKey(decoded.value.extension.issue.key),
  };
}

const unavailable = (message: string): ConsentView => ({ status: 'UNAVAILABLE', message });

const resolver = new Resolver()
  .define<unknown, ConsentResolverApi['getConsent']['result']>('getConsent', async ({ context }) => {
    const { viewer, issueKey } = viewerAndIssue(context);
    if (viewer === null) return unavailable('Ripple could not identify you in this Jira session.');
    const deps = await loadBrainDeps(context, viewer);
    if (!deps.ok) return unavailable('Ripple could not read its configuration.');
    try {
      return await consentView(deps.value, issueKey, viewer);
    } catch (cause) {
      console.error('consent getConsent failed', errorMessage(cause));
      return unavailable('Ripple hit an internal error loading this task.');
    }
  })
  .define<ConsentResolverApi['approve']['payload'], ConsentResolverApi['approve']['result']>('approve', async ({ context, payload }) => {
    const { viewer, issueKey } = viewerAndIssue(context);
    const failed = (message: string) => ({ ok: false, message, view: unavailable(message) });
    if (viewer === null) return failed('Ripple could not identify you in this Jira session.');
    const deps = await loadBrainDeps(context, viewer);
    if (!deps.ok) return failed('Ripple could not read its configuration.');
    try {
      const result = await approveConsent(deps.value, issueKey, viewer, payload.headSha);
      console.log(`consent approve by ${viewer} on ${issueKey ?? 'no issue'}: ${result.ok ? 'approved' : result.message}`);
      return result;
    } catch (cause) {
      console.error('consent approve failed', errorMessage(cause));
      return failed('Ripple hit an internal error recording the approval.');
    }
  });

export const consentResolver = resolver.getDefinitions();
