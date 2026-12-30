/**
 * The conservative refusals of the gate-status evidence path (BL-114). Each
 * rule answers "is this shape one the status pattern can read exactly?" and
 * refuses (a false) when it is not sure. Chain-wide shapes that can change what
 * the shell prints or reports are refused for the whole command line; the words
 * of the printing segment must be plain ASCII the pattern models.
 */

import type { ShellWord } from './shellWords';

/** Whether the command line holds a shape that can change which status the
 *  shell reports or prints, anywhere in the line:
 *  - a backslash-newline continuation (the line joins into a word the splitter
 *    did not see);
 *  - `IFS=` (word splitting changes what a later `printf` argument is);
 *  - `command -v` / `command -V` (a lookup that does not run the gate);
 *  - `printf -v` (assigns into a variable, not the output);
 *  - `exec` with a redirection (the redirect replaces the shell's own streams);
 *  - `set -e` / `set -o errexit` (the shell exits on the first failure);
 *  - a comment word (unquoted `#` at a word start): it swallows the rest of the
 *    line, including any later separator that would have run the echo. */
export function chainRefused(
  command: string,
  parts: ReadonlyArray<{ words: ShellWord[] }>,
): boolean {
  if (/\\\r?\n/u.test(command)) return true;
  if (command.includes('IFS=')) return true;
  if (/\bcommand\s+-[a-zA-Z]*[vV]/u.test(command)) return true;
  if (/\bprintf\s+-[a-zA-Z]*v/u.test(command)) return true;
  if (/\bexec\b[^\n;&|]*[<>]/u.test(command)) return true;
  if (/\bset\b[^\n;&|]*(?:\s[-+][a-zA-Z]*e|errexit)/u.test(command)) return true;
  return parts.some((part) => part.words.some(isCommentWord));
}

/** An unquoted, unescaped word that starts with `#`: bash reads it as a comment. */
function isCommentWord(word: ShellWord): boolean {
  if (!word.text.startsWith('#') || word.escaped) return false;
  return word.quote !== 'single' && word.quote !== 'double';
}

/** Whether the words of a printing segment are ones the pattern reads exactly:
 *  - every word is printable ASCII (a non-ASCII character or an odd whitespace
 *    is not what the pattern models);
 *  - no word starts with `#`;
 *  - an `echo` takes no leading option (`-n` would drop the newline, `-e` would
 *    read escapes);
 *  - a word with a `$` expansion is one double-quoted word with no escaped
 *    character; an `echo` one also has no backslash (echo prints `\n` literally).
 *    A printf format keeps its trailing `\n`, so its backslashes are checked by
 *    `printfFormatBody` instead, which strips that newline first. */
export function reportingWordsSound(program: string, words: ShellWord[]): boolean {
  const [first] = words;
  if (program === 'echo' && first !== undefined && first.text.startsWith('-')) return false;
  return words.every((word) => {
    if (!/^[\x20-\x7E]*$/u.test(word.text)) return false;
    if (word.text.startsWith('#')) return false;
    if (!word.text.includes('$')) return true;
    if (word.quote !== 'double' || word.escaped) return false;
    return program === 'printf' || !word.text.includes('\\');
  });
}
