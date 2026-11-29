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
 *    tokens come back as a final stage, so the caller judges them too. */
export function substitutedPipelineTokens(tokens: readonly string[]): string[][] | undefined {
  if (tokens.length === 0) return undefined;
  const opened = ASSIGNMENT_OPENING_SUBSTITUTION.exec(tokens[0] ?? '');
  if (!opened) return undefined;
  const body = [opened[1] ?? '', ...tokens.slice(1)];
  // A substitution can be opened more than once in one statement
  // (`F=$(a)$(b)`); this pass judges a single one, so refuse the rest.
  if (body.some((token) => token.includes('$(') || token.includes('`'))) return undefined;
  const closeIndex = body.findIndex((token) => token.includes(')'));
  let inside = body;
  let trailing: string[] = [];
  if (closeIndex >= 0) {
    const token = body[closeIndex]!;
    const at = token.indexOf(')');
    inside = [...body.slice(0, closeIndex), token.slice(0, at)];
    trailing = [token.slice(at + 1), ...body.slice(closeIndex + 1)].filter(
      (value) => value.length > 0,
    );
  }
  const stages = inside
    .join(' ')
    .split('|')
    .map((stage) => stage.split(/\s+/u).filter((token) => token.length > 0));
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
 *  closing token here, not this shape". A token ending in a quote (`'x)'`) is an
 *  argument, so it is not treated as a close. */
export function closedSubstitutionRemainder(tokens: readonly string[]): string[][] | undefined {
  if (tokens.length === 0) return undefined;
  const at = tokens.findIndex((token) => token.endsWith(')'));
  if (at < 0) return undefined;
  const closer = tokens[at]!;
  const closeAt = closer.lastIndexOf(')');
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
