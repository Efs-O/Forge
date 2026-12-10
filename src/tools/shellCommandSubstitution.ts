/**
 * Bash shapes the tokeniser does not keep as units: an assignment whose value
 * is a command substitution (`F=$(ls dir | grep x)`), and a `for … do … done`
 * loop. Both write nothing themselves — what matters is what runs inside them.
 *
 * `shellCommandTokens.ts` does not treat `$( … )` or a loop as a unit, so
 * `F=$(ls ~/dir | grep x)` tokenises as `F=$(ls`, `~/dir`, `|`, `grep`, `x`,
 * and `isReadOnly` in `shellReadOnlyRules.ts` sees a statement whose program is
 * `F=$(ls`. It failed its "every token is an assignment" test, and the owner
 * guard then judged `~/dir` as a write destination — which is how a read-only
 * forensic command over `~/.forge/sessions/` got refused
 * (`docs/FORGE_TOOL_BUGS.md`, the `~/.forge/sessions/` entry).
 *
 * This module does only the text work and hands the judging back, so it does
 * not import `shellReadOnlyRules.ts` and create a cycle. Anything it cannot
 * follow returns `undefined`, and the caller falls through to the write check —
 * today's behaviour, and the safe answer for a shape this pass has not proved
 * read-only.
 */

const ASSIGNMENT_OPENING_SUBSTITUTION = /^[A-Za-z_][A-Za-z0-9_]*=\$\((.*)$/u;

/** The index of the first `)` in `token` that no earlier `(` in the same token
 *  opened, or -1 when the token's own parens balance.
 *
 *  This is the only shape a command substitution's close can have: the `$(` was
 *  opened in an earlier token, so the `)` that ends it has nothing to match. A
 *  token whose parens balance is one unit of its own, and the tokeniser hands
 *  such tokens here by the bucket — `parseCommand` strips the quotes, so
 *  `rg -n "(deny|DE\))" dir` arrives as a token `(deny|DE\))` that looks exactly
 *  like a close to a check that only asks "does this token end in `)`". Reading
 *  that pattern as the close split the read in two and left `dir` looking like
 *  the program, which is how a plain `rg` over `~/.forge/sessions/` came to be
 *  refused for changing Forge's own files (chat b6a50804, 2026-12-11).
 *  `\(` and `\)` are that pattern's escaped parens, not parens. */
function unmatchedCloseIndex(token: string): number {
  let depth = 0;
  for (let index = 0; index < token.length; index += 1) {
    const char = token[index];
    if (char === '\\') {
      index += 1; // whatever follows a backslash is data
      continue;
    }
    if (char === '(') depth += 1;
    else if (char === ')') {
      if (depth === 0) return index;
      depth -= 1;
    }
  }
  return -1;
}

/** The stages of the substitution opened by an assignment's first token, as
 *  token arrays; `undefined` when the statement is not that shape or cannot be
 *  judged (nested substitution, backtick). Two shapes the tokeniser leaves
 *  behind are handled here:
 *
 *  - an UNCLOSED substitution: the tokeniser splits at `|`, so a loop body
 *    arrives as `do F=$(ls dir` + `grep x)`, and the rest of that body is later
 *    statements, each judged on its own;
 *  - a command AFTER the closing paren, which is not an argument to the
 *    substitution (`F=$(ls dir) touch ~/.forge/policy.yaml` writes). Those
 *    tokens come back as a final stage, so the caller judges them too.
 *
 *  The close is the first token with an unmatched `)` (`unmatchedCloseIndex`):
 *  a pattern like `(a|b)` sitting inside the substitution is balanced, so it
 *  cannot be the close, and treating it as one hid the command that follows. */
export function substitutedPipelineTokens(tokens: readonly string[]): string[][] | undefined {
  if (tokens.length === 0) return undefined;
  const opened = ASSIGNMENT_OPENING_SUBSTITUTION.exec(tokens[0] ?? '');
  if (!opened) return undefined;
  const body = [opened[1] ?? '', ...tokens.slice(1)];
  // A substitution can be opened more than once in one statement
  // (`F=$(a)$(b)`); this pass judges a single one, so refuse the rest.
  if (body.some((token) => token.includes('$(') || token.includes('`'))) return undefined;
  const closeIndex = body.findIndex((token) => unmatchedCloseIndex(token) >= 0);
  let inside = body;
  let trailing: string[] = [];
  if (closeIndex >= 0) {
    const token = body[closeIndex] ?? '';
    const at = unmatchedCloseIndex(token);
    inside = [...body.slice(0, closeIndex), token.slice(0, at)];
    trailing = [token.slice(at + 1), ...body.slice(closeIndex + 1)].filter(
      (value) => value.length > 0,
    );
  }
  const stages: string[][] = [];
  let stage: string[] = [];
  for (const token of inside) {
    // Only a `|` that stands as its own word separates stages. A `|` inside a
    // word survived the tokeniser's own split, so it is quoted data: splitting
    // `rg -o "(a|b)" DIR` on it made `b)` the next stage's program.
    for (const word of token.split(/\s+/u)) {
      if (word === '|') {
        stages.push(stage);
        stage = [];
      } else if (word.length > 0) {
        stage.push(word);
      }
    }
  }
  stages.push(stage);
  if (trailing.length > 0) stages.push(trailing);
  return stages.length > 0 ? stages : undefined;
}

/** A `for` loop's body markers, which the tokeniser leaves as their own
 *  statements (`do F=$(ls dir` … `done`). `do` hands its remainder back for
 *  judging; `done` does nothing. */
export function loopMarkerStatement(
  tokens: readonly string[],
  judge: (tokens: readonly string[]) => boolean,
): boolean | undefined {
  if (tokens.length === 1 && tokens[0] === 'done') return true;
  if (tokens[0] !== 'do') return undefined;
  const body = tokens.slice(1);
  return body.length === 0 || judge(body);
}

/** The two statements a substitution leaves behind when the tokeniser splits at
 *  `|`: the stage that CLOSES it (`grep x)`) and whatever follows the `)` —
 *  which is a real command, not an argument to the substitution, so
 *  `… | grep x) touch ~/.forge/policy.yaml` writes. Returns the stages to judge,
 *  the second empty when nothing followed the close. `undefined` says "no
 *  closing token here, not this shape". The close must be a `)` nothing opened
 *  in its own token: `parseCommand` hands a quoted pattern over with its quotes
 *  gone, so `(deny|DE\))` and `x(y)` are arguments, not closes, and reading them
 *  as one turned `rg -o "(a|b)" DIR` into `rg -o (a|b` plus a program called
 *  `DIR` — the false write this pass exists to catch. */
export function closedSubstitutionRemainder(tokens: readonly string[]): string[][] | undefined {
  if (tokens.length === 0) return undefined;
  const at = tokens.findIndex((token) => unmatchedCloseIndex(token) >= 0);
  if (at < 0) return undefined;
  const closer = tokens[at] ?? '';
  const closeAt = unmatchedCloseIndex(closer);
  const stage = [...tokens.slice(0, at), closer.slice(0, closeAt)]
    .join(' ')
    .split(/\s+/u)
    .filter((token) => token.length > 0);
  const after = [closer.slice(closeAt + 1), ...tokens.slice(at + 1)].filter(
    (token) => token.length > 0,
  );
  return [stage, after];
}

/**
 * Is this bash statement read-only, for the shapes above? `undefined` says
 * "not one of these shapes, or cannot follow it" — the caller then applies its
 * own write check.
 */
export function judgedBashStatement(
  tokens: readonly string[],
  judge: (tokens: readonly string[]) => boolean,
): boolean | undefined {
  const marker = loopMarkerStatement(tokens, judge);
  if (marker !== undefined) return marker;
  const stages = substitutedPipelineTokens(tokens);
  if (stages) return stages.every((stage) => stage.length === 0 || judge(stage));
  const closed = closedSubstitutionRemainder(tokens);
  if (closed) return closed.every((stage) => stage.length === 0 || judge(stage));
  return undefined;
}
