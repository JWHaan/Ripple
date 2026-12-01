/**
 * Is this text, all of it, what `git diff` prints by default? The parser in noise-gate.ts skips
 * what it does not recognise, which is right for what Bitbucket sends and wrong for what an agent
 * sends: a part that is skipped would be reported as harmless. So a simulation first requires that
 * every line has a place, and that nothing was cut off.
 */

/** `a/` and `b/`, possibly quoted: other prefixes would make every declared path miss. */
const FILE_HEADER = /^diff --git (?:"a\/(?:[^"\\]|\\.)+"|a\/.+) (?:"b\/(?:[^"\\]|\\.)+"|b\/.+)$/;
/** Header lines that something always follows. */
const UNFINISHED = /^(?:old mode \d+|(?:deleted|new) file mode \d+|(?:dis)?similarity index \d+%|(?:rename|copy) from .+)$/;
const MOVED = /^(?:rename|copy) to .+$/;
const NEW_MODE = /^new mode \d+$/;
const INDEX = /^index ([0-9a-f]+)\.\.([0-9a-f]+)(?: \d+)?$/;
const BINARY_NOTICE = /^Binary files .+ differ$/;
/** The empty file, as SHA-1 and SHA-256 repositories name it: the only one with nothing to show. */
const isEmptyBlob = (id: string): boolean => id.length >= 7 && ['e69de29bb2d1d6434b8b29ae775ad8c2e48c5391', '473a0f4c3be8a93681a267e3b1e9a7dcda1185436fe141f7749120a303721813'].some((empty) => empty.startsWith(id));
const isNoBlob = (id: string): boolean => /^0{7,}$/.test(id);
const OLD_SIDE = /^--- (?:"a\/(?:[^"\\]|\\.)+"|a\/.+|\/dev\/null)\t?$/;
const NEW_SIDE = /^\+\+\+ (?:"b\/(?:[^"\\]|\\.)+"|b\/.+|\/dev\/null)\t?$/;
const BINARY_LINE = /^(?:literal \d+|delta \d+|[A-Za-z][0-9A-Za-z!#$%&()*+;<=>?@^_`{|}~-]+)?$/;
/** Git's own limit for a path is 4,096 bytes. The path rules are applied to every one. */
const MAX_HEADER_CHARS = 10_000;
const HUNK = /^@@ -\d+(?:,(\d+))? \+\d+(?:,(\d+))? @@/;

export function isCompleteGitDiff(text: string): boolean {
  const lines = text.split('\n');
  if (lines.at(-1) === '') lines.pop();
  let where: 'PREAMBLE' | 'HEADER' | 'HUNK' | 'BINARY' = 'PREAMBLE';
  /** Lines the current hunk still owes to each side. */
  let old = 0;
  let fresh = 0;
  /** The current hunk has shown no change yet. One that never does (`--word-diff`) hides it. */
  let blank = false;
  /** More has to come for this file: no file ends here, or its content changed and nothing has shown how (`git diff -D` never does). */
  let unfinished = false;
  /** The file was moved or copied as it is, which needs no further lines. */
  let identical = false;
  for (const line of lines) {
    if (where === 'HUNK' && (old > 0 || fresh > 0)) {
      if (line.startsWith('-')) (old -= 1), (blank = false);
      else if (line.startsWith('+')) (fresh -= 1), (blank = false);
      // An unchanged empty line may have lost its leading space on the way here.
      else if (line.startsWith(' ') || line === '') (old -= 1), (fresh -= 1);
      else if (!line.startsWith('\\')) return false;
      if (old < 0 || fresh < 0 || (blank && old === 0 && fresh === 0)) return false;
      continue;
    }
    if (line.length > MAX_HEADER_CHARS) return false;
    if (FILE_HEADER.test(line)) {
      if (unfinished) return false;
      where = 'HEADER';
      unfinished = true;
      identical = false;
      continue;
    }
    // Combined diffs, submodule logs and other tools' output describe changes nothing here reads.
    if (/^(?:diff |Submodule )/.test(line)) return false;
    if (where === 'PREAMBLE') {
      // Nothing may come first: a message cannot be told from a change in another tool's notation.
      if (line !== '') return false;
      continue;
    }
    if (where === 'BINARY') {
      if (!BINARY_LINE.test(line)) return false;
      continue;
    }
    const hunk = HUNK.exec(line);
    if (hunk !== null) {
      where = 'HUNK';
      unfinished = false;
      blank = true;
      old = Number(hunk[1] ?? 1);
      fresh = Number(hunk[2] ?? 1);
      continue;
    }
    if (where === 'HUNK') {
      if (!line.startsWith('\\')) return false;
      continue;
    }
    const index = INDEX.exec(line);
    if (index !== null) {
      const [, before = '', after = ''] = index;
      unfinished = !((isEmptyBlob(before) && isNoBlob(after)) || (isNoBlob(before) && isEmptyBlob(after)));
    } else if (line === 'GIT binary patch' || BINARY_NOTICE.test(line)) {
      unfinished = false;
      if (line === 'GIT binary patch') where = 'BINARY';
    } else if (NEW_MODE.test(line)) {
      unfinished = false;
    } else if (MOVED.test(line)) {
      unfinished = !identical;
    } else if (UNFINISHED.test(line) || OLD_SIDE.test(line) || NEW_SIDE.test(line)) {
      unfinished = true;
      if (line === 'similarity index 100%') identical = true;
    } else {
      return false;
    }
  }
  return where !== 'PREAMBLE' && !unfinished && !(where === 'HUNK' && (old > 0 || fresh > 0));
}
