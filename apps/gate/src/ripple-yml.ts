/**
 * Service declaration: `ripple.yml` at the repository root.
 *
 *   service:
 *     id: auth-service
 *     jiraSpaceKey: PLAT
 *   downstream:
 *     - MPLAT
 *     - { space: MOB, approvals: 2, paths: ['api/**'] }
 *
 * Read from the pull request's DESTINATION branch first, so a pull request cannot shrink
 * its own blast radius by editing the file. The PR head is used only when the destination
 * branch has no declaration yet (the PR that introduces Ripple to a repository).
 *
 * Strict: an unknown key, out-of-range approvals, empty path list or conflicting duplicate
 * makes the whole declaration invalid. A broken declaration blocks; it never degrades.
 */
import {
  MAX_APPROVALS,
  MAX_DOWNSTREAM_SPACES,
  RIPPLE_CONFIG_PATHS,
  err,
  ok,
  parseSpaceKey,
  type Result,
  type SpaceKey,
} from '@ripple/contracts';
import { parse } from 'yaml';
import { z } from 'zod';
import { compileGlob, MAX_GLOB_CHARS, MAX_GLOBS_PER_SPACE, type CompiledGlob } from './glob.ts';
import type { BitbucketError, BitbucketPort, RepoRef } from './ports.ts';
import type { PullRequestSnapshot } from './types.ts';

const MAX_CONFIG_CHARS = 20_000;

/** One downstream space and the rule that decides when it is affected. */
export interface DownstreamRule {
  readonly spaceKey: SpaceKey;
  /** How many different people must sign. 1 unless declared. */
  readonly approvals: number;
  /** null = affected by any finding. Otherwise affected when a touched path matches one of these. */
  readonly paths: readonly CompiledGlob[] | null;
  /** The glob sources as written, for the audit trail and error messages. */
  readonly pathSources: readonly string[] | null;
}

export interface ParsedDeclaration {
  readonly id: string;
  readonly spaceKey: SpaceKey;
  readonly rules: readonly DownstreamRule[];
}

const approvalsSchema = z.number().int().min(1).max(MAX_APPROVALS);
const globSchema = z.string().min(1).max(MAX_GLOB_CHARS);

const entrySchema = z.union([
  z.string(),
  z.strictObject({
    space: z.string(),
    approvals: approvalsSchema.optional(),
    paths: z.array(globSchema).min(1).max(MAX_GLOBS_PER_SPACE).optional(),
  }),
]);

const fileSchema = z.strictObject({
  service: z.strictObject({ id: z.string().min(1).max(100), jiraSpaceKey: z.string() }),
  downstream: z.array(entrySchema).max(MAX_DOWNSTREAM_SPACES).default([]),
});

interface Settings {
  readonly approvals: number;
  readonly pathSources: readonly string[] | null;
}

function settingsOf(entry: z.infer<typeof entrySchema>): Settings {
  if (typeof entry === 'string') return { approvals: 1, pathSources: null };
  return { approvals: entry.approvals ?? 1, pathSources: entry.paths ?? null };
}

export function parseRippleYml(content: string): Result<ParsedDeclaration, string> {
  if (content.length > MAX_CONFIG_CHARS) return err('ripple.yml is too large');
  let raw: unknown;
  try {
    raw = parse(content);
  } catch {
    return err('ripple.yml is not valid YAML');
  }
  const parsed = fileSchema.safeParse(raw);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    return err(`ripple.yml: ${issue?.path.join('.') ?? ''} ${issue?.message ?? 'invalid'}`.trim());
  }
  const spaceKey = parseSpaceKey(parsed.data.service.jiraSpaceKey);
  if (spaceKey === null) return err(`ripple.yml: service.jiraSpaceKey "${parsed.data.service.jiraSpaceKey}" is not a Jira space key`);

  const rules: DownstreamRule[] = [];
  const seen = new Map<string, Settings>();
  for (const entry of parsed.data.downstream) {
    const name = typeof entry === 'string' ? entry : entry.space;
    const key = parseSpaceKey(name);
    if (key === null) return err(`ripple.yml: downstream entry "${name}" is not a Jira space key`);
    const settings = settingsOf(entry);

    // A service is not downstream of itself.
    if (key === spaceKey) continue;

    const previous = seen.get(key);
    if (previous !== undefined) {
      // The same space twice is fine when both say the same thing; differing settings are ambiguous.
      if (JSON.stringify(previous) !== JSON.stringify(settings)) {
        return err(`ripple.yml: downstream ${key} is declared more than once with different settings`);
      }
      continue;
    }
    seen.set(key, settings);

    const globs: CompiledGlob[] | null = settings.pathSources === null ? null : [];
    for (const source of settings.pathSources ?? []) {
      const compiled = compileGlob(source);
      if (compiled === null) return err(`ripple.yml: path "${source}" is not a usable glob`);
      globs?.push(compiled);
    }
    rules.push({ spaceKey: key, approvals: settings.approvals, paths: globs, pathSources: settings.pathSources });
  }
  if (rules.length > MAX_DOWNSTREAM_SPACES) return err(`ripple.yml: more than ${MAX_DOWNSTREAM_SPACES} downstream spaces`);
  return ok({ id: parsed.data.service.id, spaceKey, rules });
}

export type DeclarationError =
  | { readonly kind: 'BITBUCKET'; readonly error: BitbucketError }
  /** A declaration exists but is unusable. Fails closed: never treated as "no declaration". */
  | { readonly kind: 'INVALID'; readonly message: string };

export interface FiledDeclaration extends ParsedDeclaration {
  readonly configPath: string;
}

export interface DeclaredService extends FiledDeclaration {
  readonly configSource: 'DESTINATION_BRANCH' | 'PR_HEAD';
}

/** The declaration at exactly one commit; `null` = there is none. */
export async function readDeclaration(
  bitbucket: BitbucketPort,
  repo: RepoRef,
  commit: string,
): Promise<Result<FiledDeclaration | null, DeclarationError>> {
  for (const configPath of RIPPLE_CONFIG_PATHS) {
    const file = await bitbucket.getFile(repo, commit, configPath);
    if (!file.ok) return err({ kind: 'BITBUCKET', error: file.error });
    if (file.value === null) continue;
    const parsed = parseRippleYml(file.value);
    return parsed.ok ? ok({ ...parsed.value, configPath }) : err({ kind: 'INVALID', message: parsed.error });
  }
  return ok(null);
}

/** `null` = the repository declares no service at either commit. */
export async function resolveServiceDeclaration(
  bitbucket: BitbucketPort,
  snapshot: PullRequestSnapshot,
  /** True lets a valid file at the PR head stand in for a broken one on the destination branch. */
  allowRepair = false,
): Promise<Result<DeclaredService | null, DeclarationError>> {
  const commits = [
    { commit: snapshot.destinationCommit, configSource: 'DESTINATION_BRANCH' as const },
    { commit: snapshot.headSha, configSource: 'PR_HEAD' as const },
  ];
  for (const { commit, configSource } of commits) {
    const declared = await readDeclaration(bitbucket, snapshot.ref, commit);
    if (declared.ok) {
      if (declared.value !== null) return ok({ ...declared.value, configSource });
      continue;
    }
    if (declared.error.kind === 'BITBUCKET') return declared;
    if (allowRepair && configSource === 'DESTINATION_BRANCH') continue;
    return err({ kind: 'INVALID', message: `${declared.error.message} (${configSource.toLowerCase()})` });
  }
  return ok(null);
}
