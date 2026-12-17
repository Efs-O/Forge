/**
 * The registry a unit test injects where production runs `reg.exe`: the two
 * Windows `Path` keys, answered in the shape the real program prints. Captured
 * from `reg query <key> /v Path` on 2026-10-26 (see `windowsUserPath.test.ts`):
 * the key header, then four spaces + `Path` + the type + the value, and blank
 * lines after it. `undefined` stands in for reg.exe's non-zero exit, which is
 * what a registry that will not answer looks like to its caller.
 */
import type { WindowsUserPathDeps } from '../../src/cliAgents/windowsUserPath';

export const MACHINE_KEY = 'HKLM\\SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Environment';
export const USER_KEY = 'HKCU\\Environment';
const MACHINE_HEADER =
  'HKEY_LOCAL_MACHINE\\SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Environment';
const USER_HEADER = 'HKEY_CURRENT_USER\\Environment';

export interface RegReader {
  execFile: NonNullable<WindowsUserPathDeps['execFile']>;
  /** Every call taken, in order. The machine key is the one that decides: with
   *  no answer there the user key is never asked. */
  calls: Array<{ file: string; args: readonly string[] }>;
}

/** One key's `Path` line as reg.exe prints it. */
function regValue(header: string, value: string): string {
  return `${header}\r\n    Path    REG_EXPAND_SZ    ${value}\r\n\r\n`;
}

/** A reader for the two keys, recording what it was asked. */
export function fakeRegReader(machine: string | undefined, user: string | undefined): RegReader {
  const calls: Array<{ file: string; args: readonly string[] }> = [];
  const execFile = (file: string, args: readonly string[], _env: NodeJS.ProcessEnv) => {
    calls.push({ file, args });
    if (file !== 'reg' || args[0] !== 'query') return undefined;
    if (args[1] === MACHINE_KEY) {
      return machine === undefined ? undefined : regValue(MACHINE_HEADER, machine);
    }
    if (args[1] === USER_KEY) {
      return user === undefined ? undefined : regValue(USER_HEADER, user);
    }
    return undefined;
  };
  return { execFile, calls };
}
