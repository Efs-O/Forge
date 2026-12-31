import { describe, expect, it, vi } from 'vitest';
import {
  commandLineNamesProfile,
  killPids,
  parsePsListing,
  parseWindowsListing,
  pidsForProfile,
  stopProfileProcesses,
  type ProcessRow,
} from '../../src/tools/browser/profileProcesses';

const DIR = 'C:\\Users\\me\\AppData\\Local\\Temp\\forge-browser-abc123';
const FLAG = `--user-data-dir=${DIR}`;

describe('parseWindowsListing', () => {
  it('reads the ConvertTo-Json array into pid and command-line rows', () => {
    const text = JSON.stringify([
      { ProcessId: 10, CommandLine: `chrome.exe ${FLAG}` },
      { ProcessId: 11, CommandLine: null },
    ]);
    expect(parseWindowsListing(text)).toEqual([
      { pid: 10, commandLine: `chrome.exe ${FLAG}` },
      { pid: 11, commandLine: '' },
    ]);
  });

  it('reads empty output as no processes', () => {
    expect(parseWindowsListing('')).toEqual([]);
    expect(parseWindowsListing('[]\n')).toEqual([]);
  });

  it('throws on output that is not JSON, and on the wrong shape', () => {
    expect(() => parseWindowsListing('not json')).toThrow(/not JSON/);
    expect(() => parseWindowsListing('{"ProcessId":"x"}')).toThrow(/unexpected shape/);
  });
});

describe('parsePsListing', () => {
  it('reads pid and the rest of the line as the command line', () => {
    const text = `  101 /usr/bin/chrome --user-data-dir=/tmp/forge-browser-x --flag\n\n  202 sleep 5\n`;
    expect(parsePsListing(text)).toEqual([
      { pid: 101, commandLine: '/usr/bin/chrome --user-data-dir=/tmp/forge-browser-x --flag' },
      { pid: 202, commandLine: 'sleep 5' },
    ]);
  });
});

describe('commandLineNamesProfile', () => {
  it('matches the unquoted flag, the quoted flag, and Node’s whole-argument quoting', () => {
    expect(commandLineNamesProfile(`chrome ${FLAG} --x`, DIR, true)).toBe(true);
    expect(commandLineNamesProfile(`chrome --user-data-dir="${DIR}" --x`, DIR, true)).toBe(true);
    expect(commandLineNamesProfile(`"--user-data-dir=${DIR}" --x`, DIR, true)).toBe(true);
  });

  it('matches a profile path that holds a space, under Node’s whole-argument quoting', () => {
    const spaced = 'C:\\Users\\efso office\\Temp\\forge-browser-s1';
    expect(commandLineNamesProfile(`"--user-data-dir=${spaced}" --x`, spaced, true)).toBe(true);
  });

  it('does not match a profile that only extends this one (same prefix, different value)', () => {
    expect(commandLineNamesProfile(`chrome ${FLAG}2 --x`, DIR, true)).toBe(false);
    expect(commandLineNamesProfile(`chrome ${FLAG}\\sub --x`, DIR, true)).toBe(false);
    expect(commandLineNamesProfile(`chrome --user-data-dir="${DIR}2"`, DIR, true)).toBe(false);
  });

  it('does not match the path when it is not the --user-data-dir value', () => {
    expect(commandLineNamesProfile(`node worker.js ${DIR}`, DIR, true)).toBe(false);
    expect(commandLineNamesProfile(`chrome --other=${DIR}`, DIR, true)).toBe(false);
    expect(commandLineNamesProfile(`chrome --xuser-data-dir=${DIR}`, DIR, true)).toBe(false);
  });

  it('compares Windows paths case-insensitively and POSIX paths exactly', () => {
    const upper = FLAG.toUpperCase();
    expect(commandLineNamesProfile(`chrome ${upper}`, DIR, true)).toBe(true);
    expect(commandLineNamesProfile(`chrome ${upper}`, DIR, false)).toBe(false);
  });

  it('treats regex characters in the profile path literally', () => {
    const dir = '/tmp/forge-browser-a.b+c';
    expect(commandLineNamesProfile(`x --user-data-dir=${dir}`, dir, false)).toBe(true);
    expect(commandLineNamesProfile(`x --user-data-dir=/tmp/forge-browser-aXb+c`, dir, false)).toBe(
      false,
    );
  });
});

describe('pidsForProfile', () => {
  it('returns only matching PIDs and never the excluded own PID', () => {
    const rows: ProcessRow[] = [
      { pid: 1, commandLine: `chrome ${FLAG}` },
      { pid: 2, commandLine: `chrome ${FLAG}2` },
      { pid: 3, commandLine: `chrome ${FLAG}` },
      { pid: 4, commandLine: 'unrelated' },
    ];
    expect(pidsForProfile(rows, DIR, 3, true)).toEqual([1]);
  });

  it('matches a Windows profile case-insensitively only when told to', () => {
    const rows: ProcessRow[] = [{ pid: 5, commandLine: `chrome ${FLAG.toUpperCase()}` }];
    expect(pidsForProfile(rows, DIR, 999, true)).toEqual([5]);
    expect(pidsForProfile(rows, DIR, 999, false)).toEqual([]);
  });
});

describe('killPids', () => {
  it('kills each given PID in order', () => {
    const kill = vi.fn();
    expect(killPids([10, 12], kill)).toBe(2);
    expect(kill.mock.calls.map((call) => call[0])).toEqual([10, 12]);
  });

  it('ignores a process that already exited (ESRCH)', () => {
    const kill = vi.fn(() => {
      throw Object.assign(new Error('kill ESRCH'), { code: 'ESRCH' });
    });
    expect(killPids([10], kill)).toBe(0);
  });

  it('surfaces another kill error with its PID, and still tries the rest', () => {
    const kill = vi.fn((pid: number) => {
      if (pid === 10) throw Object.assign(new Error('access denied'), { code: 'EPERM' });
    });
    expect(() => killPids([10, 11], kill)).toThrow(/could not stop browser processes.*pid 10/);
    expect(kill.mock.calls.map((call) => call[0])).toEqual([10, 11]);
  });
});

describe('stopProfileProcesses', () => {
  it('lets a listing failure through unchanged', async () => {
    const boom = new Error('powershell missing');
    await expect(stopProfileProcesses(DIR, async () => Promise.reject(boom))).rejects.toBe(boom);
  });

  it('returns 0 and kills nothing when the listing holds no process of this profile', async () => {
    await expect(
      stopProfileProcesses(DIR, async () => [{ pid: 1, commandLine: 'unrelated' }]),
    ).resolves.toBe(0);
  });

  it('never counts or kills its own process, even when its command line names the profile', async () => {
    await expect(
      stopProfileProcesses(DIR, async () => [{ pid: process.pid, commandLine: `x ${FLAG}` }]),
    ).resolves.toBe(0);
  });
});
