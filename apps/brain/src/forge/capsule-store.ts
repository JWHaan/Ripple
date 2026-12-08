/**
 * Forge adapters for Reprobase capsules: KVS records, the capsule queue and the site's redaction
 * key. The key is a Forge secret generated once per installation; a second writer loses the
 * FAIL_IF_EXISTS race and reads the winner's key, so every redaction on a site uses the same one.
 */
import { Queue } from '@forge/events';
import { kvs, WhereConditions } from '@forge/kvs';
import type { Capsule } from '@ripple/capsule';
import { err, errorMessage, MIN_SECRET_LENGTH, ok, parseJiraIssueKey, type JiraIssueKey, type Result } from '@ripple/contracts';
import { randomBytes, randomUUID } from 'node:crypto';
import { CAPSULE_QUEUE, CAPSULE_STORAGE, MAX_SCANNED_CAPSULES, redactionKeyFrom, type StoredCapsule, type CapsuleDeps, type CapsuleJob, type CapsuleLink, type CapsuleQueue, type CapsuleStore } from '../capsules.ts';
import { demoLabSource } from '../demo-lab.ts';
import { liveSource, unavailableSource } from '../live-source.ts';
import type { ReprobaseMode } from '../ui-contract.ts';
import { demoLabStore } from './demo-lab-store.ts';
import { liveHttp, reprobaseConfigStore } from './reprobase-store.ts';

export const capsuleStore: CapsuleStore = {
  async getLink(issueKey: JiraIssueKey): Promise<CapsuleLink | null> {
    return (await kvs.get<CapsuleLink>(CAPSULE_STORAGE.link(issueKey))) ?? null;
  },
  async putLink(link: CapsuleLink): Promise<void> {
    await kvs.set(CAPSULE_STORAGE.link(link.issueKey), link);
  },
  async deleteLink(issueKey: JiraIssueKey): Promise<void> {
    await kvs.delete(CAPSULE_STORAGE.link(issueKey));
  },
  async getJob(issueKey: JiraIssueKey): Promise<CapsuleJob | null> {
    return (await kvs.get<CapsuleJob>(CAPSULE_STORAGE.job(issueKey))) ?? null;
  },
  async putJob(job: CapsuleJob): Promise<void> {
    await kvs.set(CAPSULE_STORAGE.job(job.issueKey), job);
  },
  async getCapsule(issueKey: JiraIssueKey): Promise<Capsule | null> {
    return (await kvs.get<Capsule>(CAPSULE_STORAGE.capsule(issueKey))) ?? null;
  },
  async putCapsule(issueKey: JiraIssueKey, capsule: Capsule): Promise<void> {
    await kvs.set(CAPSULE_STORAGE.capsule(issueKey), capsule);
    await kvs.set(CAPSULE_STORAGE.byId(capsule.id), issueKey);
  },
  async findCapsule(capsuleId: string): Promise<Capsule | null> {
    const issueKey = await kvs.get<string>(CAPSULE_STORAGE.byId(capsuleId));
    if (issueKey === undefined) return null;
    const capsule = (await kvs.get<Capsule>(CAPSULE_STORAGE.capsule(issueKey))) ?? null;
    // The issue may hold a newer capsule by now; the id asked for is the one answered, or nothing.
    return capsule?.id === capsuleId ? capsule : null;
  },
  async listCapsules(): Promise<readonly StoredCapsule[]> {
    const ids = await kvs.query().where('key', WhereConditions.beginsWith(CAPSULE_STORAGE.byId(''))).limit(MAX_SCANNED_CAPSULES).getMany<string>();
    const found = await Promise.all(
      ids.results.map(async ({ key, value }): Promise<StoredCapsule | null> => {
        const issueKey = parseJiraIssueKey(value);
        const capsule = issueKey === null ? null : ((await kvs.get<Capsule>(CAPSULE_STORAGE.capsule(issueKey))) ?? null);
        // An id whose issue was reset, or now holds a newer capsule, lists nothing.
        return issueKey !== null && capsule !== null && CAPSULE_STORAGE.byId(capsule.id) === key ? { issueKey, capsule } : null;
      }),
    );
    return found.filter((entry): entry is StoredCapsule => entry !== null);
  },
  async clearRun(issueKey: JiraIssueKey): Promise<void> {
    await kvs.delete(CAPSULE_STORAGE.job(issueKey));
    await kvs.delete(CAPSULE_STORAGE.capsule(issueKey));
  },
};

const capsuleQueue: CapsuleQueue = {
  async enqueue(job): Promise<Result<void, string>> {
    try {
      await new Queue({ key: CAPSULE_QUEUE }).push({ body: { issueKey: job.issueKey, jobId: job.jobId } });
      return ok(undefined);
    } catch (cause) {
      return err(errorMessage(cause));
    }
  },
};

async function redactionKey(): Promise<string> {
  const existing = redactionKeyFrom(await kvs.getSecret<string>(CAPSULE_STORAGE.redactionKey), MIN_SECRET_LENGTH);
  if (existing.ok) return existing.value;
  try {
    await kvs.setSecret(CAPSULE_STORAGE.redactionKey, randomBytes(32).toString('hex'), { keyPolicy: 'FAIL_IF_EXISTS' });
  } catch {
    // Someone else generated it first; theirs is read below.
  }
  const stored = redactionKeyFrom(await kvs.getSecret<string>(CAPSULE_STORAGE.redactionKey), MIN_SECRET_LENGTH);
  if (!stored.ok) throw new Error(stored.error);
  return stored.value;
}

/** Capsule deps for one source. The Demo Lab page always uses Ledgerly, whatever the mode. */
export function capsuleDepsFor(source: CapsuleDeps['source']): CapsuleDeps {
  return { store: capsuleStore, queue: capsuleQueue, source, redactionKey, newId: randomUUID, now: () => new Date() };
}

/** Read on every call: switching modes applies at once. */
export async function currentMode(): Promise<ReprobaseMode> {
  return (await reprobaseConfigStore.getConfig()).mode;
}

/** The capsule panel's and consumer's deps, in the mode the admin chose. */
export async function loadCapsuleDeps(): Promise<CapsuleDeps> {
  const config = await reprobaseConfigStore.getConfig();
  if (config.mode !== 'LIVE') return capsuleDepsFor(demoLabSource(demoLabStore));
  const live = await liveSource(liveHttp(config.exportUrl));
  return capsuleDepsFor(live.ok ? live.value : unavailableSource(`Live mode: Reprobase could not read your state export. ${live.error}`));
}
