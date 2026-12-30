/**
 * Splits a command line into its parts: one `CommandPart` per command, each
 * with its words (quoting kept) and the operator that ended it. The status and
 * gate judges in `shellProgramPosition.ts` read these parts; this file only
 * splits, so the quote and operator rules live in one place (BL-098, BL-099).
 */
import { freshWordFlags, isBlank, markQuote, quoteKind, type ShellWord } from './shellWords';

/** The text of a quoted run that starts just after `index`, plus the index one
 *  past its closing quote. A single quote takes no escapes; a double quote
 *  escapes `"` and `\`. An unterminated quote runs to the end of the command. */
function readQuoted(command: string, index: number, quote: string): [string, number] {
  let text = '';
  let at = index;
  while (at < command.length) {
    const char = command[at];
    if (quote === '"' && char === '\\' && (command[at + 1] === '"' || command[at + 1] === '\\')) {
      text += command[at + 1];
      at += 2;
      continue;
    }
    if (char === quote) return [text, at + 1];
    text += char;
    at += 1;
  }
  return [text, at];
}

/** One command of a command line, with the operator that ended it. */
export interface CommandPart {
  /** The command's words, quotes removed, a quoted space kept inside one word. */
  tokens: string[];
  /** The same words with their quoting, from the same loop as `tokens`: only
   *  the printf path reads it. Its last `args.length` entries are a program's args. */
  words: ShellWord[];
  /** The operator that ended this part — `&&`, `||`, `|`, `&`, `;` or a newline
   *  — or `''` when the command line ended here. */
  sep: string;
}

/** Split a command into the commands the shell would run in order.
 *
 *  Quote-aware, because the operators also appear inside patterns:
 *  `rg -n "vitest|tsc" src` is ONE command. The naive split cut it at the `|`
 *  inside the quotes, stripped the trailing quote and left `tsc` as a segment
 *  program, so a read-only search waited on another lane's build lock (BL-099).
 *  A quoted space stays one word; an unquoted backslash escapes only a
 *  character that would otherwise act, so a Windows path separator survives.
 *
 *  Parts with no words are KEPT: an empty part still carries its operator, and
 *  dropping it would hide a `;` that masks the previous command's status.
 */
export function commandParts(command: string): CommandPart[] {
  const parts: CommandPart[] = [];
  let words: ShellWord[] = [];
  let current = '';
  // What quoted or escaped the word being read; reset at each word end.
  let flags = freshWordFlags();
  const endToken = (): void => {
    // A quoted word stays a word even when empty: `""` is an argument bash passes.
    if (current !== '' || flags.single || flags.double) {
      words.push({ text: current, quote: quoteKind(flags), escaped: flags.escaped });
    }
    current = '';
    flags = freshWordFlags();
  };
  const endPart = (sep: string): void => {
    endToken();
    parts.push({ tokens: words.map((word) => word.text), words, sep });
    words = [];
  };
  for (let index = 0; index < command.length; index += 1) {
    const char = command[index];
    const next = command[index + 1];
    if (char === "'" || char === '"') {
      const [text, after] = readQuoted(command, index + 1, char);
      current += text;
      markQuote(flags, char);
      index = after - 1;
      continue;
    }
    // An unquoted backslash escapes only something that would otherwise act:
    // a quote, an operator, whitespace, or another backslash. Before an
    // ordinary character it is a Windows path separator and stays where it is,
    // so `.\node_modules\.bin\vitest` still reduces to `vitest` below.
    if (char === '\\' && next !== undefined && /[\s'"|;&\\]/u.test(next)) {
      current += next;
      flags.bare = true;
      flags.escaped = true;
      index += 1;
      continue;
    }
    if (char === '&' && next === '&') {
      endPart('&&');
      index += 1;
      continue;
    }
    if (char === '|' && next === '|') {
      endPart('||');
      index += 1;
      continue;
    }
    if (char === '|' || char === ';' || char === '\n') {
      endPart(char);
      continue;
    }
    // A lone `&` backgrounds the command before it, so what follows decides the
    // status the shell reports. `2>&1`, `<&0` and `&> log` are redirections,
    // not separators, and stay inside their word.
    if (char === '&' && !/[<>]/u.test(command[index - 1] ?? '') && !/[<>]/u.test(next ?? '')) {
      endPart('&');
      continue;
    }
    if (isBlank(char)) {
      endToken();
      continue;
    }
    current += char;
    flags.bare = true;
  }
  endPart('');
  return parts;
}
