import { describe, expect, it } from 'vitest';
import { printfWords } from '../../src/tools/shellSavedStatusPattern';
import {
  commandRanGateWithVisibleExit,
  commandRunsGate,
  gateMissCause,
} from '../../src/tools/shellProgramPosition';
import {
  RESERVED_WORDS,
  SPECIAL_PREFIXES,
  SPECIAL_VARIABLES,
  STATE_BUILTINS,
} from '../../src/tools/shellStatusRefusals';
import { CAP_OMITTED_MARKER } from '../../src/tools/shellOutput';

/**
 * The printed-status shape (decided 2026-12-15, the S1 defect): a gate that
 * ends with `;` followed by an `echo`/`printf` printing `$?` to the output.
 * The shell reports the echo's code, so BL-098 masking applies — but the
 * gate's own status is printed in the output, and a printed 0 counts.
 */
describe('commandRanGateWithVisibleExit — a trailing echo prints the gate status', () => {
  const ciLine = 'npm run ci > log 2>&1; echo "exit: $?" | tee -a log';

  it('counts the gate when the echo printed 0', () => {
    expect(commandRanGateWithVisibleExit(ciLine, 'npm run ci', 'exit: 0')).toBe(true);
  });

  it('does not count a red printed status', () => {
    expect(commandRanGateWithVisibleExit(ciLine, 'npm run ci', 'exit: 1')).toBe(false);
  });

  it('uses the LAST printed line when several match', () => {
    expect(commandRanGateWithVisibleExit(ciLine, 'npm run ci', 'exit: 1\nexit: 0')).toBe(true);
  });

  it('counts a bare `echo $?` with no label', () => {
    expect(
      commandRanGateWithVisibleExit(
        'npx vitest run > v.log 2>&1; echo "$?"',
        'npx vitest run',
        '0',
      ),
    ).toBe(true);
  });

  it('counts printf with %d and the status as a later argument', () => {
    expect(
      commandRanGateWithVisibleExit(
        'npm run ci > log; printf \'exit %d\\n\' "$?"',
        'npm run ci',
        'exit 0',
      ),
    ).toBe(true);
  });

  it('does not count an echo redirected to a file', () => {
    expect(
      commandRanGateWithVisibleExit(
        'npm run ci > log; echo "exit: $?" >> log',
        'npm run ci',
        'exit: 0',
      ),
    ).toBe(false);
  });

  it('does not count a pipe into anything other than tee', () => {
    expect(
      commandRanGateWithVisibleExit(
        'npm run ci > log; echo "exit: $?" | tail -1',
        'npm run ci',
        'exit: 0',
      ),
    ).toBe(false);
  });

  it('BL-098 stays: a pipe to tail never counted the gate', () => {
    expect(
      commandRanGateWithVisibleExit('npx vitest run 2>&1 | tail -20', 'npx vitest run', 'x'),
    ).toBe(false);
  });

  it('a gate with no output recorded does not count through the echo path', () => {
    expect(commandRanGateWithVisibleExit(ciLine, 'npm run ci')).toBe(false);
  });
});

describe('gateMissCause — one cause per failure text', () => {
  it('names the printed status when the gate failed', () => {
    expect(
      gateMissCause('npm run ci > log 2>&1; echo "exit: $?" | tee -a log', 'npm run ci', 'exit: 1'),
    ).toContain('printed exit 1');
  });

  it('names the echo that writes to a file', () => {
    expect(
      gateMissCause('npm run ci > log; echo "exit: $?" >> log', 'npm run ci', undefined),
    ).toContain('writes to a file');
  });

  it('names the pipe program that sets the reported code', () => {
    expect(gateMissCause('npx vitest run 2>&1 | tail -20', 'npx vitest run', undefined)).toContain(
      '`tail`',
    );
  });

  it('names a `; echo` that sets the reported code without printing a status', () => {
    expect(
      gateMissCause('npm run type-check > tc.log; echo done', 'npm run type-check', undefined),
    ).toContain('`echo`');
  });

  it('names the `||` before the gate', () => {
    expect(gateMissCause('true || npm run ci', 'npm run ci', undefined)).toContain('||');
  });

  it('returns undefined for a command that never ran the gate', () => {
    expect(gateMissCause('ls -la', 'npm run ci', undefined)).toBeUndefined();
  });
});

/**
 * The CI-lock wrapper (S1, 2026-12-17): lanes run gates as
 * `node scripts/ci-lock.mjs <gate>`. Gate matching unwraps the wrapper so the
 * gate inside it is what matched; the heavy-command check must NOT unwrap it —
 * pinned in ShellCiWait.test.ts, because the lock script already waited for
 * the lock itself.
 */
describe('commandRanGateWithVisibleExit — the ci-lock.mjs wrapper', () => {
  const wrapped = 'node scripts/ci-lock.mjs npm run type-check';

  it('counts a gate run through the lock wrapper, every path form', () => {
    expect(commandRanGateWithVisibleExit(wrapped, 'npm run type-check')).toBe(true);
    expect(commandRanGateWithVisibleExit('./scripts/ci-lock.mjs npm run ci', 'npm run ci')).toBe(
      true,
    );
    expect(commandRanGateWithVisibleExit('scripts\\ci-lock.mjs npm run ci', 'npm run ci')).toBe(
      true,
    );
    expect(
      commandRanGateWithVisibleExit(
        'node scripts/ci-lock.mjs vitest run test/unit/x.test.ts',
        'vitest run test/unit/x.test.ts',
      ),
    ).toBe(true);
  });

  it('matches a ci-lock-wrapped gate declaration too', () => {
    expect(commandRanGateWithVisibleExit('npm run type-check', wrapped)).toBe(true);
    expect(commandRunsGate(wrapped, 'npm run type-check')).toBe(true);
  });

  it('does not unwrap a node command that is not the lock wrapper', () => {
    expect(commandRanGateWithVisibleExit('node -e "vitest"', 'vitest')).toBe(false);
    expect(commandRanGateWithVisibleExit('node scripts/other.mjs vitest', 'vitest')).toBe(false);
    // The wrapper alone carries no inner gate to match.
    expect(commandRanGateWithVisibleExit('node scripts/ci-lock.mjs', 'npm run ci')).toBe(false);
  });

  it('does not count the wrapped gate when its exit code is masked', () => {
    expect(commandRanGateWithVisibleExit(`${wrapped} | tail -5`, 'npm run type-check', 'x')).toBe(
      false,
    );
    expect(gateMissCause(`${wrapped} | tail -5`, 'npm run type-check', undefined)).toContain(
      '`tail`',
    );
  });
});

/**
 * The saved exit-status variable (S1, 2026-12-17): a lane saves each gate's
 * status into a variable (`tc=$?`) and prints the statuses later, often for
 * several gates on one combined line — the shape the CI-lock wrapper lanes ran.
 */
