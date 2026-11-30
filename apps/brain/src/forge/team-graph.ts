/**
 * Teamwork Graph adapter (curated queries only).
 *
 * Teamwork Graph has no app-level access: every call impersonates `actAs`, the pull
 * request author, from the queue consumer. Operation names must look like `company_operation`.
 */
import api from '@forge/api';
import {
  decodeValue,
  err,
  ok,
  parseAccountId,
  parseTeamAri,
  type AccountId,
  type Result,
  type RosterMember,
  type TeamAri,
  type TeamRef,
} from '@ripple/contracts';
import { z } from 'zod';
import type { GraphError, JiraSpace, TeamGraph } from '../ports.ts';
import { collectPages, type Page } from '../paging.ts';
import { MAX_ROSTER_MEMBERS, MAX_SPACE_TEAMS } from '../types.ts';
import { graphRequest } from './graphql.ts';

const PAGE_SIZE = 25; // curated queries reject anything larger

const TEAM_NODE = 'edges { node { __typename ... on AtlassianTeam { id displayName } } }';
const PAGE_INFO = 'pageInfo { hasNextPage endCursor }';
const QUERIES = {
  teamsForSpace: `query ripple_teamsBySpace($id: ID!, $first: Int!, $after: String) { result: atlassianTeamsBySpace(spaceAri: $id, first: $first, after: $after) { ${TEAM_NODE} ${PAGE_INFO} } }`,
  teamsForUser: `query ripple_userInTeams($id: ID!, $first: Int!, $after: String) { result: atlassianUserInTeams(userId: $id, first: $first, after: $after) { ${TEAM_NODE} ${PAGE_INFO} } }`,
  membersOf: `query ripple_teamMembers($id: ID!, $first: Int!, $after: String) { result: atlassianTeamMembers(teamAri: $id, first: $first, after: $after) { ${PAGE_INFO} edges { node { __typename ... on AtlassianUser { accountId name } } } } }`,
} as const;

const connection = z.object({
  result: z
    .object({
      edges: z.array(
        z.object({
          node: z
            .object({
              id: z.string().nullish(),
              displayName: z.string().nullish(),
              accountId: z.string().nullish(),
              name: z.string().nullish(),
            })
            .nullish(),
        }),
      ),
      pageInfo: z.object({ hasNextPage: z.boolean(), endCursor: z.string().nullish() }),
    })
    .nullable(),
});

type Node = NonNullable<z.infer<typeof connection>['result']>['edges'][number]['node'];

export function teamGraph(actAs: AccountId | null, cloudId: string | null): TeamGraph {
  async function page(query: string, id: string, what: string, after: string | null): Promise<Result<Page<Node>, GraphError>> {
    if (actAs === null) return err({ kind: 'NO_ACTOR', message: 'no pull request author to act as' });
    const payload = await graphRequest(() => api.asUser(actAs).requestTeamworkGraph(query, { id, first: PAGE_SIZE, ...(after === null ? {} : { after }) }), what);
    if (!payload.ok) return err({ kind: 'FAILED', message: payload.error.message });
    // Partial data may be missing owners or signers, so it must not pass for a complete answer.
    if (payload.value.errors.length > 0) return err({ kind: 'FAILED', message: `${what}: ${payload.value.errors.join('; ')}` });
    const decoded = decodeValue(connection, payload.value.data);
    if (!decoded.ok) return err({ kind: 'FAILED', message: `${what}: ${decoded.error.message}` });
    if (decoded.value.result === null) return err({ kind: 'FAILED', message: `${what}: null result` });
    const { edges, pageInfo } = decoded.value.result;
    return ok({ items: edges.map((edge) => edge.node), hasNextPage: pageInfo.hasNextPage, endCursor: pageInfo.endCursor ?? null });
  }

  const nodes = (query: string, id: string, what: string, maxItems: number) =>
    collectPages((after) => page(query, id, what, after), maxItems);

  const teams = (found: Node[]): TeamRef[] =>
    found.flatMap((node) => {
      const teamAri = node?.id ? parseTeamAri(node.id) : null;
      return teamAri === null ? [] : [{ teamAri, displayName: node?.displayName ?? 'Unnamed team' }];
    });

  return {
    async teamsForSpace(space: JiraSpace): Promise<Result<readonly TeamRef[], GraphError>> {
      if (cloudId === null) return err({ kind: 'NO_CLOUD_ID', message: 'site cloud id is unknown' });
      const found = await nodes(QUERIES.teamsForSpace, `ari:cloud:jira:${cloudId}:project/${space.id}`, 'teams for space', MAX_SPACE_TEAMS);
      return found.ok ? ok(teams(found.value)) : found;
    },
    async teamsForUser(accountId: AccountId): Promise<Result<readonly TeamRef[], GraphError>> {
      const found = await nodes(QUERIES.teamsForUser, `ari:cloud:identity::user/${accountId}`, 'teams for user', PAGE_SIZE);
      return found.ok ? ok(teams(found.value)) : found;
    },
    async membersOf(teamAri: TeamAri): Promise<Result<readonly RosterMember[], GraphError>> {
      const found = await nodes(QUERIES.membersOf, teamAri, 'team members', MAX_ROSTER_MEMBERS);
      if (!found.ok) return found;
      return ok(
        found.value.flatMap((node) => {
          const accountId = node?.accountId ? parseAccountId(node.accountId) : null;
          return accountId === null ? [] : [{ accountId, displayName: node?.name ?? 'Unknown user' }];
        }),
      );
    },
  };
}
