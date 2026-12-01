/** Jira REST adapter for comments on consent cards. Scopes: read:jira-work, write:jira-work. */
import { route } from '@forge/api';
import { decodeValue, err, ok } from '@ripple/contracts';
import { z } from 'zod';
import { namesPetition } from '../mcp/petition.ts';
import type { IssueComments } from '../ports.ts';
import { jira } from './risk-tickets.ts';

const id = z.string().regex(/^\d{1,20}$/);
const posted = z.object({ id });
const page = z.object({ comments: z.array(z.object({ id, author: z.object({ accountType: z.string().nullish() }).nullish(), body: z.unknown().optional() })) });

const PAGE = 100;
const MAX_COMMENTS = 1000;

export const issueComments: IssueComments = {
  async post(issueKey, body) {
    const result = await jira(route`/rest/api/3/issue/${issueKey}/comment`, 'post comment', { body });
    if (!result.ok) return result;
    const decoded = decodeValue(posted, result.value);
    return decoded.ok ? ok({ commentId: decoded.value.id }) : err({ kind: 'FAILED', message: 'post comment: unexpected response' });
  },
  async find(issueKey, petitionId, attempt) {
    // Newest first: what is looked for was sent minutes ago, but people may have written a lot since.
    for (let startAt = 0; startAt < MAX_COMMENTS; startAt += PAGE) {
      const result = await jira(route`/rest/api/3/issue/${issueKey}/comment?orderBy=-created&startAt=${startAt}&maxResults=${PAGE}`, 'list comments');
      if (!result.ok) return result;
      const decoded = decodeValue(page, result.value);
      if (!decoded.ok) return err({ kind: 'FAILED', message: 'list comments: unexpected response' });
      const match = decoded.value.comments.find((comment) => comment.author?.accountType === 'app' && namesPetition(comment.body, petitionId, attempt));
      if (match !== undefined) return ok(match.id);
      if (decoded.value.comments.length < PAGE) return ok(null);
    }
    // Not having found it is not the same as it not being there.
    return err({ kind: 'FAILED', message: `list comments: not among the newest ${MAX_COMMENTS}` });
  },
  async replace(issueKey, commentId, body) {
    // Nobody needs to hear that a request was withdrawn; the same people were told of the request.
    const result = await jira(route`/rest/api/3/issue/${issueKey}/comment/${commentId}?notifyUsers=false`, 'replace comment', { body }, 'PUT');
    return result.ok ? ok(undefined) : result;
  },
};