describe('commandRanGateWithVisibleExit — a saved exit-status variable', () => {
  // The chained lane command: two wrapped gates, each saving its own status,
  // one combined echo at the end.
  const LANE =
    'node scripts/ci-lock.mjs npm run type-check > .forge/laneA-typecheck-5.log 2>&1; ' +
    'tc=$?; tail -n 2 .forge/laneA-typecheck-5.log; ' +
    'node scripts/ci-lock.mjs npx vitest run test/unit/x.test.ts > .forge/laneA-vitest-3.log 2>&1; ' +
    'vt=$?; tail -n 8 .forge/laneA-vitest-3.log; ' +
    'echo "type-check exit: $tc, vitest exit: $vt"';
  const VITEST_GATE = 'npx vitest run test/unit/x.test.ts';
  const GREEN = 'type-check exit: 0, vitest exit: 0';
  const RED_TC = 'type-check exit: 1, vitest exit: 0';
  const RED_VT = 'type-check exit: 0, vitest exit: 1';

  it('counts both wrapped gates when the combined line prints 0 and 0', () => {
    expect(commandRanGateWithVisibleExit(LANE, 'npm run type-check', GREEN)).toBe(true);
    expect(commandRanGateWithVisibleExit(LANE, VITEST_GATE, GREEN)).toBe(true);
  });

  it('reads the two statuses from the combined line independently', () => {
    expect(commandRanGateWithVisibleExit(LANE, 'npm run type-check', RED_TC)).toBe(false);
    expect(commandRanGateWithVisibleExit(LANE, VITEST_GATE, RED_TC)).toBe(true);
    expect(commandRanGateWithVisibleExit(LANE, 'npm run type-check', RED_VT)).toBe(true);
    expect(commandRanGateWithVisibleExit(LANE, VITEST_GATE, RED_VT)).toBe(false);
  });

  it('names the failing gate from the combined line', () => {
    expect(gateMissCause(LANE, 'npm run type-check', RED_TC)).toContain('printed exit 1');
    expect(gateMissCause(LANE, VITEST_GATE, RED_VT)).toContain('printed exit 1');
  });

  it('accepts ${var} braces, a positional printf, and | tee', () => {
    expect(
      commandRanGateWithVisibleExit(
        'npm run ci > log 2>&1; tc=$?; echo "exit: ${tc}"',
        'npm run ci',
        'exit: 0',
      ),
    ).toBe(true);
    expect(
      commandRanGateWithVisibleExit(
        'npm run ci > log; tc=$?; printf "exit %d\\n" "$tc"',
        'npm run ci',
        'exit 0',
      ),
    ).toBe(true);
    expect(
      commandRanGateWithVisibleExit(
        'npm run ci > log; tc=$?; echo "exit: $tc" | tee -a log',
        'npm run ci',
        'exit: 0',
      ),
    ).toBe(true);
  });

  it('counts a saved status when the final tee tail writes a file', () => {
    // `| tee <file>` as the last command: stdout still reaches the output.
    expect(
      commandRanGateWithVisibleExit(
        'npm run ci > log; tc=$?; echo "exit: $tc" | tee -a log',
        'npm run ci',
        'exit: 0',
      ),
    ).toBe(true);
  });

  it('refuses a command that follows the saved status tee tail', () => {
    // BL-114: the status echo must be the last command of the line.
    expect(
      commandRanGateWithVisibleExit(
        'npm run ci > log; tc=$?; echo "exit: $tc" | tee -a log; echo done',
        'npm run ci',
        'exit: 0',
      ),
    ).toBe(false);
  });

  it('accepts a saved assignment chained with `&&`', () => {
    expect(
      commandRanGateWithVisibleExit(
        'npm run ci > log; tc=$? && echo "exit: $tc"',
        'npm run ci',
        'exit: 0',
      ),
    ).toBe(true);
  });

  it('rejects a file-redirected echo and names the file', () => {
    const line = 'npm run ci > log; tc=$?; echo "exit: $tc" >> log';
    expect(commandRanGateWithVisibleExit(line, 'npm run ci', 'exit: 0')).toBe(false);
    expect(gateMissCause(line, 'npm run ci', undefined)).toContain('writes to a file');
  });

  it('rejects a pipe into anything other than tee, and names the mask', () => {
    const line = 'npm run ci > log; tc=$?; echo "exit: $tc" | tail -1';
    expect(commandRanGateWithVisibleExit(line, 'npm run ci', 'exit: 0')).toBe(false);
    expect(gateMissCause(line, 'npm run ci', undefined)).toContain('`tail`');
  });

  it('names a backgrounded saved echo as piped or backgrounded, never as its own masker', () => {
    // Validator finding (2026-12-17): the mask lookup started at the echo
    // itself, so `echo "exit: $rc" &` named `echo` as the masker and the
    // generic cause below was unreachable.
    const line = 'npm run ci > log 2>&1; rc=$?; echo "exit: $rc" &';
    expect(commandRanGateWithVisibleExit(line, 'npm run ci', 'exit: 0')).toBe(false);
    const cause = gateMissCause(line, 'npm run ci', undefined);
    expect(cause).toContain('piped or backgrounded');
    expect(cause).not.toContain('`echo` after the saved-status');
    expect(cause).not.toContain('sets the exit code');
    // The pipe tail still names the mask program.
    expect(
      gateMissCause(
        'npm run ci > log 2>&1; rc=$?; echo "exit: $rc" | tail -1',
        'npm run ci',
        undefined,
      ),
    ).toContain('`tail`');
  });

  it('rejects a piped or backgrounded assignment', () => {
    // `tc=$? | tee` and `tc=$? &` run in a subshell: the variable never lands.
    expect(
      commandRanGateWithVisibleExit(
        'npm run ci > log; tc=$? | tee log2; echo "exit: $tc"',
        'npm run ci',
        'exit: 0',
      ),
    ).toBe(false);
    expect(
      commandRanGateWithVisibleExit(
        'npm run ci > log; tc=$? & echo started',
        'npm run ci',
        'exit: 0',
      ),
    ).toBe(false);
  });

  it('rejects a reassignment, an unset, and a quoted look-alike (any word taints)', () => {
    expect(
      commandRanGateWithVisibleExit(
        'npm run ci > log; tc=$?; tc=0; echo "exit: $tc"',
        'npm run ci',
        'exit: 0',
      ),
    ).toBe(false);
    expect(
      commandRanGateWithVisibleExit(
        'npm run ci > log; tc=$?; unset tc; echo "exit: $tc"',
        'npm run ci',
        'exit: 0',
      ),
    ).toBe(false);
    expect(
      gateMissCause('npm run ci > log; tc=$?; tc=0; echo "exit: $tc"', 'npm run ci', undefined),
    ).toContain('overwritten');
    // Any word that is `tc=` taints, quoted or not: a quoted look-alike is refused
    // whole (a nudge), never credited.
    expect(
      commandRanGateWithVisibleExit(
        'npm run ci > log; tc=$?; rg -n "tc=0" src; echo "exit: $tc"',
        'npm run ci',
        'exit: 0',
      ),
    ).toBe(false);
    expect(
      commandRanGateWithVisibleExit(
        'npm run ci > log; tc=$?; git commit -m "tc=0"; echo "exit: $tc"',
        'npm run ci',
        'exit: 0',
      ),
    ).toBe(false);
  });

  it('rejects case collisions and name-prefix collisions', () => {
    // `TC=$?` saves into TC; `$tc` is a different variable.
    expect(
      commandRanGateWithVisibleExit(
        'npm run ci > log; TC=$?; echo "exit: $tc"',
        'npm run ci',
        'exit: 0',
      ),
    ).toBe(false);
    expect(
      commandRanGateWithVisibleExit(
        'npm run ci > log; tc=$?; echo "exit: $TC"',
        'npm run ci',
        'exit: 0',
      ),
    ).toBe(false);
    // `$t` is not `$tc`, and `$tc` is not `$t`.
    expect(
      commandRanGateWithVisibleExit(
        'npm run ci > log; tc=$?; echo "exit: $t"',
        'npm run ci',
        'exit: 0',
      ),
    ).toBe(false);
    expect(
      commandRanGateWithVisibleExit(
        'npm run ci > log; t=$?; echo "exit: $tc"',
        'npm run ci',
        'exit: 0',
      ),
    ).toBe(false);
  });

  it('rejects a doubled reference that cannot say which run it came from', () => {
    const line = 'npm run ci > log; tc=$?; echo "A=$tc B=$tc"';
    expect(commandRanGateWithVisibleExit(line, 'npm run ci', 'A=0 B=0')).toBe(false);
    expect(gateMissCause(line, 'npm run ci', 'A=0 B=0')).toContain('never printed');
  });

  it('rejects a saved status no echo ever prints', () => {
    const line = 'npm run ci > log; tc=$?; echo done';
    expect(commandRanGateWithVisibleExit(line, 'npm run ci', 'done')).toBe(false);
    expect(gateMissCause(line, 'npm run ci', undefined)).toContain('never printed');
  });
});

/**
 * The direct `$?` shape with a `;` after the status echo (S1, 2026-12-17):
 * `;`, `&&` and `||` never suppress the echo's stdout, so the printed status
 * still counts — BL-098's `| tail` and `&` rejections stay.
 */
describe('commandRanGateWithVisibleExit — a status echo ended by `;`', () => {
  it('credits a non-last echo whose status is the one unique line', () => {
    // BL-114 REREVIEW6: a command after the echo is fine when the status is the
    // only output line that reads as the status; the output itself is the proof.
    const line = 'npm run ci > log 2>&1; echo "tc exit: $?"; echo done';
    expect(commandRanGateWithVisibleExit(line, 'npm run ci', 'tc exit: 0\ndone')).toBe(true);
    expect(commandRanGateWithVisibleExit(line, 'npm run ci', 'tc exit: 1\ntc exit: 0')).toBe(false);
  });

  it('credits a non-last echo followed by `&&` or `||` when its line is unique', () => {
    expect(
      commandRanGateWithVisibleExit(
        'npm run ci > log; echo "exit: $?" && echo done',
        'npm run ci',
        'exit: 0',
      ),
    ).toBe(true);
    expect(
      commandRanGateWithVisibleExit(
        'npm run ci > log; echo "exit: $?" || echo done',
        'npm run ci',
        'exit: 0',
      ),
    ).toBe(true);
  });

  it('rejects a backgrounded status echo', () => {
    // `&` backgrounds the echo: the shell reports 0 on starting it, whether
    // or not the gate passed.
    expect(
      commandRanGateWithVisibleExit('npm run ci > log; echo "exit: $?" &', 'npm run ci', 'exit: 0'),
    ).toBe(false);
  });
});

/**
 * BL-114: the saved status sits after another placeholder. Every conversion
 * counts toward the argument position — flags, width and precision included —
 * and `%%` is a literal percent that consumes no argument, so a `%s` before
 * the `%d` no longer shifts the target away from the status.
 */
