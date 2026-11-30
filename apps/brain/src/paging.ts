/** Relay-style cursor paging over curated queries, kept free of `@forge/*` so it can be tested. */
import { err, ok, type Result } from '@ripple/contracts';
import type { GraphError } from './ports.ts';

export interface Page<T> {
  readonly items: readonly T[];
  readonly hasNextPage: boolean;
  readonly endCursor: string | null;
}

/**
 * Reads pages until the connection ends or `maxItems` is reached. Any failed page fails the
 * whole read: a list that silently lost its tail must not look complete.
 */
export async function collectPages<T>(
  fetchPage: (after: string | null) => Promise<Result<Page<T>, GraphError>>,
  maxItems: number,
): Promise<Result<T[], GraphError>> {
  const items: T[] = [];
  const seen = new Set<string>();
  let after: string | null = null;
  for (;;) {
    const page: Result<Page<T>, GraphError> = await fetchPage(after);
    if (!page.ok) return page;
    items.push(...page.value.items);
    if (!page.value.hasNextPage || items.length >= maxItems) return ok(items.slice(0, maxItems));
    after = page.value.endCursor;
    if (after === null || seen.has(after)) return err({ kind: 'FAILED', message: 'paging did not advance' });
    seen.add(after);
  }
}
