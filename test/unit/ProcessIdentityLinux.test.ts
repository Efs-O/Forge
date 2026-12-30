import { afterEach, describe, expect, it } from 'vitest';
import {
  lookupLinuxProcess,
  lookupProcessIdentity,
  sameProcessStartTime,
} from '../../src/backend/sdServerOwnerRecord';
import { stubPlatform } from '../support/platformStub';

// Injected /proc files: the test never reads a real /proc, so it runs on Windows.
function fakeProcFs(files: Record<string, string>, links: Record<string, string> = {}) {
  return {
    readText: async (file: string) => files[file],
    readLink: async (file: string) => links[file],
  };
}

// Field 22 (starttime) is index 19 of the fields after the comm field.
function statLine(comm: string, starttime: number): string {
  const rest = Array.from({ length: 30 }, (_, i) => String(i));
  rest[0] = 'S';
  rest[19] = String(starttime);
  return `1234 (${comm}) ${rest.join(' ')}`;
}

const BOOT_SECONDS = 1_800_000_000;
const procStat = `cpu  1 2 3\nbtime ${BOOT_SECONDS}\nprocesses 99\n`;

let restorePlatform: (() => void) | undefined;
function setPlatform(value: string): void {
  restorePlatform = stubPlatform(value);
}

afterEach(() => {
  restorePlatform?.();
  restorePlatform = undefined;
});

describe('lookupLinuxProcess', () => {
  it('reads the start time from field 22 with boot time and 100 ticks per second', async () => {
    const procFs = fakeProcFs(
      { '/proc/1234/stat': statLine('sd-server', 250_000), '/proc/stat': procStat },
      { '/proc/1234/exe': '/opt/sd/sd-server' },
    );
    const identity = await lookupLinuxProcess(1234, procFs);
    expect(identity).toEqual({
      executablePath: '/opt/sd/sd-server',
      createdAt: BOOT_SECONDS * 1000 + 250_000 * 10,
    });
  });

  it('splits the comm field after the LAST ")" when it holds spaces and parentheses', async () => {
    const procFs = fakeProcFs(
      { '/proc/1234/stat': statLine('my (weird) name', 4_000), '/proc/stat': procStat },
      { '/proc/1234/exe': '/x/sd' },
    );
    const identity = await lookupLinuxProcess(1234, procFs);
    expect(identity?.createdAt).toBe(BOOT_SECONDS * 1000 + 4_000 * 10);
  });

  it('returns undefined for a missing pid without reading /proc/stat', async () => {
    const procFs = fakeProcFs({ '/proc/stat': procStat }, { '/proc/1234/exe': '/x/sd' });
    expect(await lookupLinuxProcess(1234, procFs)).toBeUndefined();
  });

  it('returns undefined when the process exits between the stat and exe reads', async () => {
    const procFs = fakeProcFs({
      '/proc/1234/stat': statLine('sd', 10),
      '/proc/stat': procStat,
    });
    expect(await lookupLinuxProcess(1234, procFs)).toBeUndefined();
  });

  it('throws when /proc/stat has no btime line', async () => {
    const procFs = fakeProcFs(
      { '/proc/1234/stat': statLine('sd', 10), '/proc/stat': 'cpu 1 2 3\n' },
      { '/proc/1234/exe': '/x/sd' },
    );
    await expect(lookupLinuxProcess(1234, procFs)).rejects.toThrow(/no valid btime line/);
  });
});

describe('lookupProcessIdentity', () => {
  it('throws a clear error on darwin', async () => {
    setPlatform('darwin');
    await expect(lookupProcessIdentity(1234)).rejects.toThrow(
      /requires Windows \(Get-CimInstance\) or Linux \(\/proc\); darwin has neither/,
    );
  });
});

describe('sameProcessStartTime', () => {
  const START = 1_800_000_000_000;

  it('accepts a linux start time that btime drift moved by 1 s', () => {
    expect(sameProcessStartTime(START, START + 1_000, 'linux')).toBe(true);
    expect(sameProcessStartTime(START + 1_000, START, 'linux')).toBe(true);
  });

  it('rejects a linux start time 6 s apart', () => {
    expect(sameProcessStartTime(START, START + 6_000, 'linux')).toBe(false);
  });

  it('stays exact on win32, so a 1 ms difference is a different process', () => {
    expect(sameProcessStartTime(START, START + 1, 'win32')).toBe(false);
    expect(sameProcessStartTime(START, START, 'win32')).toBe(true);
  });
});