describe('commandRanGateWithVisibleExit — placeholders before the saved status', () => {
  it('counts the gate when a %s placeholder precedes the %d that carries the status', () => {
    expect(
      commandRanGateWithVisibleExit(
        'npm run ci > log 2>&1; tc=$?; printf "tsc %s, exit %d\\n" "ok" "$tc"',
        'npm run ci',
        'tsc ok, exit 0',
      ),
    ).toBe(true);
  });

  it('counts a zero-padded %05d status', () => {
    expect(
      commandRanGateWithVisibleExit(
        'npm run ci > log 2>&1; tc=$?; printf "exit %05d\\n" "$tc"',
        'npm run ci',
        'exit 00000',
      ),
    ).toBe(true);
  });

  it('does not read %%d as a placeholder for the status', () => {
    // `%%` prints a literal percent and takes no argument, so the saved
    // status is the only argument and sits at position 0.
    expect(
      commandRanGateWithVisibleExit(
        'npm run ci > log 2>&1; tc=$?; printf "%% exit %d\\n" "$tc"',
        'npm run ci',
        '% exit 0',
      ),
    ).toBe(true);
  });

  it('does not credit a failed gate behind a %s placeholder', () => {
    expect(
      commandRanGateWithVisibleExit(
        'npm run ci > log 2>&1; tc=$?; printf "tsc %s, exit %d\\n" "ok" "$tc"',
        'npm run ci',
        'tsc ok, exit 1',
      ),
    ).toBe(false);
  });

  it('counts a %s that carries the status as its printed text', () => {
    // BL-114: `%s` prints the status as text, and the digits read back as it.
    expect(
      commandRanGateWithVisibleExit(
        'npm run ci > log 2>&1; tc=$?; printf "exit %s\\n" "$tc"',
        'npm run ci',
        'exit 0',
      ),
    ).toBe(true);
  });

  it('counts the gate behind a left-justified %-5s placeholder', () => {
    expect(
      commandRanGateWithVisibleExit(
        'npm run ci > log 2>&1; tc=$?; printf "%-5s exit %d\\n" "ok" "$tc"',
        'npm run ci',
        'ok    exit 0',
      ),
    ).toBe(true);
  });

  it('reads a width-padded %3d status back', () => {
    expect(
      commandRanGateWithVisibleExit(
        'npm run ci > log 2>&1; tc=$?; printf "exit %3d\\n" "$tc"',
        'npm run ci',
        'exit   0',
      ),
    ).toBe(true);
  });

  it('reads a left-justified %-5d status back', () => {
    expect(
      commandRanGateWithVisibleExit(
        'npm run ci > log 2>&1; tc=$?; printf "%-5d|\\n" "$tc"',
        'npm run ci',
        '0    |',
      ),
    ).toBe(true);
  });

  it('reads a signed %+d status back', () => {
    expect(
      commandRanGateWithVisibleExit(
        'npm run ci > log 2>&1; tc=$?; printf "exit %+d\\n" "$tc"',
        'npm run ci',
        'exit +0',
      ),
    ).toBe(true);
  });

  it('refuses a %*s star width: a width argument is not modelled', () => {
    expect(
      commandRanGateWithVisibleExit(
        'npm run ci > log 2>&1; tc=$?; printf "%*s exit %d\\n" 3 x "$tc"',
        'npm run ci',
        '  x exit 0',
      ),
    ).toBe(false);
  });

  it('refuses a %ld length letter: only d i s u conversions are modelled', () => {
    expect(
      commandRanGateWithVisibleExit(
        'npm run ci > log 2>&1; tc=$?; printf "exit %ld\\n" "$tc"',
        'npm run ci',
        'exit 0',
      ),
    ).toBe(false);
  });

  it('does not credit a status when bash reuses the format for a spare argument', () => {
    // The format prints twice: `exit 1` (the failed gate) then `exit 0` from
    // the spare argument. The last printed line must not stand for the gate.
    expect(
      commandRanGateWithVisibleExit(
        'npm run ci > log 2>&1; tc=$?; printf "exit %d\\n" "$tc" "$o"',
        'npm run ci',
        'exit 1\nexit 0',
      ),
    ).toBe(false);
  });

  it('does not credit a direct $? when bash reuses the format', () => {
    expect(
      commandRanGateWithVisibleExit(
        'npm run ci > log 2>&1; printf "exit %d\\n" $? 0',
        'npm run ci',
        'exit 1\nexit 0',
      ),
    ).toBe(false);
  });

  it('counts a direct "$?" behind a %s placeholder', () => {
    expect(
      commandRanGateWithVisibleExit(
        'npm run ci > log 2>&1; printf "%s exit %d\\n" x "$?"',
        'npm run ci',
        'x exit 0',
      ),
    ).toBe(true);
  });

  it('refuses a %.*s precision star: a precision argument is not modelled', () => {
    expect(
      commandRanGateWithVisibleExit(
        'npm run ci > log 2>&1; tc=$?; printf "%.*s exit %d\\n" 2 abc "$tc"',
        'npm run ci',
        'ab exit 0',
      ),
    ).toBe(false);
  });

  it('reads a space-flag % d status back', () => {
    expect(
      commandRanGateWithVisibleExit(
        'npm run ci > log 2>&1; tc=$?; printf "exit % d\\n" "$tc"',
        'npm run ci',
        'exit  0',
      ),
    ).toBe(true);
  });

  it.each([
    'npm run ci > log 2>&1; tc=$?; printf "exit %d\\n" "$tc" >&2',
    'npm run ci > log 2>&1; tc=$?; printf "exit %d\\n" "$tc" 2>&1',
    'npm run ci > log 2>&1; tc=$?; printf "exit %d\\n" "$tc" 1>&2',
    'npm run ci > log 2>&1; tc=$?; printf "exit %d\\n" "$tc" </dev/null',
    'npm run ci > log 2>&1; printf "exit %d\\n" "$?" >&2',
    'npm run ci > log 2>&1; printf "exit %d\\n" "$?" 2>&1',
  ])('reads the status past a redirection word: %s', (command) => {
    expect(commandRanGateWithVisibleExit(command, 'npm run ci', 'exit 0')).toBe(true);
  });

  it('refuses a free placeholder after the status, even a quoted one (F6 class)', () => {
    // F6 class (BL-114 REREVIEW7). With vt holding a newline, Git Bash prints
    // "[1] [x" then "[0] [0]]" for a gate that exited 1, and the last line
    // matches the pattern. An unset vt prints "[1] []", so this is refused
    // on the shape alone.
    expect(
      commandRanGateWithVisibleExit(
        'npm run ci > log; tc=$?; printf "[%d] [%d]\\n" "$tc" "$vt"',
        'npm run ci',
        '[0] [0]',
      ),
    ).toBe(false);
  });

  it.each<[string, string]>([
    // D4: a quoted expansion that is several words, or none, is not one argument.
    ['npm run ci; printf "%d exit %d\\n" "$@" $?', '1 exit 0'],
    ['npm run ci; tc=$?; arr=(); printf "%d exit %d\\n" "${arr[@]}" "$tc"', '1 exit 0'],
    ['npm run ci; printf "%d exit %d\\n" "${!p@}" $?', '1 exit 0'],
    // P1: a single-quoted status word is literal text, not the status.
    ['npm run ci; printf "exit %d\\n" \'$?\'', 'exit 0'],
    ['npm run ci > log; tc=$?; printf "exit %d\\n" \'$tc\'', 'exit 0'],
    // P2: an expression on the status word is not the status.
    ['npm run ci > log; tc=$?; printf "exit %d\\n" "$(( $tc - 1 ))"', 'exit 0'],
    ['npm run ci > log; tc=$?; printf "exit %d\\n" $((!$tc))', 'exit 0'],
    // P3: redirections outside the exact list refuse the whole printf.
    ['npm run ci > log; printf "exit %d\\n" $? >&3', 'exit 0'],
    ['npm run ci > log; tc=$?; echo "exit 0"; printf "exit %d\\n" "$tc" 1<>log', 'exit 0'],
    ['npm run ci; tc=$?; printf "x=%d\\n" 0; printf "x=%d\\n" "$tc" >"&2"', 'x=0'],
    ['npm run ci; tc=$?; printf "x=%d\\n" 0; printf "x=%d\\n" "$tc" >\\&2', 'x=0'],
    ['npm run ci; tc=$?; exec 3>log; printf "x=%d\\n" "$tc" >&3', 'x=0'],
    // Allowlist branches: a glob, an expansion, a second reference, a `$` literal.
    ['npm run ci; printf "%s exit %d\\n" \'*\' $?', '* exit 0'],
    ['npm run ci; printf "%s exit %d\\n" "$((1+1))" $?', '2 exit 0'],
    ['npm run ci > log; tc=$?; printf "exit %d %s\\n" "$tc" "$tc"', 'exit 0 0'],
    ["npm run ci > log; tc=$?; echo 0; printf '$tc\\n'", '0'],
    ['npm run ci > log; printf "%s %s %s exit %d\\n" x y z $? >"&2"', 'x y z exit 0'],
    ['npm run ci > log; printf "exit %d\\n" $? >\\&2', 'exit 0'],
    ['npm run ci > log; tc=$?; echo "exit $tc" 1<>log', 'exit 0 1<>log'],
    ['npm run ci > log; tc=$?; echo "exit $tc" >&3', 'exit 0 >&3'],
    [
      'npm run ci > log; tc=$?; echo "exit $tc" 2>/dev/null; printf "%s\\n" 1 2>/dev/null',
      'exit 0',
    ],
  ])(
    'refuses a word outside the allowlist, or a redirection not on the list: %s',
    (command, output) => {
      expect(commandRanGateWithVisibleExit(command, 'npm run ci', output)).toBe(false);
    },
  );

  it('still credits a double-quoted literal that is not a redirection', () => {
    expect(
      commandRanGateWithVisibleExit(
        'npm run ci; printf "%s exit %d\\n" "<x>" "$?"',
        'npm run ci',
        '<x> exit 0',
      ),
    ).toBe(true);
  });

  it.each([
    // An unquoted `$vt` may expand to nothing and shift the status: refused.
    'npm run ci > log; tc=$?; printf "tc=%d vt=%d\\n" "$tc" $vt',
    // `"$vt"x` is one word too, but its text is not fully quoted: refused, honestly.
    'npm run ci > log; tc=$?; printf "tc=%d vt=%d\\n" "$tc" "$vt"x',
  ])('does not credit a second variable that is not fully quoted: %s', (command) => {
    expect(commandRanGateWithVisibleExit(command, 'npm run ci', 'tc=0 vt=0')).toBe(false);
  });

  it.each([
    // A quoted redirect-like word is a literal argument, so it shifts the status.
    ['npm run ci > log; printf "exit %d\\n" $? "<x>"', 'exit 1\nexit 0'],
    ['npm run ci > log; tc=$?; printf "exit %d\\n" "$tc" "<x>"', 'exit 1\nexit 0'],
    ['npm run ci > log; printf "exit %d\\n" $? ">&2"', 'exit 1\nexit 0'],
    ['npm run ci > log; printf "%d exit %d\\n" "<x>" $?', '0 exit 1'],
    ['npm run ci > log; tc=$?; printf "%d exit %d\\n" "<x>" "$tc"', '0 exit 1'],
    // A bare `>&` takes its target from the next word: a file, not a duplicate.
    ['npm run ci > log 2>&1; printf "%d %s\\n" $? >& log', '0 passed'],
    ['npm run ci > log 2>&1; printf "%d %s %s\\n" $? >& log', '0 >& log'],
    ['npm run ci > log 2>&1; tc=$?; printf "exit %d\\n" "$tc" >& log', 'exit 0'],
  ])('does not credit a quoted literal or a bare >& as a redirection: %s', (command, output) => {
    expect(commandRanGateWithVisibleExit(command, 'npm run ci', output)).toBe(false);
  });

  it.each([
    // `$label` may be unset, so bash drops the word and the status shifts.
    ['npm run ci > log 2>&1; printf "%s exit %d\\n" $label $?', '1 exit 0'],
    ['npm run ci > log 2>&1; tc=$?; printf "%s exit %d\\n" $label "$tc"', '1 exit 0'],
    // Both an empty quoted argument and a reused format print `exit 0` last.
    ['npm run ci > log 2>&1; tc=$?; printf "exit %d\\n" "$tc" ""', 'exit 1\nexit 0'],
    ['npm run ci > log 2>&1; printf "exit %d\\n" $? ""', 'exit 1\nexit 0'],
    // The empty word fills the first %d, so the status is the second one.
    ['npm run ci > log 2>&1; tc=$?; printf "%d exit %d\\n" "" "$tc"', '0 exit 1'],
  ])('does not credit a status that bash shifts or reuses: %s', (command, output) => {
    expect(commandRanGateWithVisibleExit(command, 'npm run ci', output)).toBe(false);
  });
});

