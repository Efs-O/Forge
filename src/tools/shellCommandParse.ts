/**
 * The command-line parser, split out of `shellPolicy.ts`: this answers
 * "what statements, what separators, is anything redirected into a file, can this
 * still be called a read" and knows nothing about deny lists, secrets or the
 * owner guard. Split because `shellPolicy.ts` reached the 500-line hard stop
 * (`eslint.config.mjs` max-lines) the moment `cd` joined the read-only table, and
 * a parser is a real seam: the classifier above it consumes its output and never
 * writes to it.
 */
import type { ShellKind } from './shellCommandTokens';
import { opensBlockComment, opensComment } from './shellNestedBlocks';

/**
 * A file a `>` writes into, and the statement it sits in.
 *
 * The statement is not decoration: `cd ~/.forge/sessions && ls > notes.txt` and
 * `cd ~/.forge/sessions && ls > /tmp/notes.txt` look the same to a list of
 * targets, and they are not the same command — the first creates a file inside
 * Forge's own folder, the second outside it. The guard cannot answer which
 * without knowing which directory the redirect ran in, so the parse records it
 * and `ownerPaths.ts` resolves the folder from the `cd`s earlier in the line.
 */
export interface RedirectTarget {
  target: string;
  /** Zero-based index of the statement holding this `>`, into `statements`. */
  statementIndex: number;
}

export interface ParsedCommand {
  statements: string[][];
  /** One kind per join between two statements. `'and'` marks a top-level `&&`:
   *  the policy classifier only ever asks for `'pipe'`, but `&&` is the one join
   *  that makes a line stop early — every step after a non-zero exit is skipped
   *  — and the shell result hint needs to tell the model that. */
  separators: Array<'pipe' | 'and' | 'other'>;
  redirection: boolean;
  /**
   * The files a `>` or `>>` writes into, recorded apart from `redirection`
   * because a redirection is not always a write to the thing the command also
   * names: `cat .forge/config.yaml > backup.txt` reads one path and writes the
   * other, and only the second is the write. A `<` is a read, so its target is
   * not recorded.
   */
  redirects: RedirectTarget[];
  disqualifiesReadOnly: boolean;
}

interface ParserState {
  statements: string[][];
  separators: Array<'pipe' | 'and' | 'other'>;
  token: string;
  quote: 'single' | 'double' | 'backtick' | undefined;
  escaped: boolean;
  /** Whether the token being built carries characters that came from quotes or a
   *  backslash. They are data, not grammar: `echo "[["` must not open a test. */
  tokenQuoted: boolean;
  tokenEscaped: boolean;
  redirection: boolean;
  disqualifiesReadOnly: boolean;
  /** True between a `>` and the word that names the file it writes into. It
   *  never crosses a statement boundary, so `echo a > b && rm c > d` records
   *  both `b` and `d`, not `c` twice. */
  pendingRedirectTarget: boolean;
  /** True when that target follows `>&` or `<&`. In bash those operators take a
   *  FILE (`cmd >& log`) unless the next word is a descriptor (`2>&1`, `>&-`,
   *  `2>&1-`), so the word has to be told apart before it is recorded as a
   *  write (BL-080). */
  redirectFdCandidate: boolean;
  /** True between a bash `[[` and its closing `]]`. The test is ONE command whose
   *  operands include `&&` and `||`, so the splitter stays put until it closes:
   *  `[[ -n "$HOME" && -d ~/.forge ]]` used to become `[[ -n "$HOME"` plus
   *  `-d ~/.forge ]]`, and the second statement's program was `-d` (BL-030). Only
   *  `[[` nests: `[ … ]` and `test …` join conditions with `-a`/`-o`, so a real `&&`
   *  after them is a genuine statement break, and PowerShell has no `[[` at all. */
  insideTest: boolean;
  /** Words seen in the statement being built, an empty quoted word (`""`) included:
   *  `"" [[ -f a || touch x` already starts with a word, so its `[[` is not a test. */
  wordsInStatement: number;
  /** Set when a quote pair closes without adding anything, so that empty word has to
   *  be counted at the next boundary rather than vanish as if it were nothing. */
  emptyQuotedWord: boolean;
  redirects: RedirectTarget[];
}

