/**
 * The shell word model the status path reads: how a word's characters were
 * quoted, and the flags the tokenizer keeps while it reads one word. The
 * tokenizer (`shellProgramPosition.ts`) builds these words; the printf pattern
 * layer (`shellSavedStatusPattern.ts`) and the refusals (`shellStatusRefusals.ts`)
 * read them. One definition, so the three never disagree on what a word is.
 */

/** How a word's characters were quoted: `none` (bare), `single` ('…'),
 *  `double` ("…"), or `mixed` (bare with quotes, or both kinds). */
export type QuoteKind = 'none' | 'single' | 'double' | 'mixed';

/** A word as bash reads it: its text with the quotes removed, how it was
 *  quoted, and whether a backslash escaped one of its characters. */
export interface ShellWord {
  text: string;
  quote: QuoteKind;
  escaped: boolean;
}

/** What quoted or escaped the word a tokenizer is reading. */
export interface WordFlags {
  single: boolean;
  double: boolean;
  bare: boolean;
  escaped: boolean;
}

/** Whether an unquoted character separates two words: a space, a tab, or a
 *  carriage return from a CRLF line. Any other whitespace (a no-break space)
 *  stays inside its word, where the status path refuses it as non-ASCII. */
export function isBlank(char: string): boolean {
  return char === ' ' || char === '\t' || char === '\r';
}

export function freshWordFlags(): WordFlags {
  return { single: false, double: false, bare: false, escaped: false };
}

/** Record which quote opened a quoted run of the word being read. */
export function markQuote(flags: WordFlags, quote: string): void {
  if (quote === "'") flags.single = true;
  else flags.double = true;
}

/** The quote kind of a finished word. */
export function quoteKind(flags: WordFlags): QuoteKind {
  if (!flags.single && !flags.double) return 'none';
  if (flags.bare || (flags.single && flags.double)) return 'mixed';
  return flags.single ? 'single' : 'double';
}