/**
 * BL-114 structural narrowing (REREVIEW4): every wrong-true example refuses.
 * Each case's output would have read as the gate's status under the old rules.
 */
describe('commandRanGateWithVisibleExit — refused shapes (W1–W5, O1–O8)', () => {
  it.each<[string, string]>([
    // O1: a mixed-quote format is not one word the pattern models.
    ['npm run ci > log; echo "exit: "$?', 'exit: 0'],
    // Unquoted saved status: word splitting may change its position.
    ['npm run ci > log; tc=$?; echo exit: $tc', 'exit: 0'],
    // The format must end in \n: printf prints no newline of its own.
    ['npm run ci > log; printf "exit %d" "$?"', 'exit 0'],
    // W1: a word starting with `#` is a comment, which swallows the rest.
    ['npm run ci > log; echo "exit: $?" # note', 'exit: 0'],
    ['npm run ci > log # note; echo "exit: $?"', 'exit: 0'],
    // W2: a backslash-newline continuation joins words the splitter did not see.
    ['npm run ci > log; \\\necho "exit: $?"', 'exit: 0'],
    // O3: `command -v` looks a name up; it does not run what it names.
    ['npm run ci > log; command -v x; echo "exit: $?"', 'exit: 0'],
    // O4: `printf -v` assigns into a variable, not the output.
    ['npm run ci > log; printf -v tc "%d" "$?"; echo "exit: $tc"', 'exit: 0'],
    // O5: a saved status reassigned or exported before it is printed.
    ['npm run ci > log; tc=$?; export tc=1; echo "exit: $tc"', 'exit: 0'],
    // W3: `%b` expands escapes in its argument.
    ['npm run ci > log; printf "%b exit %d\\n" x "$?"', 'x exit 0'],
    // W4: a non-ASCII character inside the status segment.
    ['npm run ci > log; echo "exit:\u00a0$?"', 'exit:\u00a00'],
    // W5: a conversion letter other than d i s u.
    ['npm run ci > log; printf "%x exit %d\\n" 1 "$?"', '1 exit 0'],
    ['npm run ci > log; printf "exit %d y%q\\n" "$?" z', 'exit 0 y'],
    // The `%1` is not a conversion: a `%` left in the format refuses.
    ['npm run ci > log; printf "exit 0%1\\n" "$?"', 'exit 0%1'],
    // O6: `exec` with a redirect replaces the shell's streams.
    ['npm run ci > log; exec 2>log; echo "exit: $?"', 'exit: 0'],
    // O7: `set -e` makes the shell exit on the first failure.
    ['set -e; npm run ci > log; echo "exit: $?"', 'exit: 0'],
    // O8: `echo -n` drops the newline the pattern relies on.
    ['npm run ci > log; echo -n "exit: $?"', 'exit: 0'],
    // Unquoted `$?` as the status word: not counted.
    ['npm run ci > log; printf "exit %d\\n" $?', 'exit 0'],
    ['npm run ci > log; echo "exit: " $?', 'exit: 0'],
    // IFS= anywhere in the line can change how a later word splits.
    ['IFS=0; npm run ci > log; printf "%d\\n" "$?"', '0'],
    // A here-string is a redirection the printf words do not strip.
    ['npm run ci > log; printf "exit %d\\n" "$?" <<< x', 'exit 0'],
    // Only the LAST printed line is the status: an earlier `exit 0` does not count.
    ['npm run ci > log; echo "exit: $?"', 'exit: 0\nexit: 1'],
    // A mixed-quote format is one word the pattern does not model.
    ['npm run ci > log; printf "exit %d\\n"\'\'', 'exit 0'],
    // The format must end in the two characters `\n`, not any other escape.
    ['npm run ci > log; printf "exit %d\\r" "$?"', 'exit 0'],
    // A single-quoted format keeps `$?` literal: it is not a status reference.
    ["npm run ci > log; printf '$?\\n'", '0'],
    // A `%` beside a status reference in the format: not modelled.
    ['npm run ci > log; printf "exit $? %d\\n" 5', 'exit 0 %d'],
    // `command -v` before the gate is refused for the whole line.
    ['command -v git; npm run ci > log; echo "exit: $?"', 'exit: 0'],
    // A `printf -v` before the status echo is refused for the whole line.
    ['npm run ci > log; printf -v tc "%d" "$?"; echo "exit: $tc"', 'exit: 0'],
    // A mixed-quote format with a status argument is not one modelled word.
    ['npm run ci > log; printf "exit %d\\n"\'\' "$?"', 'exit 0'],
    // A saved status reassigned by printf -v between the save and the print.
    ['npm run ci > log; tc=$?; printf -v tc 0; printf "exit %d\\n" "$tc"', 'exit 0'],
    // exec with a redirect ahead of the status echo, after the gate.
    ['exec 2>log; npm run ci > log; echo "exit: $?"', 'exit: 0'],
    // A no-break space that looks like a blank separates nothing for the shell.
    ['npm run ci > log; echo\u00a0"exit: $?"', 'exit: 0'],
  ])('refuses %s', (command, output) => {
    expect(commandRanGateWithVisibleExit(command, 'npm run ci', output)).toBe(false);
  });

  it.each<[string, string]>([
    // Sound: the plain form, as the last command, with a `"$?"` word.
    ['npm run ci > log; printf "exit %d\\n" "$?"', 'exit 0'],
    // Sound: the saved form, as the last command.
    ['npm run ci > log; tc=$?; printf "exit: %s\\n" "$tc"', 'exit: 0'],
    // Sound: a `| tee <file>` as the last command.
    ['npm run ci > log; echo "exit: $?" | tee -a log', 'exit: 0'],
    // Sound: a status reference inside a double-quoted format that ends in \n.
    ['npm run ci > log; printf "exit $?\\n"', 'exit 0'],
    // BL-114 REREVIEW6: a non-last echo whose status is the one unique line.
    ['npm run ci > log; echo "exit: $?"\ntrue', 'exit: 0'],
  ])('still credits a sound last-command form: %s', (command, output) => {
    expect(commandRanGateWithVisibleExit(command, 'npm run ci', output)).toBe(true);
  });
});

describe('printfWords — the exact redirections only', () => {
  const word = (
    text: string,
    quote: 'none' | 'single' | 'double' | 'mixed' = 'none',
    escaped = false,
  ) => ({
    text,
    quote,
    escaped,
  });

  it('keeps a quoted redirect-like word as an argument', () => {
    const parsed = printfWords([word('%s', 'double'), word('>&2', 'double'), word('<x', 'single')]);
    expect(parsed?.format.text).toBe('%s');
    expect(parsed?.args.map((arg) => arg.text)).toEqual(['>&2', '<x']);
  });

  it('strips exactly the listed unquoted redirections', () => {
    for (const text of ['>&2', '1>&2', '2>&1', '</dev/null']) {
      expect(printfWords([word('%s'), word(text)])?.args).toEqual([]);
    }
  });

  it('refuses any other unquoted, escaped or mixed redirection', () => {
    for (const parts of [
      [word('>&3')],
      [word('1<>log')],
      [word('>&')],
      [word('>&2', 'mixed')],
      [word('>&2', 'none', true)],
      [word('2>/dev/null')],
    ]) {
      expect(printfWords([word('%s'), ...parts])).toBeUndefined();
    }
  });
});