function pushToken(state: ParserState, shell: ShellKind): void {
  if (!state.token) {
    if (state.emptyQuotedWord) {
      state.wordsInStatement += 1;
      state.emptyQuotedWord = false;
      // The word is finished, so its flags are: otherwise the empty pair inside
      // `[[ -z "" ]]` leaves `tokenQuoted` set and the bare `]]` after it is not
      // seen as the test's closer, and the write that follows is swallowed.
      state.tokenQuoted = false;
      state.tokenEscaped = false;
    }
    return;
  }
  if (state.pendingRedirectTarget) {
    // After `>&` or `<&` the word is a descriptor (`2>&1`, `>&-`, `2>&1-`) and
    // writes nothing; anything else is a file (`cmd >& log`) and is recorded
    // like the target of a plain `>` (BL-080).
    const namesDescriptor = state.redirectFdCandidate && /^\d*-?$/u.test(state.token);
    if (!namesDescriptor)
      state.redirects.push({ target: state.token, statementIndex: state.statements.length - 1 });
    state.pendingRedirectTarget = false;
    state.redirectFdCandidate = false;
  }
  // Only a bare `[[` that opens a statement is the bash test: `echo "[["` hands the
  // characters over as data, `""[[` is one quoted word, and a `[[` after another word
  // is not a test either.
  const opensStatement = state.wordsInStatement === 0;
  if (shell === 'bash' && !state.tokenQuoted && !state.tokenEscaped) {
    if (state.token === '[[') {
      if (opensStatement) state.insideTest = true;
    } else if (state.token === ']]') state.insideTest = false;
  }
  state.tokenQuoted = false;
  state.tokenEscaped = false;
  state.wordsInStatement += 1;
  state.statements[state.statements.length - 1]?.push(state.token);
  state.token = '';
}

function pushStatement(
  state: ParserState,
  shell: ShellKind,
  separator: 'pipe' | 'and' | 'other',
): void {
  // Push first: in `echo x > f; ls` the `;` ends the word `f`, and clearing the
  // flag before that push loses `f` as a write target.
  pushToken(state, shell);
  state.pendingRedirectTarget = false;
  state.redirectFdCandidate = false;
  if (state.statements[state.statements.length - 1]?.length) {
    state.separators.push(separator);
    state.statements.push([]);
    state.wordsInStatement = 0;
    state.emptyQuotedWord = false;
  }
}

function stepDoubleQuoted(
  state: ParserState,
  shell: ShellKind,
  char: string,
  next: string,
): number {
  if (char === '"') {
    state.quote = undefined;
    if (!state.token) state.emptyQuotedWord = true;
    return 0;
  }
  if (
    shell === 'bash' &&
    char === '\\' &&
    (next === '$' || next === '`' || next === '"' || next === '\\' || next === '\n')
  ) {
    if (next === '\n') return 1;
    state.escaped = true;
    return 0;
  }
  if ((char === '$' && next === '(') || (shell === 'bash' && char === '`')) {
    state.disqualifiesReadOnly = true;
    return 0;
  }
  state.token += char;
  state.tokenQuoted = true;
  return 0;
}

function stepActiveEscapeOrQuote(
  state: ParserState,
  shell: ShellKind,
  char: string,
  next: string,
): { handled: boolean; advance: number } {
  if (state.escaped) {
    // bash: backslash-newline is a line continuation, not a character.
    if (char !== '\n') {
      state.token += char;
      state.tokenEscaped = true;
    }
    state.escaped = false;
    return { handled: true, advance: 0 };
  }
  if (state.quote === 'single') {
    if (char === "'") {
      state.quote = undefined;
      // A quote pair that added nothing is still a word: `"" [[ …` does not open a
      // test, because the empty word comes first.
      if (!state.token) state.emptyQuotedWord = true;
    } else {
      state.token += char;
      state.tokenQuoted = true;
    }
    return { handled: true, advance: 0 };
  }
  if (state.quote === 'double') {
    return { handled: true, advance: stepDoubleQuoted(state, shell, char, next) };
  }
  if (state.quote === 'backtick') {
    state.token += char;
    state.tokenQuoted = true;
    state.quote = undefined;
    return { handled: true, advance: 0 };
  }
  return { handled: false, advance: 0 };
}

