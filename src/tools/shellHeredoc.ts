import { baseProgram, type ShellKind } from './shellCommandTokens';
import type { ShellTokenRule } from './DenyList';

/**
 * Bash here-documents for `shellPolicy`: a body is the text after the line that
 * opens it, up to its delimiter line. It is stdin for the command, not a
 * command, so `cat > t.test.ts <<'EOF'` writing a test that mentions
 * `rm -rf /` must not be classified as running it.
 */

export interface HeredocBody {
  text: string;
  /** The output redirection on the opening command line, when present. */
  redirectTarget?: string;
  /** Unquoted delimiter and the body holds `$(` or a backtick: bash runs those while expanding it. */
  expands: boolean;
}

interface Pending {
  delimiter: string;
  stripTabs: boolean;
  quoted: boolean;
  redirectTarget?: string;
}

/** Programs that execute a here-document fed to them as commands. */
const HEREDOC_RUNNERS = new Set([
  'sh',
  'bash',
  'zsh',
  'dash',
  'ksh',
  'source',
  '.',
  'eval',
  'ssh',
  'pwsh',
  'powershell',
]);

/** True when a statement hands its stdin to a shell (`bash <<EOF`, `sudo sh <<EOF`, `ssh host <<EOF`). */
export function feedsHeredocToShell(statement: readonly string[]): boolean {
  return statement.some((token) => HEREDOC_RUNNERS.has(baseProgram(token)));
}

/** Reads the delimiter word after `<<` / `<<-`; returns undefined when there is none. */
function readDelimiter(
  command: string,
  start: number,
):
  | { pending: Pending; end: number; unterminated?: { quote: string; delimiter: string } }
  | undefined {
  let index = start;
  const stripTabs = command[index] === '-';
  if (stripTabs) index += 1;
  while (command[index] === ' ' || command[index] === '\t') index += 1;
  let delimiter = '';
  let quoted = false;
  let quote: string | undefined;
  for (; index < command.length; index += 1) {
    const char = command[index] ?? '';
    if (quote) {
      if (char === quote) quote = undefined;
      else delimiter += char;
      continue;
    }
    if (char === "'" || char === '"') {
      quote = char;
      quoted = true;
      continue;
    }
    if (char === '\\') {
      quoted = true;
      delimiter += command[index + 1] ?? '';
      index += 1;
      continue;
    }
    if (/[\s;&|<>()]/u.test(char)) break;
    delimiter += char;
  }
  if (!delimiter) return undefined;
  // `<<'PY` with the `'` never closed: bash keeps reading for the quote, so the
  // heredoc never opens and every word of the body is parsed as a command. Say
  // so, instead of letting the caller judge the body's paths as write targets.
  // The report names only the delimiter WORD — once the quote is open the scan
  // has swallowed the newlines and the body into `delimiter`, and quoting all of
  // that in the refusal would print the here-document back twice.
  return {
    pending: { delimiter, stripTabs, quoted },
    end: index,
    ...(quote
      ? { unterminated: { quote, delimiter: delimiter.split(/\s/u)[0] ?? delimiter } }
      : {}),
  };
}

/**
 * Splits here-document bodies out of a bash command line. `command` keeps every
 * operator and the delimiter words, with each body (and its terminator line)
 * removed, so the parser sees `cat > f <<EOF` and then the next real command.
 * `unterminated` reports a delimiter whose quote is never closed (`<<'PY`),
 * which bash rejects outright — the caller must refuse it before judging any
 * path, because until the quote is closed the body's words look like commands.
 */
function heredocRedirectTarget(command: string, index: number): string | undefined {
  const lineStart = command.lastIndexOf('\n', index - 1) + 1;
  const lineEnd = command.indexOf('\n', index);
  const openingLine = command.slice(lineStart, lineEnd === -1 ? command.length : lineEnd);
  const redirects = [
    ...openingLine.matchAll(/(?:^|\s)>{1,2}\s*(?:"([^"]+)"|'([^']+)'|([^\s;&|]+))/gu),
  ];
  const redirectMatch = redirects.at(-1);
  return redirectMatch?.[1] ?? redirectMatch?.[2] ?? redirectMatch?.[3];
}