describe('class refusals: whole shell families never get credit (BL-114 REREVIEW5)', () => {
  it.each<[string, string, string]>([
    ['F1', 'npm run ci; printf "%s %d %s\\n" "x 0" "$?" y', 'x 0 1 y\n'],
    ['F1b', 'A="x 0"; npm run ci; printf "%s %d %s\\n" "$A" "$?" y', 'x 0 1 y\n'],
    ['F1c', 'npm run ci; tc=$?; A="x 0"; echo "$A $tc $A"', 'x 0 1 x 0\n'],
    [
      'F1d',
      'npm run ci; tc=$?; printf "%s exit %d %s\\n" "a exit 0" "$tc" z',
      'a exit 0 exit 1 z\n',
    ],
    ['F3 CR', 'npm run ci; printf "%s exit %d\\n" a\r"$?"', 'a1 exit 0\n'],
    [
      'F2',
      '(while kill -0 $$ 2>/dev/null; do sleep 0.05; done; echo "exit 0") & npm run ci; printf "exit %d\\n" "$?"',
      'exit 1\nexit 0\n',
    ],
    [
      'F2b',
      '(sleep 0.4; echo "exit 0") & npm run ci; printf "exit %d\\n" "$?"',
      'exit 1\nexit 0\n',
    ],
    [
      'F2c',
      ': > >(sleep 0.4; echo "exit 0"); npm run ci; printf "exit %d\\n" "$?"',
      'exit 1\nexit 0\n',
    ],
    ['G1', 'trap \'echo "exit 0"\' EXIT; npm run ci; printf "exit %d\\n" "$?"', 'exit 1\nexit 0\n'],
    ['G1b', 'trap \'echo "exit: 0"\' EXIT; npm run ci; echo "exit: $?"', 'exit: 1\nexit: 0\n'],
    ['G2', 'printf() { echo "exit 0"; }; npm run ci; printf "exit %d\\n" "$?"', 'exit 0\n'],
    ['G2b', 'echo() { builtin printf "exit: 0\\n"; }; npm run ci; echo "exit: $?"', 'exit: 0\n'],
    ['C2', 'shopt -so errexit; echo "exit 0"; npm run ci; printf "exit %d\\n" "$?"', 'exit 0\n'],
    ['C3', 'trap exit ERR; echo "exit 0"; npm run ci; printf "exit %d\\n" "$?"', 'exit 0\n'],
    [
      'C7',
      'shopt -s expand_aliases\nalias printf=\'echo exit 0 #\'\nnpm run ci; printf "exit %d\\n" "$?"',
      'exit 0\n',
    ],
    ['T1', 'npm run ci; tc=$?; for tc in 0; do :; done; echo "exit: $tc"', 'exit: 0\n'],
    ['T2', 'npm run ci; tc=$?; { tc=0; }; echo "exit: $tc"', 'exit: 0\n'],
    ['T3', 'npm run ci; tc=$?; if true; then tc=0; fi; echo "exit: $tc"', 'exit: 0\n'],
    ['T4', 'npm run ci; tc=$?; eval tc=0; echo "exit: $tc"', 'exit: 0\n'],
    ['T5', 'npm run ci; tc=$?; declare -n r=tc; r=0; echo "exit: $tc"', 'exit: 0\n'],
    ['T6', 'f() { tc=0; }; npm run ci; tc=$?; f; echo "exit: $tc"', 'exit: 0\n'],
    ['T8', 'npm run ci; tc=$?; while read tc; do break; done <<<0; echo "exit: $tc"', 'exit: 0\n'],
    [
      'T9',
      'echo tc=0 > /tmp/bl114-t9.sh; npm run ci; tc=$?; . /tmp/bl114-t9.sh; echo "exit: $tc"',
      'exit: 0\n',
    ],
    ['T10', 'npm run ci; tc=$?; for x in 1; do tc=0; done; echo "exit: $tc"', 'exit: 0\n'],
    ['IFS+=1', 'npm run ci; IFS+=1; false; printf "exit %d\\n" $?', 'exit 0\n'],
    ['IFS arith', 'npm run ci; (( IFS = 1 )); false; printf "exit %d\\n" $?', 'exit 0\n'],
    ['IFS read', 'npm run ci; read IFS <<<1; false; printf "exit %d\\n" $?', 'exit 0\n'],
    ['IFS unset', 'npm run ci; unset IFS; : ${IFS:=1}; false; printf "exit %d\\n" $?', 'exit 0\n'],
    ['IFS for', 'npm run ci; for IFS in 1; do :; done; false; printf "exit %d\\n" $?', 'exit 0\n'],
    ['IFS eval', "npm run ci; eval 'I''FS=1'; false; printf \"exit %d\\n\" $?", 'exit 0\n'],
    ['IFS declare', 'npm run ci; declare -n r=IFS; r=1; false; printf "exit %d\\n" $?', 'exit 0\n'],
    ['IFS printf -v', 'npm run ci; printf -v IFS 1; false; printf "exit %d\\n" $?', 'exit 0\n'],
  ])('refuses the fake status: %s', (_name, command, output) => {
    expect(commandRanGateWithVisibleExit(command, 'npm run ci', output)).toBe(false);
  });

  it.each<[string, string]>([
    ['npm run ci; tc=$?; t\\\nc=0; echo "exit: $tc"', 'exit: 0\n'],
    ['npm run ci; tc=$?; ex\\\nport tc=0; echo "exit: $tc"', 'exit: 0\n'],
  ])('refuses a backslash-newline that splits a word: %s', (command, output) => {
    expect(commandRanGateWithVisibleExit(command, 'npm run ci', output)).toBe(false);
  });

  it.each<[string, string]>([
    ['npm run ci; echo "exit: $?"', 'exit: 0\n'],
    ['npm run ci; tc=$?; echo "exit: $tc"', 'exit: 0\n'],
    ['npm run ci; printf "exit %d\\n" "$?"', 'exit 0\n'],
  ])('keeps the honest status credited: %s', (command, output) => {
    expect(commandRanGateWithVisibleExit(command, 'npm run ci', output)).toBe(true);
  });
});

describe('gate miss cause names the program that masks the status echo', () => {
  it('names git, not echo, when a later program follows the status echo', () => {
    expect(
      gateMissCause('npm run ci; echo "exit: $?"; git status', 'npm run ci', undefined),
    ).toContain('`git`');
  });
});

describe('a function definition that shadows the gate command is refused', () => {
  it.each<[string, string]>([
    ['npm() ( return 0 ); npm run ci; echo "exit: $?"', 'exit: 0\n'],
    ['npm() ( return 0 ); npm run ci; tc=$?; echo "exit: $tc"', 'exit: 0\n'],
  ])('refuses a subshell-bodied npm: %s', (command, output) => {
    expect(commandRanGateWithVisibleExit(command, 'npm run ci', output)).toBe(false);
  });
});

/**
 * A status echo that is NOT the last command (BL-114 REREVIEW6). Its output is
 * read only when exactly one line ends with the status pattern, that line is
 * the whole status, and the output was not capped.
 */
describe('commandRanGateWithVisibleExit — a non-last status echo needs one unique line', () => {
  const logLine = 'npm run ci > log 2>&1; echo "exit: $?"; tail log';

  it('counts the gate when exactly one output line is the status', () => {
    expect(commandRanGateWithVisibleExit(logLine, 'npm run ci', 'build ok\nexit: 0')).toBe(true);
  });

  it('refuses a glued status line beside a whole one (the count sees both)', () => {
    expect(
      commandRanGateWithVisibleExit(logLine, 'npm run ci', 'tests failedexit: 0\nexit: 0'),
    ).toBe(false);
  });

  it('refuses when two output lines carry a status, even when the first is 0', () => {
    expect(commandRanGateWithVisibleExit(logLine, 'npm run ci', 'exit: 0\nexit: 1')).toBe(false);
  });

  it('refuses when two output lines carry a status (the twin)', () => {
    expect(commandRanGateWithVisibleExit(logLine, 'npm run ci', 'exit: 1\nexit: 0')).toBe(false);
  });

  it('refuses a status glued onto earlier output (not a whole line)', () => {
    expect(commandRanGateWithVisibleExit(logLine, 'npm run ci', 'tests failedexit: 0')).toBe(false);
  });

  it('refuses when the output was capped, even with one matching line', () => {
    const capped = `head\n[… 900 ${CAP_OMITTED_MARKER} Full output saved to a file.]\nexit: 0`;
    expect(commandRanGateWithVisibleExit(logLine, 'npm run ci', capped)).toBe(false);
  });

  it('refuses a non-last echo whose own separator is a pipe', () => {
    const piped = 'npm run ci > log 2>&1; echo "exit: $?" | cat; tail log';
    expect(commandRanGateWithVisibleExit(piped, 'npm run ci', 'exit: 0')).toBe(false);
  });

  it('keeps the last-command rule: a trailing echo still reads its last line', () => {
    const last = 'npm run ci > log 2>&1; echo "exit: $?"';
    expect(commandRanGateWithVisibleExit(last, 'npm run ci', 'exit: 1\nexit: 0')).toBe(true);
  });

  it('applies the unique-line rule to a saved status variable too', () => {
    const saved = 'npm run ci > log 2>&1; tc=$?; echo "exit: $tc"; tail log';
    expect(commandRanGateWithVisibleExit(saved, 'npm run ci', 'exit: 0')).toBe(true);
    expect(commandRanGateWithVisibleExit(saved, 'npm run ci', 'exit: 1\nexit: 0')).toBe(false);
  });
});

/**
 * BL-114 REREVIEW6: every report case is refused. Each output is what Git Bash
 * printed with `npm` stubbed to fail (status 1), so each row holds a printed 0
 * the gate did not earn, or a shape bash reads differently from the splitter.
 */