function stepQuoteOpenOrSubshell(
  state: ParserState,
  shell: ShellKind,
  char: string,
  next: string,
): { handled: boolean; advance: number } {
  if (char === "'") {
    state.quote = 'single';
    state.tokenQuoted = true;
    return { handled: true, advance: 0 };
  }
  if (char === '"') {
    state.quote = 'double';
    state.tokenQuoted = true;
    return { handled: true, advance: 0 };
  }
  if (char === '`') {
    // bash: command substitution, classified separately by nestedShellCommands.
    if (shell === 'bash' || next === '(') state.disqualifiesReadOnly = true;
    if (shell === 'bash') state.token += char;
    else state.quote = 'backtick';
    return { handled: true, advance: 0 };
  }
  if (shell === 'bash' && char === '\\') {
    state.escaped = true;
    return { handled: true, advance: 0 };
  }
  if (char === '$' && next === '(') {
    state.disqualifiesReadOnly = true;
    state.token += '$(';
    return { handled: true, advance: 1 };
  }
  return { handled: false, advance: 0 };
}

function stepAmpersandOrPipe(
  state: ParserState,
  shell: ShellKind,
  char: string,
  next: string,
): { handled: boolean; advance: number } {
  if (char === '&') {
    // A word still in the buffer is finished before the operator is judged: in
    // `[[ -f a ]]&&touch x` the `]]` closes the test, so the `&&` is a break.
    pushToken(state, shell);
    if (next === '&') {
      if (state.insideTest) {
        // Inside `[[ … ]]` this is an operand of the test, not a statement break.
        state.token += '&&';
        return { handled: true, advance: 1 };
      }
      // A top-level `&&` is a conditional join, not a plain one: the shell skips
      // every later step when one exits non-zero, and `andChainHint` says so.
      pushStatement(state, shell, 'and');
      return { handled: true, advance: 1 };
    }
    if (shell === 'bash') {
      if (state.insideTest) state.token += char;
      else if (next === '>') {
        // `cmd &> file` redirects both streams: the `&` is part of the operator,
        // not a background mark, and `file` is the write target (BL-080).
        pushToken(state, shell);
        state.redirection = true;
        state.pendingRedirectTarget = true;
        return { handled: true, advance: 1 };
      } else pushStatement(state, shell, 'other');
      return { handled: true, advance: 0 };
    }
    state.disqualifiesReadOnly = true;
    return { handled: false, advance: 0 };
  }
  if (char === '|' && next === '|') {
    pushToken(state, shell);
    if (state.insideTest) {
      state.token += '||';
      return { handled: true, advance: 1 };
    }
    pushStatement(state, shell, 'other');
    return { handled: true, advance: 1 };
  }
  if (char === '|') {
    pushToken(state, shell);
    if (state.insideTest) {
      // `[[ $x =~ a|b ]]` keeps its regular-expression bar inside the test.
      state.token += char;
      return { handled: true, advance: 0 };
    }
    pushStatement(state, shell, 'pipe');
    return { handled: true, advance: 0 };
  }
  return { handled: false, advance: 0 };
}

