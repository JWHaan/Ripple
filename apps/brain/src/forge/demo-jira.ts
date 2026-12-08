/**
 * Jira REST for the Demo Lab, as the viewer (`asUser`): they see only projects they may create
 * issues in, and an issue is created only if Jira lets them. Scopes: read:jira-work, write:jira-work.
 */
import api, { route } from '@forge/api';
import { decodeValue, err, errorMessage, ok, parseJiraIssueKey, type Result } from '@ripple/contracts';
import { z } from 'zod';
import type { DemoJira, NewIssue } from '../demo-lab.ts';
import type { DemoProject } from '../ui-contract.ts';

const projectPage = z.object({ values: z.array(z.object({ key: z.string(), name: z.string() })) });
const issueTypes = z.object({
  issueTypes: z.array(z.object({ id: z.string(), name: z.string(), subtask: z.boolean().optional() })).optional(),
  values: z.array(z.object({ id: z.string(), name: z.string(), subtask: z.boolean().optional() })).optional(),
});
const created = z.object({ key: z.string() });
const serverInfo = z.object({ baseUrl: z.string() });

async function asViewer(path: ReturnType<typeof route>, what: string, body?: object): Promise<Result<unknown, string>> {
  try {
    const response = await api.asUser().requestJira(
      path,
      body === undefined ? undefined : { method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json' }, body: JSON.stringify(body) },
    );
    if (!response.ok) return err(`${what}: HTTP ${response.status}`);
    return ok((await response.json()) as unknown);
  } catch (cause) {
    return err(`${what}: ${errorMessage(cause)}`);
  }
}

/** Bug if the project has it, then Task, then any standard type. */
async function issueTypeId(projectKey: string): Promise<Result<string, string>> {
  const result = await asViewer(route`/rest/api/3/issue/createmeta/${projectKey}/issuetypes?maxResults=50`, 'read issue types');
  if (!result.ok) return result;
  const decoded = decodeValue(issueTypes, result.value);
  if (!decoded.ok) return err('read issue types: unexpected response');
  const types = (decoded.value.issueTypes ?? decoded.value.values ?? []).filter((type) => type.subtask !== true);
  const chosen = types.find((type) => type.name === 'Bug') ?? types.find((type) => type.name === 'Task') ?? types[0];
  return chosen === undefined ? err(`no issue type you can create in ${projectKey}`) : ok(chosen.id);
}

export const demoJira: DemoJira = {
  async projects(): Promise<Result<readonly DemoProject[], string>> {
    const result = await asViewer(route`/rest/api/3/project/search?action=create&orderBy=name&maxResults=50`, 'list projects');
    if (!result.ok) return result;
    const decoded = decodeValue(projectPage, result.value);
    return decoded.ok ? ok(decoded.value.values.map((project) => ({ key: project.key, name: project.name }))) : err('list projects: unexpected response');
  },
  async createIssue(issue: NewIssue) {
    const type = await issueTypeId(issue.projectKey);
    if (!type.ok) return type;
    const result = await asViewer(route`/rest/api/3/issue`, 'create issue', {
      fields: { project: { key: issue.projectKey }, issuetype: { id: type.value }, summary: issue.summary, description: issue.description, labels: issue.labels },
    });
    if (!result.ok) return result;
    const decoded = decodeValue(created, result.value);
    const issueKey = decoded.ok ? parseJiraIssueKey(decoded.value.key) : null;
    if (issueKey === null) return err('create issue: unexpected response');
    const info = await asViewer(route`/rest/api/3/serverInfo`, 'read site url');
    const site = info.ok ? decodeValue(serverInfo, info.value) : null;
    const url = site?.ok === true ? `${site.value.baseUrl.replace(/\/+$/, '')}/browse/${issueKey}` : `/browse/${issueKey}`;
    return ok({ issueKey, url });
  },
};