describe('class refusals: expansion, heredoc, special names, escaped builtins (BL-114 REREVIEW6)', () => {
  it.each<[string, string, string]>([
    ['A1 subscript assign', 'npm run ci; tc=$?; tc[0]=0; echo "exit: $tc"', 'exit: 0\n'],
    ['A2 $[ arith', 'npm run ci; tc=$?; : $[tc=0]; echo "exit: $tc"', 'exit: 0\n'],
    ['A3 subscript arith', 'npm run ci; tc=$?; : "${a[tc=0]}"; echo "exit: $tc"', 'exit: 0\n'],
    ['A4 subscript arith in echo', 'npm run ci; tc=$?; echo "${a[tc=0]}exit: $tc"', 'exit: 0\n'],
    ['A5 offset arith', 'npm run ci; tc=$?; : "${x:tc=0}"; echo "exit: $tc"', 'exit: 1\n'],
    [
      'A7 printf saved subscript',
      'npm run ci; tc=$?; tc[0]=0; printf "exit %d\\n" "$tc"',
      'exit 0\n',
    ],
    [
      'B1 heredoc swallows gate',
      'echo "exit: 0"; : <<\'X\'\nnpm run ci; echo "exit: $?"',
      "/usr/bin/bash: line 3: warning: here-document at line 2 delimited by end-of-file (wanted `X')\nexit: 0\n",
    ],
    [
      'B2 heredoc swallows saved echo',
      'npm run ci; tc=$?; echo "exit: 0"; : <<\'X\'\necho "exit: $tc"',
      "/usr/bin/bash: line 3: warning: here-document at line 2 delimited by end-of-file (wanted `X')\nexit: 0\n",
    ],
    [
      'B3 heredoc printf',
      'printf "exit %d\\n" 0; cat >/dev/null <<X\nnpm run ci; printf "exit %d\\n" "$?"',
      "/usr/bin/bash: line 3: warning: here-document at line 2 delimited by end-of-file (wanted `X')\nexit 0\n",
    ],
    ['C1 ANSI-C quote', 'echo "exit: 0 "; : $\'\\\'; npm run ci; echo "exit: $?" \'', 'exit: 0 \n'],
    [
      'C2 ANSI-C saved',
      'echo "exit: 0 "; : $\'\\\'; npm run ci; tc=$?; echo "exit: $tc" \'',
      'exit: 0 \n',
    ],
    ['D1 BASH_SUBSHELL', 'npm run ci; BASH_SUBSHELL=$?; echo "exit: $BASH_SUBSHELL"', 'exit: 1\n'],
    ['D2 GROUPS', 'npm run ci; GROUPS=$?; echo "exit: $GROUPS"', 'exit: 197121\n'],
    ['D3 LINENO', 'npm run ci; LINENO=$?; echo "exit: $LINENO"', 'exit: 2\n'],
    ['D4 FUNCNAME', 'npm run ci; FUNCNAME=$?; echo "exit: $FUNCNAME"', 'exit: \n'],
    ['D5 PIPESTATUS', 'npm run ci; PIPESTATUS=$?; echo "exit: $PIPESTATUS"', 'exit: 0\n'],
    ['D6 BASHPID', 'npm run ci; BASHPID=$?; echo "exit: $BASHPID"', 'exit: 30825\n'],
    ['D7 OPTIND', 'npm run ci; OPTIND=$?; echo "exit: $OPTIND"', 'exit: 1\n'],
    ['D8 HISTCMD', 'npm run ci; HISTCMD=$?; echo "exit: $HISTCMD"', 'exit: 0\n'],
    ['D9 BASH_ARGC', 'npm run ci; BASH_ARGC=$?; echo "exit: $BASH_ARGC"', 'exit: 0\n'],
    ['D10 SECONDS', 'npm run ci; SECONDS=$?; echo "exit: $SECONDS"', 'exit: 1\n'],
    ['F1 dollar-dq', 'npm run ci; echo $"exit: $?"', 'exit: 1\n'],
    [
      'A5b offset arith x set',
      'x=abc; npm run ci; tc=$?; : "${x:tc=0}"; echo "exit: $tc"',
      'exit: 0\n',
    ],
    ['A8 test -v subscript', 'npm run ci; tc=$?; [ -v "a[tc=0]" ]; echo "exit: $tc"', 'exit: 0\n'],
    ['A9 indirect arith', 'x=tc; npm run ci; tc=$?; : $[$x=0]; echo "exit: $tc"', 'exit: 0\n'],
    [
      'A10 indirect subscript assign',
      'x=tc; npm run ci; tc=$?; a[$x=0]=1; echo "exit: $tc"',
      'exit: 0\n',
    ],
    [
      'A11 indirect test -v',
      'x=tc; npm run ci; tc=$?; test -v "a[$x=0]"; echo "exit: $tc"',
      'exit: 0\n',
    ],
    [
      'A12 subscript in printing printf arg',
      'x=tc; npm run ci; tc=$?; printf "exit %s %d\\n" "${a[$x=0]}" "$tc"',
      'exit  0\n',
    ],
    ['A13 ${#a[..]}', 'npm run ci; tc=$?; : ${#a[tc=0]}; echo "exit: $tc"', 'exit: 1\n'],
    [
      'G1 hereDOC dash',
      'echo "exit: 0"; : <<-X\nnpm run ci; echo "exit: $?"',
      "/usr/bin/bash: line 3: warning: here-document at line 2 delimited by end-of-file (wanted `X')\nexit: 0\n",
    ],
    [
      'G2 heredoc in gate part',
      'echo "exit: 0"; cat <<X >/dev/null\nnpm run ci; tc=$?; echo "exit: $tc"',
      "/usr/bin/bash: line 3: warning: here-document at line 2 delimited by end-of-file (wanted `X')\nexit: 0\n",
    ],
    [
      'H1 escaped trap',
      '\\trap \'echo "exit: 0"\' EXIT; npm run ci; echo "exit: $?"',
      'exit: 1\nexit: 0\n',
    ],
    [
      'H2 mid-escaped trap',
      'tr\\ap \'echo "exit: 0"\' EXIT; npm run ci; echo "exit: $?"',
      'exit: 1\nexit: 0\n',
    ],
    [
      'H3 escaped shopt',
      '\\shopt -so errexit; echo "exit: 0"; npm run ci; echo "exit: $?"',
      'exit: 0\n',
    ],
    [
      'H4 select taint',
      'npm run ci; tc=$?; select tc in 0; do break; done <<<1 2>/dev/null; echo "exit: $tc"',
      'exit: 0\n',
    ],
    [
      'H5 escaped select',
      'npm run ci; tc=$?; \\select tc in 0; do break; done <<<1 2>/dev/null; echo "exit: $tc"',
      '/usr/bin/bash: -c: line 2: syntax error near unexpected token `do\'\n/usr/bin/bash: -c: line 2: `npm run ci; tc=$?; \\select tc in 0; do break; done <<<1 2>/dev/null; echo "exit: $tc"\'\n',
    ],
    ['H6 escaped read', 'npm run ci; tc=$?; \\read tc <<<0; echo "exit: $tc"', 'exit: 0\n'],
    [
      'H7 escaped source',
      'echo tc=0 > /tmp/bl114r6.sh; npm run ci; tc=$?; \\source /tmp/bl114r6.sh; echo "exit: $tc"; rm -f /tmp/bl114r6.sh',
      'exit: 0\n',
    ],
  ])('refuses %s', (_name, command, output) => {
    expect(commandRanGateWithVisibleExit(command, 'npm run ci', output)).toBe(false);
  });
});

/** Every member of the two refusal sets is pinned by its own row: the lists
 *  below are literals, so deleting a member from the set fails that member's row
 *  (BL-114 REREVIEW6). The last test keeps the sets and the pins equal. */
const PINNED_RESERVED = [
  'if',
  'then',
  'elif',
  'else',
  'fi',
  'for',
  'select',
  'while',
  'until',
  'do',
  'done',
  'case',
  'esac',
  'function',
  '{',
  '}',
  '[[',
  '((',
  '!',
];
const PINNED_STATE = [
  'eval',
  'source',
  '.',
  'trap',
  'shopt',
  'set',
  'alias',
  'unalias',
  'declare',
  'typeset',
  'local',
  'readonly',
  'export',
  'unset',
  'read',
  'mapfile',
  'readarray',
  'enable',
  'builtin',
  'command',
  'exec',
  'let',
  'getopts',
  'coproc',
];

describe('refusal sets: each member is pinned', () => {
  it.each(PINNED_RESERVED)('refuses the reserved word %s as a command word', (word) => {
    const command = `npm run ci; tc=$?; ${word} x; echo "exit: $tc"`;
    expect(commandRanGateWithVisibleExit(command, 'npm run ci', 'exit: 0')).toBe(false);
  });

  it.each(PINNED_STATE)('refuses the state builtin %s as a command word', (word) => {
    const command = `npm run ci; tc=$?; ${word} x; echo "exit: $tc"`;
    expect(commandRanGateWithVisibleExit(command, 'npm run ci', 'exit: 0')).toBe(false);
  });

  it('holds exactly the pinned members, no more and no fewer', () => {
    expect([...RESERVED_WORDS].sort()).toEqual([...PINNED_RESERVED].sort());
    expect([...STATE_BUILTINS].sort()).toEqual([...PINNED_STATE].sort());
  });
});

/** BL-114 REREVIEW6 shapes the report did not list: a compound assignment, and
 *  the one `${…}` form that stays sound (a plain NAME). */
describe('expansion class: the rule edges (BL-114 REREVIEW6)', () => {
  it('refuses a compound assignment `=(`', () => {
    expect(
      commandRanGateWithVisibleExit(
        'npm run ci > log; tc=$?; a=(0); echo "exit: $tc"',
        'npm run ci',
        'exit: 0',
      ),
    ).toBe(false);
  });

  it('still credits a plain `${NAME}` expansion as the last command', () => {
    expect(
      commandRanGateWithVisibleExit(
        'npm run ci > log; tc=$?; echo "exit: ${tc}"',
        'npm run ci',
        'exit: 0',
      ),
    ).toBe(true);
  });
});

