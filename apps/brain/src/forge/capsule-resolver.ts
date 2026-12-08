/**
 * `@forge/resolver` adapter for the Reprobase capsule panel on a Jira issue. The issue key and the
 * viewer come only from the Forge invocation context; payloads carry a customer id or a build.
 */
import ResolverExport from '@forge/resolver';
import { decodeValue, errorMessage, parseAccountId, parseJiraIssueKey, type AccountId, type JiraIssueKey } from '@ripple/contracts';
import { z } from 'zod';
import { linkTenant, panelView, rerunCapsule, startReproduce, unlinkTenant } from '../capsules.ts';
import type { CapsulePanelView, CapsuleResolverApi, CapsuleResult } from '../ui-contract.ts';
import { SourceUnavailable } from '../live-source.ts';
import { loadCapsuleDeps } from './capsule-store.ts';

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

const NOT_SIGNED_IN = 'Reprobase could not identify you in this Jira session.';
const unavailable = (message: string): CapsulePanelView => ({ status: 'UNAVAILABLE', message });
const failed = (message: string): CapsuleResult => ({ ok: false, message, view: unavailable(message) });

const tenantPayload = z.object({ tenantId: z.string().min(1).max(120) });
const buildPayload = z.object({ build: z.string().min(1).max(40) });

/** Runs one action for a signed-in viewer; errors are logged by message only, never with state. */
async function act(context: unknown, name: string, run: (viewer: AccountId, issueKey: JiraIssueKey | null) => Promise<CapsuleResult>): Promise<CapsuleResult> {
  const { viewer, issueKey } = viewerAndIssue(context);
  if (viewer === null) return failed(NOT_SIGNED_IN);
  try {
    const result = await run(viewer, issueKey);
    console.log(`capsule ${name} on ${issueKey ?? 'no issue'}: ${result.message}`);
    return result;
  } catch (cause) {
    console.error(`capsule ${name} failed`, errorMessage(cause));
    return failed(cause instanceof SourceUnavailable ? cause.message : 'Reprobase hit an internal error.');
  }
}

const resolver = new Resolver()
  .define<unknown, CapsuleResolverApi['getCapsule']['result']>('getCapsule', async ({ context }) => {
    const { viewer, issueKey } = viewerAndIssue(context);
    if (viewer === null) return unavailable(NOT_SIGNED_IN);
    try {
      return await panelView(await loadCapsuleDeps(), issueKey);
    } catch (cause) {
      console.error('capsule getCapsule failed', errorMessage(cause));
      return unavailable(cause instanceof SourceUnavailable ? cause.message : 'Reprobase hit an internal error loading this issue.');
    }
  })
  .define<unknown, CapsuleResolverApi['linkTenant']['result']>('linkTenant', async ({ context, payload }) =>
    act(context, 'link', async (viewer, issueKey) => {
      const decoded = decodeValue(tenantPayload, payload);
      return decoded.ok ? linkTenant(await loadCapsuleDeps(), issueKey, decoded.value.tenantId, viewer) : failed('That customer is not available.');
    }),
  )
  .define<unknown, CapsuleResolverApi['unlinkTenant']['result']>('unlinkTenant', async ({ context }) =>
    act(context, 'unlink', async (_viewer, issueKey) => unlinkTenant(await loadCapsuleDeps(), issueKey)),
  )
  .define<unknown, CapsuleResolverApi['reproduce']['result']>('reproduce', async ({ context }) =>
    act(context, 'reproduce', async (viewer, issueKey) => startReproduce(await loadCapsuleDeps(), issueKey, viewer)),
  )
  .define<unknown, CapsuleResolverApi['rerun']['result']>('rerun', async ({ context, payload }) =>
    act(context, 'rerun', async (_viewer, issueKey) => {
      const decoded = decodeValue(buildPayload, payload);
      return decoded.ok ? rerunCapsule(await loadCapsuleDeps(), issueKey, decoded.value.build) : failed('Unknown build.');
    }),
  );

export const capsuleResolver = resolver.getDefinitions();