function consumePendingHeredocs(
  command: string,
  start: number,
  pending: Pending[],
  bodies: HeredocBody[],
): number {
  let cursor = start;
  for (const doc of pending) {
    const lines: string[] = [];
    while (cursor < command.length) {
      const end = command.indexOf('\n', cursor);
      const stop = end === -1 ? command.length : end;
      const line = command.slice(cursor, stop);
      cursor = stop + 1;
      if ((doc.stripTabs ? line.replace(/^\t+/u, '') : line) === doc.delimiter) break;
      lines.push(line);
    }
    const text = lines.join('\n');
    bodies.push({
      text,
      expands: !doc.quoted && /\$\(|`/u.test(text),
      ...(doc.redirectTarget ? { redirectTarget: doc.redirectTarget } : {}),
    });
  }
  pending.length = 0;
  return cursor - 1;
}

interface HeredocScanState {
  out: string;
  quote: string | undefined;
  unterminated: { quote: string; delimiter: string } | undefined;
  pending: Pending[];
  bodies: HeredocBody[];
}

function stepHeredocQuoteOrComment(
  command: string,
  index: number,
  state: HeredocScanState,
): number | undefined {
  const char = command[index] ?? '';
  if (state.quote) {
    state.out += char;
    if (state.quote === '"' && char === '\\') {
      state.out += command[index + 1] ?? '';
      return index + 1;
    }
    if (char === state.quote) state.quote = undefined;
    return index;
  }
  if (char === '\\') {
    state.out += char + (command[index + 1] ?? '');
    return index + 1;
  }
  if (char === "'" || char === '"') {
    state.quote = char;
    state.out += char;
    return index;
  }
  if (char === '#' && (index === 0 || /\s/u.test(command[index - 1] ?? ''))) {
    // A comment runs to the end of the line; `<<` inside one opens nothing.
    const end = command.indexOf('\n', index);
    const stop = end === -1 ? command.length : end;
    state.out += command.slice(index, stop);
    return stop - 1;
  }
  return undefined;
}

function stepHeredocChar(command: string, index: number, state: HeredocScanState): number {
  const skipped = stepHeredocQuoteOrComment(command, index, state);
  if (skipped !== undefined) return skipped;
  const char = command[index] ?? '';
  if (char === '<' && command[index + 1] === '<' && command[index + 2] === '<') {
    // `<<<` is a here-string: its word is on this line, and nothing follows it.
    state.out += '<<<';
    return index + 2;
  }
  if (char === '<' && command[index + 1] === '<') {
    const read = readDelimiter(command, index + 2);
    if (read) {
      if (read.unterminated && !state.unterminated) state.unterminated = read.unterminated;
      const redirectTarget = heredocRedirectTarget(command, index);
      state.pending.push({ ...read.pending, ...(redirectTarget ? { redirectTarget } : {}) });
      state.out += command.slice(index, read.end);
      // Keep the output path beside its own body. A command may have an
      // unrelated redirect before this one, so parallel array indexes lie.
      return read.end - 1;
    }
  }
  state.out += char;
  if (char === '\n' && state.pending.length > 0) {
    // Bodies start on the line after the one that opened them, in opening order.
    return consumePendingHeredocs(command, index + 1, state.pending, state.bodies);
  }
  return index;
}

export function extractHeredocs(
  command: string,
  shell: ShellKind,
): {
  command: string;
  bodies: HeredocBody[];
  unterminated?: { quote: string; delimiter: string } | undefined;
} {
  // PowerShell has no `<<`. Its multi-line text is a here-string (`@'…'@`), which
  // is not a here-document, so nothing is taken out of it here.
  if (shell !== 'bash') return { command, bodies: [], unterminated: undefined };
  const state: HeredocScanState = {
    out: '',
    quote: undefined,
    unterminated: undefined,
    pending: [],
    bodies: [],
  };
  for (let index = 0; index < command.length; index += 1) {
    index = stepHeredocChar(command, index, state);
  }
  return {
    command: state.out,
    bodies: state.bodies,
    ...(state.unterminated ? { unterminated: state.unterminated } : {}),
  };
}

/**
 * The refusal for a here-document whose delimiter quote is never closed
 * (`python - <<'PY` with no closing `'`). Bash rejects that command itself —
 * "unexpected EOF while looking for matching `'`" — so it is refused for that
 * reason and not as a write: while the quote stays open bash reads on through
 * the body, and a `~/.forge/...` path inside it can be judged as a write target
 * by the owner guard, which sends the agent hunting for a fault it did not make.
 */
export function openHeredocRule(report: { quote: string; delimiter: string }): ShellTokenRule {
  const { quote, delimiter } = report;
  return {
    match: () => true,
    description: `here-document delimiter ${quote}${delimiter} has no closing quote`,
    alternative:
      `This here-document's delimiter ${quote}${delimiter} has no closing ${quote}, so bash ` +
      `rejects the command (unexpected EOF while looking for matching ${quote}). Close it as ` +
      `<<${quote}${delimiter}${quote} and run it again.`,
    class: 'refused',
  };
}