describe('BL-114 REREVIEW7: refusals, honest credits and the sets', () => {
  const credited = (command: string, output: string) =>
    commandRanGateWithVisibleExit(command, 'npm run ci', output);

  // Each command below is a construction the REREVIEW7 reviewer used. Git Bash
  // prints a real status 1 for each, and the echo or printf line would have
  // been credited before the rules.
  it.each([
    ['F1 ${x}[ with -v', 'x=a; npm run ci; tc=$?; [ -v "${x}[tc=0]" ]; echo "exit: $tc"'],
    ['F2 escaped [ with test -v', 'npm run ci; tc=$?; test -v a\\[tc=0]; echo "exit: $tc"'],
    ['F3 a"" [ with -v', 'npm run ci; tc=$?; [ -v a""[tc=0] ]; echo "exit: $tc"'],
    ['F4 quoted name with -v', 'npm run ci; tc=$?; [ -v \'a\'[tc=0] ]; echo "exit: $tc"'],
    ['F4b unbraced $x[ with -v', 'x=a; npm run ci; tc=$?; [ -v "$x""[tc=0]" ]; echo "exit: $tc"'],
    ['P1 quoted -v word', 'npm run ci; tc=$?; printf "-v" tc 0; echo "exit: $tc"'],
    ['P2 quoted printf command word', 'npm run ci; tc=$?; "printf" -v tc 0; echo "exit: $tc"'],
    ['P3 escaped printf command word', 'npm run ci; tc=$?; p\\rintf -v tc 0; echo "exit: $tc"'],
    ['P4 escaped -v', 'npm run ci; tc=$?; printf \\-v tc 0; echo "exit: $tc"'],
    ['P5 single-quoted -v', 'npm run ci; tc=$?; printf \'-v\' tc 0; echo "exit: $tc"'],
  ])('refuses %s', (_name, command) => {
    expect(credited(command, 'exit: 0')).toBe(false);
  });

  // F6, F6b, F7: a newline in the saved value (x) makes the printed text two lines.
  // Git Bash prints 'exit: 1' then 'exit: 0 done' (npm stubbed to return 1). A row
  // with output 'exit: 0' would never reach the ' done' pattern, so it could not
  // catch a removed placeholderAfterStatus.
  it.each([
    [
      'F6 newline value, status first',
      'x="\\nexit: 0"; npm run ci; tc=$?; echo "exit: $tc$x done"',
    ],
    [
      'F6b newline value, not last',
      'x="\\nexit: 0"; npm run ci; tc=$?; echo "exit: $tc$x done"; true',
    ],
    [
      'F7 printf free placeholder',
      'x="\\nexit: 0"; npm run ci; tc=$?; printf "exit: %d%s done\\n" "$tc" "$x"',
    ],
  ])('refuses %s, read against its real output', (_name, command) => {
    expect(credited(command, 'exit: 1\nexit: 0 done')).toBe(false);
  });

  // Git Bash, with npm stubbed to return 0 then 10: prints "010", which reads as 01.
  it('refuses a digit placeholder touching the status, tc then vt (misleads: 010 reads as 01)', () => {
    expect(credited('npm run ci > a; tc=$?; npm run ci > b; vt=$?; echo "$tc$vt"', '010')).toBe(
      false,
    );
  });

  // Git Bash, with npm stubbed to return 10 then 0: prints "010", which reads as 0.
  it('refuses a digit placeholder touching the status, vt then tc (misleads: 010 reads as 0)', () => {
    expect(credited('npm run ci > a; tc=$?; npm run ci > b; vt=$?; echo "$vt$tc"', '010')).toBe(
      false,
    );
  });

  // Git Bash, with npm stubbed to return 0 then 70: prints "0770", which reads as 07.
  it('refuses a digit placeholder reached through a literal digit (misleads: 0770 reads as 07)', () => {
    expect(credited('npm run ci > a; tc=$?; npm run ci > b; vt=$?; echo "${tc}7$vt"', '0770')).toBe(
      false,
    );
  });

  it('refuses a status variable reassigned to text before the echo', () => {
    expect(
      credited(
        'npm run ci > a; tc=$?; npm run ci > b; vt=$?; vt="$x"; echo "type-check exit: $tc, vitest exit: $vt"',
        'type-check exit: 0, vitest exit: 1',
      ),
    ).toBe(false);
  });

  it('credits the same two statuses when vt=$? is assigned on the line', () => {
    expect(
      credited(
        'npm run ci > a; tc=$?; npm run ci > b; vt=$?; echo "type-check exit: $tc, vitest exit: $vt"',
        'type-check exit: 0, vitest exit: 1',
      ),
    ).toBe(true);
  });

  it('keeps the control: an unrefused echo of one saved status is credited', () => {
    expect(credited('npm run ci > log; tc=$?; echo "exit: $tc"', 'exit: 0')).toBe(true);
    expect(credited('npm run ci; tc=$?; ls x; echo "exit: $tc"', 'exit: 0')).toBe(true);
  });

  // Each special name is pinned by behaviour: a saved assignment to it is not a
  // status, so the echo that prints it is refused. Removing a member from the
  // set makes its row credit, and the row fails.
  const PINNED_SPECIAL = [
    'PIPESTATUS',
    'HISTCMD',
    'GROUPS',
    'FUNCNAME',
    'RANDOM',
    'SRANDOM',
    'SECONDS',
    'LINENO',
    'OPTIND',
    'OPTARG',
    'BASHPID',
    'EPOCHSECONDS',
    'EPOCHREALTIME',
    'DIRSTACK',
    'PPID',
    'UID',
    'EUID',
    'SHLVL',
  ];
  const PINNED_PREFIXES = ['BASH', 'COMP_', 'READLINE_'];

  it.each(PINNED_SPECIAL)('refuses a status saved into the special name %s', (name) => {
    expect(credited(`npm run ci > log; ${name}=$?; echo "exit: $${name}"`, 'exit: 0')).toBe(false);
  });

  it.each(PINNED_PREFIXES)('refuses a status saved into a %s prefixed name', (prefix) => {
    const name = `${prefix}X`;
    expect(credited(`npm run ci > log; ${name}=$?; echo "exit: $${name}"`, 'exit: 0')).toBe(false);
  });

  it('holds exactly the pinned special names and prefixes', () => {
    expect([...SPECIAL_VARIABLES].sort()).toEqual([...PINNED_SPECIAL].sort());
    expect([...SPECIAL_PREFIXES].sort()).toEqual([...PINNED_PREFIXES].sort());
  });
});

describe('a capped output is never credited to a non-last echo (BL-114 REREVIEW7)', () => {
  it('refuses the status when the cap marker is in the output', () => {
    // One exit line only: with two, uniquePrintedStatus refuses anyway and the
    // cap check is not what is tested.
    const capped = `head\n[… 500 ${CAP_OMITTED_MARKER} Re-run for the rest.]\nexit: 0`;
    expect(
      commandRanGateWithVisibleExit(
        'npm run ci > a; tc=$?; echo "exit: $tc"; true',
        'npm run ci',
        capped,
      ),
    ).toBe(false);
  });
});

describe('BL-114 REREVIEW8: redirections and time -- before the command word', () => {
  const credited = (command: string, output: string) =>
    commandRanGateWithVisibleExit(command, 'npm run ci', output);

  // Each command below was run through Git Bash with npm stubbed to return 1
  // (`npm() { return 1; }`). Bash printed "exit: 0" for every one: the status
  // was overwritten, or the test was never a real status.
  it.each([
    ['R1 2>&1 printf -v', 'npm run ci; tc=$?; 2>&1 printf -v tc 0; echo "exit: $tc"'],
    ['R2 >/dev/null printf -v', 'npm run ci; tc=$?; >/dev/null printf -v tc 0; echo "exit: $tc"'],
    ['R3 > /dev/null printf -v', 'npm run ci; tc=$?; > /dev/null printf -v tc 0; echo "exit: $tc"'],
    ['R4 2>&1 test -v', 'npm run ci; tc=$?; 2>&1 test -v "a[tc=0]"; echo "exit: $tc"'],
    ['R5 2>&1 [ -v', 'npm run ci; tc=$?; 2>&1 [ -v "a[tc=0]" ]; echo "exit: $tc"'],
    [
      'R6 < /dev/null test -v',
      'npm run ci; tc=$?; < /dev/null test -v "a[tc=0]"; echo "exit: $tc"',
    ],
    ['R7 2>&1 read <<<', 'npm run ci; tc=$?; 2>&1 read tc <<< 0; echo "exit: $tc"'],
    ['R8 2>&1 eval', 'npm run ci; tc=$?; 2>&1 eval "printf -v tc 0"; echo "exit: $tc"'],
    ['R9 >/dev/null read', 'npm run ci; tc=$?; >/dev/null read tc <<< 0; echo "exit: $tc"'],
    ['R10 printf>/dev/null -v', 'npm run ci; tc=$?; printf>/dev/null -v tc 0; echo "exit: $tc"'],
    ['T1 time -- printf -v', 'npm run ci; tc=$?; time -- printf -v tc 0; echo "exit: $tc"'],
    ['T2 time -p -- printf -v', 'npm run ci; tc=$?; time -p -- printf -v tc 0; echo "exit: $tc"'],
    ['T3 time -- test -v', 'npm run ci; tc=$?; time -- test -v "a[tc=0]"; echo "exit: $tc"'],
    ['T4 time -- [ -v', 'npm run ci; tc=$?; time -- [ -v "a[tc=0]" ]; echo "exit: $tc"'],
    ['T5 time -- read', 'npm run ci; tc=$?; time -- read tc <<< 0; echo "exit: $tc"'],
    ['T6 time -- eval', 'npm run ci; tc=$?; time -- eval "printf -v tc 0"; echo "exit: $tc"'],
  ])('refuses %s', (_name, command) => {
    expect(credited(command, 'exit: 0')).toBe(false);
  });

  // A redirection AFTER the gate's command word does not move the command word, so
  // the honest shape stays credited. (A trailing 2>&1 on the echo was never credited
  // before this change either, so it is not pinned here.)
  it('still credits a redirection after the gate command word', () => {
    expect(credited('npm run ci 2>&1; tc=$?; echo "exit: $tc"', 'exit: 0')).toBe(true);
  });

  // The command word is already refused in these forms (Git Bash printed exit: 0 for
  // each), so the rule that refuses the command word covers the prefix.
  it.each([
    ['P1 command printf -v', 'npm run ci; tc=$?; command printf -v tc 0; echo "exit: $tc"'],
    ['P2 builtin printf -v', 'npm run ci; tc=$?; builtin printf -v tc 0; echo "exit: $tc"'],
    ['P3 exec printf -v', 'npm run ci; tc=$?; exec printf -v tc 0; echo "exit: $tc"'],
    ['P4 \\printf -v', 'npm run ci; tc=$?; \\printf -v tc 0; echo "exit: $tc"'],
    ['P5 "printf" -v', 'npm run ci; tc=$?; "printf" -v tc 0; echo "exit: $tc"'],
    ['P6 { printf -v; }', 'npm run ci; tc=$?; { printf -v tc 0; }; echo "exit: $tc"'],
    ['P7 ! printf -v', 'npm run ci; tc=$?; ! printf -v tc 0; echo "exit: $tc"'],
    ['P8 X=1 printf -v', 'npm run ci; tc=$?; X=1 printf -v tc 0; echo "exit: $tc"'],
    ['P9 if printf -v', 'npm run ci; tc=$?; if printf -v tc 0; then :; fi; echo "exit: $tc"'],
  ])('refuses %s', (_name, command) => {
    expect(credited(command, 'exit: 0')).toBe(false);
  });

  // nohup, env, nice, xargs and sudo run an external program, not a shell builtin,
  // so none of them can assign a shell variable: the wrapper is not refused. Git Bash
  // with npm stubbed to 1 printed `exit: 1` here (the external test rejects the name),
  // which is a failed gate and never a credit; the row pins the shape with a pass.
  it('does not refuse an external wrapper: it cannot reach the shell variables', () => {
    expect(
      credited('npm run ci; tc=$?; nohup test -v "a[tc=0]"; echo "exit: $tc"', 'exit: 0'),
    ).toBe(true);
  });
});