function stepSeparatorOrRedirect(
  state: ParserState,
  shell: ShellKind,
  char: string,
  next: string,
): { handled: boolean; advance: number } {
  if (char === ';' || char === '\n') {
    pushStatement(state, shell, 'other');
    return { handled: true, advance: 0 };
  }
  if (char === '>' || char === '<') {
    // `>&` and `<&` are not one operator: in bash `cmd >& log` writes both
    // streams to a FILE, while `2>&1`, `>&-` and `2>&1-` duplicate or close a
    // descriptor. The word after them decides, and it is told apart where the
    // word ends (`pushToken`); what must not happen either way is the `&`
    // reaching the `&` branch as a background mark, which split `ls x 2>&1`
    // into `ls x 2` and `1` (BL-080).
    if (next === '&') {
      pushToken(state, shell);
      state.redirection = true;
      state.pendingRedirectTarget = true;
      state.redirectFdCandidate = true;
      return { handled: true, advance: 1 };
    }
    state.redirection = true;
    // The push above happens first, so the operand before the operator is not
    // mistaken for the file being written (`2>` redirects, and `2` is not a
    // path). Only `>` writes; a `<` feeds the command.
    pushToken(state, shell);
    if (char === '>') state.pendingRedirectTarget = true;
    return { handled: true, advance: next === char ? 1 : 0 };
  }
  if (/\s/u.test(char)) {
    pushToken(state, shell);
    return { handled: true, advance: 0 };
  }
  return { handled: false, advance: 0 };
}

/** pwsh comments are data the tokeniser must not see: a `<# … #>` block or a `#` line
 *  comment. bash never reaches here — its here-doc bodies are judged by
 *  `shellNestedBlocks`, and a top-level `#` stays a word. Returns the loop advance that
 *  lands past the comment; a line comment leaves the `\n` to be read as the statement
 *  break, so the next line still starts its own statement. An apostrophe inside the
 *  comment must not open a quote that swallows the rest of the line (B31, 2026-12-19). */
function commentAdvance(command: string, index: number, shell: ShellKind): number | undefined {
  if (shell === 'bash') return undefined;
  if (opensBlockComment(command, index, shell)) {
    const end = command.indexOf('#>', index + 2);
    return end === -1 ? command.length - index - 1 : end - index + 1;
  }
  if (opensComment(command, index)) {
    const end = command.indexOf('\n', index);
    return end === -1 ? command.length - index - 1 : end - index - 1;
  }
  return undefined;
}

export function parseCommand(command: string, shell: ShellKind): ParsedCommand {
  const state: ParserState = {
    statements: [[]],
    separators: [],
    token: '',
    quote: undefined,
    escaped: false,
    tokenQuoted: false,
    tokenEscaped: false,
    redirection: false,
    disqualifiesReadOnly: false,
    pendingRedirectTarget: false,
    redirectFdCandidate: false,
    insideTest: false,
    wordsInStatement: 0,
    emptyQuotedWord: false,
    redirects: [],
  };
  for (let i = 0; i < command.length; i += 1) {
    const char = command[i] ?? '';
    const next = command[i + 1] ?? '';
    const active = stepActiveEscapeOrQuote(state, shell, char, next);
    if (active.handled) {
      i += active.advance;
      continue;
    }
    const quoted = stepQuoteOpenOrSubshell(state, shell, char, next);
    if (quoted.handled) {
      i += quoted.advance;
      continue;
    }
    // pwsh `<# … #>` and `#` comments are data; skipping them keeps an apostrophe
    // inside one from opening a quote that swallows the rest of the line (B31).
    const comment = commentAdvance(command, i, shell);
    if (comment !== undefined) {
      i += comment;
      continue;
    }
    const op = stepAmpersandOrPipe(state, shell, char, next);
    if (op.handled) {
      i += op.advance;
      continue;
    }
    const sep = stepSeparatorOrRedirect(state, shell, char, next);
    if (sep.handled) {
      i += sep.advance;
      continue;
    }
    state.token += char;
  }
  pushToken(state, shell);
  return {
    statements: state.statements.filter((statement) => statement.length),
    separators: state.separators,
    redirection: state.redirection,
    redirects: state.redirects,
    disqualifiesReadOnly: state.disqualifiesReadOnly,
  };
}
