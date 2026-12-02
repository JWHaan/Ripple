/**
 * Path globs for ripple.yml `paths:`. Deliberately small: `*` (not across `/`), `?` (one
 * character, not `/`), `**` (anything, including `/`), a double star then a slash (zero or more directories) and
 * literal everything else. A pattern ending in a slash and a double star also matches the directory itself.
 *
 * Matching simulates the pattern as a set of positions (an NFA) instead of a regular
 * expression, so the cost is O(path length x pattern length) for every input. No pattern
 * can backtrack catastrophically, which matters because the globs come from the repository.
 */

export const MAX_GLOB_CHARS = 200;
export const MAX_GLOBS_PER_SPACE = 50;

type Token =
  | { readonly kind: 'LIT'; readonly char: string }
  | { readonly kind: 'ONE' }
  | { readonly kind: 'STAR' }
  | { readonly kind: 'ANY' }
  | { readonly kind: 'DIRS' };

export interface CompiledGlob {
  readonly source: string;
  readonly tokens: readonly Token[];
}

/** Returns null for a glob that cannot be used (empty, too long, or with control characters). */
export function compileGlob(source: string): CompiledGlob | null {
  if (source.length === 0 || source.length > MAX_GLOB_CHARS) return null;
  if (/[\u0000-\u001f\u007f]/.test(source)) return null;
  // Forms other tools accept but that would never match here: refused, or the space would go ungated.
  if (/^!|[{}\\]/.test(source) || source !== source.trim()) return null;
  if (source.split('/').some((segment) => segment === '' || segment === '.' || segment === '..')) return null;
  // By character, as paths are walked: some take two UTF-16 units.
  const chars = [...source];
  const tokens: Token[] = [];
  let i = 0;
  while (i < chars.length) {
    if (chars[i] === '*' && chars[i + 1] === '*' && chars[i + 2] === '/') {
      tokens.push({ kind: 'DIRS' });
      i += 3;
    } else if (chars[i] === '*' && chars[i + 1] === '*') {
      tokens.push({ kind: 'ANY' });
      i += 2;
    } else if (chars[i] === '*') {
      tokens.push({ kind: 'STAR' });
      i += 1;
    } else if (chars[i] === '?') {
      tokens.push({ kind: 'ONE' });
      i += 1;
    } else {
      tokens.push({ kind: 'LIT', char: chars[i] ?? '' });
      i += 1;
    }
  }
  return { source, tokens };
}

/**
 * Set of pattern positions reachable after a token that can match nothing is skipped.
 * Position `tokens.length` is the accepting state.
 */
function closure(tokens: readonly Token[], states: Set<number>): Set<number> {
  const out = new Set<number>(states);
  const pending = [...states];
  while (pending.length > 0) {
    const state = pending.pop() ?? 0;
    const token = tokens[state];
    // A star, a double star and a double-star-slash may each match nothing, so a run of them can all be skipped.
    if (token !== undefined && token.kind !== 'LIT' && token.kind !== 'ONE' && !out.has(state + 1)) {
      out.add(state + 1);
      pending.push(state + 1);
    }
  }
  return out;
}

function step(tokens: readonly Token[], states: ReadonlySet<number>, char: string): Set<number> {
  const next = new Set<number>();
  for (const state of states) {
    const token = tokens[state];
    if (token === undefined) continue;
    switch (token.kind) {
      case 'LIT':
        if (token.char === char) next.add(state + 1);
        break;
      case 'ONE':
        if (char !== '/') next.add(state + 1);
        break;
      case 'STAR':
        if (char !== '/') next.add(state);
        break;
      case 'ANY':
        next.add(state);
        break;
      case 'DIRS':
        // Consumes any run of characters that ends in `/`; the `/` may close the directory part.
        next.add(state);
        if (char === '/') next.add(state + 1);
        break;
    }
  }
  return next;
}

/**
 * Where a pattern that ends in a slash and a double star also accepts: just before that slash. The
 * directory itself is then in scope too, which is how git records a submodule (a gitlink, mode 160000)
 * and how a file that replaces the directory appears. Null for any other pattern.
 */
function directoryEnd(tokens: readonly Token[]): number | null {
  const slash = tokens.at(-2);
  return tokens.length >= 3 && tokens.at(-1)?.kind === 'ANY' && slash?.kind === 'LIT' && slash.char === '/' ? tokens.length - 2 : null;
}

export function globMatches(glob: CompiledGlob, path: string): boolean {
  let states = closure(glob.tokens, new Set([0]));
  for (const char of path) {
    states = closure(glob.tokens, step(glob.tokens, states, char));
    if (states.size === 0) return false;
  }
  const directory = directoryEnd(glob.tokens);
  return states.has(glob.tokens.length) || (directory !== null && states.has(directory));
}
