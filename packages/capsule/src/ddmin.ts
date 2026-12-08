/**
 * Delta debugging: ddmin (Zeller and Hildebrandt, "Simplifying and Isolating Failure-Inducing
 * Input", IEEE TSE 2002).
 *
 * Given a set of items that makes a test fail, it returns a subset that still fails and is
 * 1-minimal: removing any single item makes the test pass. A predicate that cannot decide (a
 * different failure, an inconsistent combination) answers false, as the paper's "unresolved".
 *
 * Every subset is probed at most once (cached by its canonical form). When the probe budget runs
 * out, the smallest failing subset found so far is returned with `exhausted: true`; it fails, but
 * it is not guaranteed to be 1-minimal.
 */

export interface DdminProbe<T = unknown> {
  /** Probes run so far, this one included; a cache hit does not count. */
  readonly probe: number;
  readonly size: number;
  /** The subset that was tested. */
  readonly subset: readonly T[];
  readonly fails: boolean;
  readonly cached: boolean;
}

export interface DdminOptions<T = unknown> {
  readonly maxProbes?: number;
  readonly onProbe?: (probe: DdminProbe<T>) => void;
}

export interface DdminResult<T> {
  readonly minimal: readonly T[];
  readonly probes: number;
  readonly exhausted: boolean;
}

export const DEFAULT_MAX_PROBES = 500;

/** Splits `items` into `n` contiguous chunks whose sizes differ by at most one. */
function split(items: readonly number[], n: number): number[][] {
  const chunks: number[][] = [];
  let start = 0;
  for (let i = 0; i < n; i++) {
    const end = start + Math.floor((items.length - start) / (n - i));
    chunks.push(items.slice(start, end));
    start = end;
  }
  return chunks.filter((chunk) => chunk.length > 0);
}

/**
 * `items` must make `fails` true; that is the caller's precondition and is not probed again here.
 * `fails` must not depend on the order of the subset it is given (subsets keep the input order).
 */
export async function ddmin<T>(
  items: readonly T[],
  fails: (subset: readonly T[]) => boolean | Promise<boolean>,
  options: DdminOptions<T> = {},
): Promise<DdminResult<T>> {
  const maxProbes = options.maxProbes ?? DEFAULT_MAX_PROBES;
  const cache = new Map<string, boolean>();
  let probes = 0;
  let exhausted = false;

  // Indices are kept in ascending order, so their joined form is the canonical form of a subset.
  const probe = async (subset: readonly number[]): Promise<boolean | null> => {
    const key = subset.join(',');
    const tested = (): T[] => subset.map((index) => items[index] as T);
    const cached = cache.get(key);
    if (cached !== undefined) {
      options.onProbe?.({ probe: probes, size: subset.length, subset: tested(), fails: cached, cached: true });
      return cached;
    }
    if (probes >= maxProbes) {
      exhausted = true;
      return null;
    }
    probes += 1;
    const chosen = tested();
    const result = await fails(chosen);
    cache.set(key, result);
    options.onProbe?.({ probe: probes, size: subset.length, subset: chosen, fails: result, cached: false });
    return result;
  };

  let current = items.map((_, index) => index);
  cache.set(current.join(','), true);
  let n = 2;

  search: while (current.length >= 2) {
    const chunks = split(current, n);

    // Reduce to a subset.
    for (const chunk of chunks) {
      const result = await probe(chunk);
      if (result === null) break search;
      if (result) {
        current = chunk;
        n = 2;
        continue search;
      }
    }

    // Reduce to a complement. With two chunks each complement is the other chunk, already probed.
    if (chunks.length > 2) {
      for (const chunk of chunks) {
        const removed = new Set(chunk);
        const complement = current.filter((index) => !removed.has(index));
        const result = await probe(complement);
        if (result === null) break search;
        if (result) {
          current = complement;
          n = Math.max(n - 1, 2);
          continue search;
        }
      }
    }

    // Increase granularity, or stop: every single item has been removed once and each was needed.
    if (n >= current.length) break;
    n = Math.min(current.length, n * 2);
  }

  return { minimal: current.map((index) => items[index] as T), probes, exhausted };
}
