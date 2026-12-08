/** Test helpers shared by this package's tests. Never imported by production code. */
import { parseConditionId, type Condition, type ConditionId, type JsonValue } from './state.ts';

/** mulberry32: small, fast, seedable. Good enough to generate test cases, not for anything secret. */
export function seededRandom(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function randomInt(random: () => number, min: number, max: number): number {
  return min + Math.floor(random() * (max - min + 1));
}

export function sample<T>(random: () => number, items: readonly T[], count: number): T[] {
  const pool = [...items];
  for (let i = pool.length - 1; i > 0; i--) {
    const j = Math.floor(random() * (i + 1));
    [pool[i], pool[j]] = [pool[j] as T, pool[i] as T];
  }
  return pool.slice(0, count);
}

export function cid(raw: string): ConditionId {
  const id = parseConditionId(raw);
  if (id === null) throw new Error(`bad condition id in test: ${raw}`);
  return id;
}

export function flag(name: string, value: JsonValue, requires?: readonly string[]): Condition {
  const base = { id: cid(`flag:${name}`), kind: 'flag' as const, value, label: `${name} ${String(value)}`, sensitivity: 'internal' as const };
  return requires === undefined ? base : { ...base, requires: requires.map(cid) };
}
