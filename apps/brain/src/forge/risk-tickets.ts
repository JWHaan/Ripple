/**
 * Jira REST adapter for Jira issues Brain opens: risk override requests (project from the admin
 * settings) and consent tasks (project = the downstream space). Scopes: read:jira-work, write:jira-work.
 */
import api, { route } from '@forge/api';
import { decodeValue, err, errorMessage, ok, parseJiraIssueKey, type Result, type RiskTicket } from '@ripple/contracts';
import { z } from 'zod';
import type { BrainStore, IssueTracker, RiskTickets, TicketError } from '../ports.ts';
import type { JiraCreateIssueRequest } from '../types.ts';

const created = z.object({ key: z.string() });
const found = z.object({ issues: z.array(z.object({ key: z.string() })) });
const history = z.object({
  total: z.number(),
  values: z.array(z.object({ author: z.object({ accountId: z.string(), displayName: z.string() }).nullish() })),
});
const HISTORY_PAGE = 100;
const serverInfo = z.object({ baseUrl: z.string() });

/** A Jira REST call as the app: GET without a body, otherwise POST unless `method` says PUT. */
export async function jira(path: ReturnType<typeof route>, what: string, body?: object, method: 'POST' | 'PUT' = 'POST'): Promise<Result<unknown, TicketError>> {
  try {
    const response = await api.asApp().requestJira(
      path,
      body === undefined ? undefined : { method, headers: { 'Content-Type': 'application/json', Accept: 'application/json' }, body: JSON.stringify(body) },
    );
    if (response.status === 401 || response.status === 403) return err({ kind: 'FORBIDDEN', message: `${what}: HTTP ${response.status}` });
    if (response.status === 400) return err({ kind: 'INVALID', message: `${what}: HTTP 400 ${(await response.text()).slice(0, 300)}` });
    if (response.status === 404) return err({ kind: 'GONE', message: `${what}: HTTP 404` });
    if (!response.ok) return err({ kind: 'FAILED', message: `${what}: HTTP ${response.status} ${(await response.text()).slice(0, 300)}` });
    return ok((await response.json()) as unknown);
  } catch (cause) {
    return err({ kind: 'FAILED', message: `${what}: ${errorMessage(cause)}` });
  }
}

async function ticket(key: string): Promise<Result<RiskTicket, TicketError>> {
  const issueKey = parseJiraIssueKey(key);
  if (issueKey === null) return err({ kind: 'FAILED', message: `unexpected issue key ${key}` });
  const info = await jira(route`/rest/api/3/serverInfo`, 'read site url');
  if (!info.ok) return info;
  const decoded = decodeValue(serverInfo, info.value);
  if (!decoded.ok) return err({ kind: 'FAILED', message: 'site url unavailable' });
  return ok({ issueKey, issueUrl: `${decoded.value.baseUrl.replace(/\/+$/, '')}/browse/${issueKey}` });
}

const tracker: IssueTracker = {
  async findByLabel(label: string): Promise<Result<RiskTicket | null, TicketError>> {
    const result = await jira(route`/rest/api/3/search/jql`, 'search issue by label', { jql: `labels = "${label}" AND creator = currentUser()`, maxResults: 1, fields: ['summary'] });
    if (!result.ok) return result;
    const decoded = decodeValue(found, result.value);
    // An answer that cannot be read is not "there is none": a second issue would be created.
    if (!decoded.ok) return err({ kind: 'FAILED', message: `search issue by label: ${decoded.error.message}` });
    const key = decoded.value.issues[0]?.key;
    return key === undefined ? ok(null) : ticket(key);
  },
  async create(issue: JiraCreateIssueRequest): Promise<Result<RiskTicket, TicketError>> {
    const result = await jira(route`/rest/api/3/issue`, 'create issue', issue);
    if (!result.ok) return result;
    const decoded = decodeValue(created, result.value);
    return decoded.ok ? ticket(decoded.value.key) : err({ kind: 'FAILED', message: 'create issue: unexpected response' });
  },
};

/** Consent tasks: the same Jira calls, with each task's project set by the issue itself. */
export const consentTasks: IssueTracker = tracker;

/** Risk requests: the project and type come from the admin settings, read at the time of use. */
export function riskTickets(store: BrainStore): RiskTickets {
  return {
    ...tracker,
    async actorName(issueKey, accountId) {
      // Histories are oldest first; the transition being judged is on the last page.
      const path = (startAt: number) => route`/rest/api/3/issue/${issueKey}/changelog?startAt=${startAt}&maxResults=${HISTORY_PAGE}`;
      for (let startAt = 0; ; startAt += HISTORY_PAGE) {
        const result = await jira(path(startAt), 'read issue history');
        if (!result.ok) return result;
        const decoded = decodeValue(history, result.value);
        if (!decoded.ok) return err({ kind: 'FAILED', message: `issue history: ${decoded.error.message}` });
        const entry = decoded.value.values.find((value) => value.author?.accountId === accountId);
        if (entry?.author) return ok(entry.author.displayName);
        if (decoded.value.values.length === 0 || startAt + HISTORY_PAGE >= decoded.value.total) return ok(null);
      }
    },
    async target() {
      const settings = await store.getSettings();
      if (settings.riskProjectKey === '') return err({ kind: 'NOT_CONFIGURED', message: 'the risk project is not set in the Ripple admin page' });
      return ok({ projectKey: settings.riskProjectKey, issueType: settings.issueType });
    },
  };
}
