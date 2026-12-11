/** In-memory fakes for the capsule service and the Demo Lab. Values go through JSON, as in Forge KVS. */
import type { Capsule } from '@ripple/capsule';
import { err, ok, parseJiraIssueKey, type AccountId, type JiraIssueKey, type Result } from '@ripple/contracts';
import { MAX_SCANNED_CAPSULES, type CapsuleDeps, type CapsuleJob, type CapsuleLink, type CapsuleStore } from '../capsules.ts';
import { demoLabSource, type ShippedFix, type DemoIssue, type DemoJira, type DemoLabStore, type DemoTenant, type NewIssue } from '../demo-lab.ts';
import type { DemoProject } from '../ui-contract.ts';

function jsonMap(writes: string[]) {
  const data = new Map<string, string>();
  return {
    data,
    put(key: string, value: unknown): void {
      const json = JSON.stringify(value);
      writes.push(json);
      data.set(key, json);
    },
    get<T>(key: string): T | null {
      const json = data.get(key);
      return json === undefined ? null : (JSON.parse(json) as T);
    },
    list<T>(prefix: string): T[] {
      return [...data].filter(([key]) => key.startsWith(prefix)).map(([, json]) => JSON.parse(json) as T);
    },
  };
}

/** Every write is kept, for the leak tests. */
export function memoryStore(): CapsuleStore & { readonly writes: string[] } {
  const writes: string[] = [];
  const map = jsonMap(writes);
  return {
    writes,
    getLink: async (issueKey) => map.get<CapsuleLink>(`link:${issueKey}`),
    putLink: async (link) => map.put(`link:${link.issueKey}`, link),
    deleteLink: async (issueKey) => void map.data.delete(`link:${issueKey}`),
    getJob: async (issueKey) => map.get<CapsuleJob>(`job:${issueKey}`),
    putJob: async (job) => map.put(`job:${job.issueKey}`, job),
    getCapsule: async (issueKey) => map.get<Capsule>(`capsule:${issueKey}`),
    putCapsule: async (issueKey, capsule) => {
      map.put(`capsule:${issueKey}`, capsule);
      map.put(`capsule-id:${capsule.id}`, issueKey);
    },
    findCapsule: async (capsuleId) => {
      const issueKey = map.get<string>(`capsule-id:${capsuleId}`);
      const capsule = issueKey === null ? null : map.get<Capsule>(`capsule:${issueKey}`);
      return capsule?.id === capsuleId ? capsule : null;
    },
    listCapsules: async () => {
      const held = [...map.data.keys()].filter((key) => key.startsWith('capsule-id:')).slice(0, MAX_SCANNED_CAPSULES);
      return held.flatMap((key) => {
        const issueKey = parseJiraIssueKey(map.get<string>(key) ?? '');
        const capsule = issueKey === null ? null : map.get<Capsule>(`capsule:${issueKey}`);
        return issueKey !== null && capsule !== null && `capsule-id:${capsule.id}` === key ? [{ issueKey, capsule }] : [];
      });
    },
    clearRun: async (issueKey) => {
      map.data.delete(`job:${issueKey}`);
      map.data.delete(`capsule:${issueKey}`);
    },
  };
}

/** A capsule service on Demo Lab with in-memory storage. Jobs are queued in `queued`, not run. */
export function memoryCapsules(now: () => Date = () => new Date('2026-12-08T09:00:00Z')): CapsuleDeps & { readonly queued: { readonly issueKey: JiraIssueKey; readonly jobId: string }[] } {
  const queued: { readonly issueKey: JiraIssueKey; readonly jobId: string }[] = [];
  let ids = 0;
  return {
    queued,
    store: memoryStore(),
    queue: { enqueue: async (job) => (queued.push(job), ok(undefined)) },
    source: demoLabSource(memoryLab()),
    redactionKey: async () => 'k'.repeat(64),
    newId: () => `job-${(ids += 1)}`,
    now,
  };
}

export function memoryLab(): DemoLabStore & { readonly writes: string[] } {
  const writes: string[] = [];
  const map = jsonMap(writes);
  return {
    writes,
    listTenants: async () => map.list<DemoTenant>('tenant:'),
    getTenant: async (id) => map.get<DemoTenant>(`tenant:${id}`),
    putTenant: async (tenant) => map.put(`tenant:${tenant.id}`, tenant),
    listIssues: async () => map.list<DemoIssue>('issue:'),
    putIssue: async (issue) => map.put(`issue:${issue.issueKey}`, issue),
    claimSeed: async (projectKey: string, by: AccountId) => {
      if (map.data.has(`seed:${projectKey}`)) return false;
      map.put(`seed:${projectKey}`, { by });
      return true;
    },
    releaseSeed: async (projectKey) => void map.data.delete(`seed:${projectKey}`),
    getShipped: async () => map.get<ShippedFix[]>('shipped') ?? [],
    putShipped: async (fixes) => map.put('shipped', fixes),
    getEngineer: async () => map.get<string>('engineer'),
    putEngineer: async (id) => map.put('engineer', id),
  };
}

export interface FakeJira extends DemoJira {
  readonly created: NewIssue[];
  /** Issues Jira refuses from now on, counting down; 0 = accept all. */
  refuseAfter: number | null;
  projectsDown: boolean;
}

export function fakeJira(projects: readonly DemoProject[] = [{ key: 'SUP', name: 'Support' }]): FakeJira {
  const jira: FakeJira = {
    created: [],
    refuseAfter: null,
    projectsDown: false,
    async projects(): Promise<Result<readonly DemoProject[], string>> {
      return jira.projectsDown ? err('list projects: HTTP 503') : ok(projects);
    },
    async createIssue(issue: NewIssue): Promise<Result<{ readonly issueKey: JiraIssueKey; readonly url: string }, string>> {
      if (jira.refuseAfter !== null) {
        if (jira.refuseAfter <= 0) return err('create issue: HTTP 403');
        jira.refuseAfter -= 1;
      }
      jira.created.push(issue);
      const issueKey = parseJiraIssueKey(`${issue.projectKey}-${jira.created.length}`);
      if (issueKey === null) return err('bad key');
      return ok({ issueKey, url: `https://example.atlassian.net/browse/${issueKey}` });
    },
  };
  return jira;
}
