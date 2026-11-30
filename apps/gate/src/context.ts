/**
 * What Forge tells us about the invocation. The workspace is the only thing that binds a request to a
 * paired installation, so it is taken from the context Forge attaches server-side and nowhere else.
 */
import { parseWorkspaceUuid, type WorkspaceUuid } from '@ripple/contracts';
import { z } from 'zod';

export interface InvocationWorkspace {
  readonly workspaceId?: string | undefined;
  readonly installContext?: string | undefined;
  readonly extension?: { readonly workspace?: { readonly uuid?: string | undefined } | undefined } | undefined;
}

/** `ari:cloud:bitbucket::workspace/<uuid>` -> `<uuid>`; anything else is not a workspace. */
function workspaceFromInstallContext(installContext: string): string | null {
  return installContext.match(/workspace\/(\{?[0-9a-f-]{36}\}?)$/i)?.[1] ?? null;
}

/**
 * Every workspace the context names by UUID must agree. A context that names
 * nothing, or names two different workspaces, establishes no workspace at all.
 */
export function workspaceFromContext(context: InvocationWorkspace): WorkspaceUuid | null {
  const named: (string | null)[] = [];
  if (context.extension?.workspace?.uuid !== undefined) named.push(context.extension.workspace.uuid);
  if (context.workspaceId !== undefined) named.push(context.workspaceId);
  if (context.installContext !== undefined) named.push(workspaceFromInstallContext(context.installContext));
  // Fields come in more than one form; one that is not a UUID names nothing, but those that are must agree.
  const parsed = named.map((candidate) => parseWorkspaceUuid(candidate ?? '')).filter((candidate) => candidate !== null);
  const [first] = parsed;
  return first !== undefined && parsed.every((candidate) => candidate === first) ? first : null;
}

const invocationSchema = z.object({
  workspaceId: z.string().optional(),
  installContext: z.string().optional(),
  extension: z.object({ workspace: z.object({ uuid: z.string().optional() }).optional() }).optional(),
});

/** The workspace named by a raw Forge invocation context, or null when it cannot be established. */
export function workspaceOfInvocation(raw: unknown): WorkspaceUuid | null {
  const parsed = invocationSchema.safeParse(raw);
  if (!parsed.success) return null;
  return workspaceFromContext({
    workspaceId: parsed.data.workspaceId,
    installContext: parsed.data.installContext,
    extension: { workspace: { uuid: parsed.data.extension?.workspace?.uuid } },
  });
}
