/** Forge KVS adapter for the Demo Lab: built customers, store escalations, demo issues, per-project seed claims and shipped store fixes. */
import { kvs, WhereConditions } from '@forge/kvs';
import type { AccountId } from '@ripple/contracts';
import { DEMO_LAB_STORAGE, type DemoIssue, type DemoLabStore, type DemoTenant, type ShippedFix } from '../demo-lab.ts';

/** Reads every value under a prefix. Demo Lab holds tens of records, so a few pages at most. */
async function listPrefix<T>(prefix: string): Promise<T[]> {
  const values: T[] = [];
  let cursor: string | undefined;
  for (let page = 0; page < 20; page += 1) {
    let query = kvs.query().where('key', WhereConditions.beginsWith(prefix)).limit(100);
    if (cursor !== undefined) query = query.cursor(cursor);
    const result = await query.getMany<T>();
    values.push(...result.results.map((entry) => entry.value));
    cursor = result.nextCursor;
    if (cursor === undefined) break;
  }
  return values;
}

export const demoLabStore: DemoLabStore = {
  listTenants: () => listPrefix<DemoTenant>(DEMO_LAB_STORAGE.tenantPrefix),
  async getTenant(id: string): Promise<DemoTenant | null> {
    return (await kvs.get<DemoTenant>(DEMO_LAB_STORAGE.tenant(id))) ?? null;
  },
  async putTenant(tenant: DemoTenant): Promise<void> {
    await kvs.set(DEMO_LAB_STORAGE.tenant(tenant.id), tenant);
  },
  listIssues: () => listPrefix<DemoIssue>(DEMO_LAB_STORAGE.issuePrefix),
  async putIssue(issue: DemoIssue): Promise<void> {
    await kvs.set(DEMO_LAB_STORAGE.issue(issue.issueKey), issue);
  },
  async claimSeed(projectKey: string, by: AccountId): Promise<boolean> {
    try {
      await kvs.set(DEMO_LAB_STORAGE.seed(projectKey), { by, at: new Date().toISOString() }, { keyPolicy: 'FAIL_IF_EXISTS' });
      return true;
    } catch (cause) {
      if ((await kvs.get(DEMO_LAB_STORAGE.seed(projectKey))) !== undefined) return false;
      throw cause;
    }
  },
  async releaseSeed(projectKey: string): Promise<void> {
    await kvs.delete(DEMO_LAB_STORAGE.seed(projectKey));
  },
  async getShipped(): Promise<readonly ShippedFix[]> {
    return (await kvs.get<ShippedFix[]>(DEMO_LAB_STORAGE.shipped)) ?? [];
  },
  async putShipped(fixes: readonly ShippedFix[]): Promise<void> {
    await kvs.set(DEMO_LAB_STORAGE.shipped, fixes);
  },
  async getEngineer(): Promise<string | null> {
    return (await kvs.get<string>(DEMO_LAB_STORAGE.engineer)) ?? null;
  },
  async putEngineer(id: string): Promise<void> {
    await kvs.set(DEMO_LAB_STORAGE.engineer, id);
  },
};