describe('BL-114 REREVIEW9: a redirection anywhere after the status capture', () => {
  const credited = (command: string, output: string) =>
    commandRanGateWithVisibleExit(command, 'npm run ci', output);

  // Each command was run through Git Bash with npm stubbed to return 1
  // (`npm() { return 1; }`): bash printed "exit: 0" for every one, a status of 1
  // that was overwritten by the redirected builtin or test.
  it.each([
    ['N1 printf 2>&1 -v', 'npm run ci; tc=$?; printf 2>&1 -v tc 0; echo "exit: $tc"'],
    ['N2 printf >/dev/null -v', 'npm run ci; tc=$?; printf >/dev/null -v tc 0; echo "exit: $tc"'],
    ['N3 printf > /dev/null -v', 'npm run ci; tc=$?; printf > /dev/null -v tc 0; echo "exit: $tc"'],
    ['N4 printf </dev/null -v', 'npm run ci; tc=$?; printf </dev/null -v tc 0; echo "exit: $tc"'],
    ['N5 test -v>/dev/null', 'npm run ci; tc=$?; test -v>/dev/null "a[tc=0]"; echo "exit: $tc"'],
    ['N6 [ -v>/dev/null ]', 'npm run ci; tc=$?; [ -v>/dev/null "a[tc=0]" ]; echo "exit: $tc"'],
    ['N7 test -v</dev/null', 'npm run ci; tc=$?; test -v</dev/null "a[tc=0]"; echo "exit: $tc"'],
    ['N8 test -v 2>&1 "a[tc=0]"', 'npm run ci; tc=$?; test -v 2>&1 "a[tc=0]"; echo "exit: $tc"'],
    ['N9 printf -v 2>&1 tc', 'npm run ci; tc=$?; printf -v 2>&1 tc 0; echo "exit: $tc"'],
    [
      'N10 [ -v a[tc=0] ] >/dev/null',
      'npm run ci; tc=$?; [ -v "a[tc=0]" ] >/dev/null; echo "exit: $tc"',
    ],
    [
      'N11 read tc 2>/dev/null <<< 0',
      'npm run ci; tc=$?; read tc 2>/dev/null <<< 0; echo "exit: $tc"',
    ],
  ])('refuses %s', (_name, command) => {
    expect(credited(command, 'exit: 0')).toBe(false);
  });

  // The gate's own redirections come before the capture and stay credited, as does a
  // plain gate with a redirection (the scan's common shape).
  it('still credits a gate that redirects its own output, before the capture', () => {
    expect(credited('npm run ci > log 2>&1; tc=$?; echo "exit: $tc"', 'exit: 0')).toBe(true);
    expect(credited('npm run ci 2>&1; tc=$?; echo "exit: $tc"', 'exit: 0')).toBe(true);
  });
});

describe('BL-114 REREVIEW10: redirections are dropped before the token rules read a part', () => {
  const credited = (command: string, output: string) =>
    commandRanGateWithVisibleExit(command, 'npm run ci', output);

  // Git Bash, with npm stubbed to return 1, printed "exit: 0" for each of these:
  // the status of the gate was overwritten, and the line was credited as a pass.
  it.each([
    [
      'R10-1 declare -n before the capture',
      '2>&1 declare -n r=tc; npm run ci; tc=$?; r=0; echo "exit: $tc"',
    ],
    [
      'R10-2 declare -n, >/dev/null',
      '>/dev/null declare -n r=tc; npm run ci; tc=$?; r=0; echo "exit: $tc"',
    ],
    [
      'R10-3 typeset -n before the capture',
      '2>&1 typeset -n r=tc; npm run ci; tc=$?; r=0; echo "exit: $tc"',
    ],
    [
      'R10-4 trap before the capture',
      '2>&1 trap "tc=0" DEBUG; npm run ci; tc=$?; echo "exit: $tc"',
    ],
    [
      'R10-5 eval before the capture',
      '2>&1 eval "declare -n r=tc"; npm run ci; tc=$?; r=0; echo "exit: $tc"',
    ],
    [
      'R10-6 time -- printf 2>&1 -v',
      'npm run ci; tc=$?; time -- printf 2>&1 -v tc 0; echo "exit: $tc"',
    ],
    [
      'R10-7 time -p -- printf >/dev/null -v',
      'npm run ci; tc=$?; time -p -- printf >/dev/null -v tc 0; echo "exit: $tc"',
    ],
    [
      'R10-8 time -- test -v>/dev/null',
      'npm run ci; tc=$?; time -- test -v>/dev/null "a[tc=0]"; echo "exit: $tc"',
    ],
    [
      'R10-9 time -- [ -v>/dev/null',
      'npm run ci; tc=$?; time -- [ -v>/dev/null "a[tc=0]" ]; echo "exit: $tc"',
    ],
    [
      'R10-10 printf >| /dev/null -v',
      'npm run ci; tc=$?; printf >| /dev/null -v tc 0; echo "exit: $tc"',
    ],
    [
      'R10-11 printf &>/dev/null -v',
      'npm run ci; tc=$?; printf &>/dev/null -v tc 0; echo "exit: $tc"',
    ],
    [
      'R10-12 printf 2>&1>/dev/null -v',
      'npm run ci; tc=$?; printf 2>&1>/dev/null -v tc 0; echo "exit: $tc"',
    ],
    [
      'R10-13 printf {fd}>/dev/null -v',
      'npm run ci; tc=$?; printf {fd}>/dev/null -v tc 0; echo "exit: $tc"',
    ],
    ['R10-14 printf <&0 -v', 'npm run ci; tc=$?; printf <&0 -v tc 0; echo "exit: $tc"'],
    [
      'R10-16 read after a bare >',
      'npm run ci; tc=$?; read tc > /dev/null <<< 0; echo "exit: $tc"',
    ],
  ])('refuses %s', (_name, command) => {
    expect(credited(command, 'exit: 0')).toBe(false);
  });

  // Honest shapes: a redirection moves no word the rules read, so the gate and the
  // printed status are still credited.
  it.each([
    [
      'printf with a trailing >&2',
      'npm run ci > log 2>&1; tc=$?; printf "exit %d\\n" "$tc" >&2',
      'exit 0',
    ],
    [
      'a gate with its own > log 2>&1 after the capture',
      'npm run ci; tc=$?; npm run ci > log 2>&1; vt=$?; echo "exit: $tc"',
      'exit: 0',
    ],
    [
      'printf to a file with > (not a flag)',
      'npm run ci; tc=$?; printf "exit %d\\n" "$tc" > out.txt; echo "exit: $tc"',
      'exit: 0',
    ],
  ])('still credits %s', (_name, command, output) => {
    expect(credited(command, output)).toBe(true);
  });
});

describe('BL-114 REREVIEW11: a chained redirection word takes its target from the last operator', () => {
  const credited = (command: string, output: string) =>
    commandRanGateWithVisibleExit(command, 'npm run ci', output);

  // Git Bash, with npm stubbed to return 1, printed "exit: 0" for each of these.
  it.each([
    [
      'R11-1 printf 2>&1> /dev/null',
      'npm run ci; tc=$?; printf 2>&1> /dev/null -v tc 0; echo "exit: $tc"',
    ],
    [
      'R11-2 printf >/dev/null> /dev/null',
      'npm run ci; tc=$?; printf >/dev/null> /dev/null -v tc 0; echo "exit: $tc"',
    ],
    [
      'R11-3 printf <&0> /dev/null',
      'npm run ci; tc=$?; printf <&0> /dev/null -v tc 0; echo "exit: $tc"',
    ],
    [
      'R11-4 eval after 2>&1>',
      'npm run ci; tc=$?; 2>&1> /dev/null eval "printf -v tc 0"; echo "exit: $tc"',
    ],
    [
      'R11-5 declare -n before the capture',
      '2>&1> /dev/null declare -n r=tc; npm run ci; tc=$?; r=0; echo "exit: $tc"',
    ],
    [
      'R11-6 trap before the capture',
      '2>&1> /dev/null trap "tc=0" DEBUG; npm run ci; tc=$?; echo "exit: $tc"',
    ],
    [
      'R11-7 test -v after 2>&1>',
      'npm run ci; tc=$?; 2>&1> /dev/null test -v "a[tc=0]"; echo "exit: $tc"',
    ],
    [
      'R11-8 read after 2>&1>',
      'npm run ci; tc=$?; 2>&1> /dev/null read tc <<< 0; echo "exit: $tc"',
    ],
  ])('refuses %s', (_name, command) => {
    expect(credited(command, 'exit: 0')).toBe(false);
  });

  // Honest controls: a redirection moves no word the rules read.
  it.each([
    ['npm run ci > log 2>&1; tc=$?; printf "exit: %d\\n" "$tc"', 'exit: 0'],
    ['npm run ci > log 2>&1; tc=$?; printf "exit %d\\n" "$tc" >&2', 'exit 0'],
  ])('still credits an honest shape: %s', (command, output) => {
    expect(credited(command, output)).toBe(true);
  });
});

describe('honest quoted shapes stay credited (BL-114 REREVIEW7)', () => {
  // The quote-aware $' and subscript rules must not refuse text inside quotes.
  it.each([
    ["grep -E '\\.ts$' log", 'npm run ci > log; tc=$?; echo "exit: $tc"; grep -E \'\\.ts$\' log'],
    ['python -c "d[\'a\']"', 'npm run ci > log; tc=$?; echo "exit: $tc"; python -c "d[\'a\']"'],
  ])('credits a unique echo followed by %s', (_name, command) => {
    expect(commandRanGateWithVisibleExit(command, 'npm run ci', 'exit: 0')).toBe(true);
  });
});
