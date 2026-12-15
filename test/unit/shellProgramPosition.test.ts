import { describe, expect, it } from 'vitest';
import { commandRanGateWithVisibleExit, gateMissCause } from '../../src/tools/shellProgramPosition';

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
      commandRanGateWithVisibleExit('npx vitest run > v.log 2>&1; echo $?', 'npx vitest run', '0'),
    ).toBe(true);
  });

  it('counts printf with %d and the status as a later argument', () => {
    expect(
      commandRanGateWithVisibleExit(
        "npm run ci > log; printf 'exit %d\\n' $?",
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
