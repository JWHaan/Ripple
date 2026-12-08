/**
 * Forge adapters for Reprobase capsules: KVS records, the capsule queue and the site's redaction
 * key. The key is a Forge secret generated once per installation; a second writer loses the
 * FAIL_IF_EXISTS race and reads the winner's key, so every redaction on a site uses the same one.
 */
import { Queue } from '@forge/events';
import { kvs } from '@forge/kvs';
import type { Capsule } from '@ripple/capsule';
import { err, errorMessage, MIN_SECRET_LENGTH, ok, type JiraIssueKey, type Result } from '@ripple/contracts';
import { randomBytes, randomUUID } from 'node:crypto';
import { CAPSULE_QUEUE, CAPSULE_STORAGE, redactionKeyFrom, type CapsuleDeps, type CapsuleJob, type CapsuleLink, type CapsuleQueue, type CapsuleStore } from '../capsules.ts';
import { demoLabSource } from '../demo-lab.ts';
import { demoLabStore } from './demo-lab-store.ts';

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

/** Demo Lab mode is the only source until live mode lands. */
export function loadCapsuleDeps(): CapsuleDeps {
  return { store: capsuleStore, queue: capsuleQueue, source: demoLabSource(demoLabStore), redactionKey, newId: randomUUID, now: () => new Date() };
}
