import * as childProcess from 'child_process';
import type { SpawnSyncReturns } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  clearProgramLookups,
  findGitBash,
  PROGRAM_MISS_TTL_MS,
  whereProgram,
  type RunnerProbe,
} from '../../src/tools/execProgramResolver';

vi.mock('child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('child_process')>();
  return { ...actual, spawnSync: vi.fn() };
});

vi.mock('fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('fs')>();
  return { ...actual, existsSync: vi.fn(actual.existsSync) };
});

const spawnSync = vi.mocked(childProcess.spawnSync);
const existsSync = vi.mocked(fs.existsSync);

/** What `where.exe` prints: the matches, or nothing when the program is absent. */
function whereAnswers(stdout: string): void {
  const result: SpawnSyncReturns<string> = {
    pid: 0,
    output: [],
    stdout,
    stderr: '',
    status: 0,
    signal: null,
  };
  spawnSync.mockReturnValue(result);
}

beforeEach(() => {
  vi.useFakeTimers();
  spawnSync.mockReset();
  existsSync.mockReturnValue(true);
  clearProgramLookups();
});

afterEach(() => {
  vi.useRealTimers();
});

describe('whereProgram: PATH lookups are answered from memory', () => {
  it('a found program is looked up once per PATH value', () => {
    whereAnswers('C:\\tools\\node.exe\r\n');
    expect(whereProgram('node.exe', 'C:\\tools')).toEqual(['C:\\tools\\node.exe']);
    expect(whereProgram('node.exe', 'C:\\tools')).toEqual(['C:\\tools\\node.exe']);
    expect(spawnSync).toHaveBeenCalledTimes(1);
  });

  it('a changed PATH misses the cache and searches again', () => {
    whereAnswers('C:\\a\\node.exe\r\n');
    whereProgram('node.exe', 'C:\\a');
    whereAnswers('C:\\b\\node.exe\r\n');
    expect(whereProgram('node.exe', 'C:\\b')).toEqual(['C:\\b\\node.exe']);
    expect(spawnSync).toHaveBeenCalledTimes(2);
  });

  it('a miss is asked again once the miss TTL has lapsed, so a new install is found', () => {
    whereAnswers('');
    expect(whereProgram('git.exe', 'C:\\none')).toEqual([]);
    expect(whereProgram('git.exe', 'C:\\none')).toEqual([]);
    expect(spawnSync).toHaveBeenCalledTimes(1);

    vi.advanceTimersByTime(PROGRAM_MISS_TTL_MS - 1);
    whereProgram('git.exe', 'C:\\none');
    expect(spawnSync).toHaveBeenCalledTimes(1);

    vi.advanceTimersByTime(1);
    whereAnswers('C:\\new\\git.exe\r\n');
    expect(whereProgram('git.exe', 'C:\\none')).toEqual(['C:\\new\\git.exe']);
    expect(spawnSync).toHaveBeenCalledTimes(2);
  });

  it('a cached hit whose file is gone is searched again', () => {
    whereAnswers('C:\\a\\node.exe\r\n');
    expect(whereProgram('node.exe', 'C:\\a')).toEqual(['C:\\a\\node.exe']);

    existsSync.mockReturnValue(false);
    whereAnswers('C:\\b\\node.exe\r\n');
    expect(whereProgram('node.exe', 'C:\\a')).toEqual(['C:\\b\\node.exe']);
    expect(spawnSync).toHaveBeenCalledTimes(2);
  });

  it('a cached hit keeps only the paths that still exist, without a new spawn', () => {
    whereAnswers('C:\\a\\node.exe\r\nC:\\b\\node.exe\r\n');
    whereProgram('node.exe', 'C:\\a;C:\\b');

    existsSync.mockImplementation((candidate) => candidate !== 'C:\\a\\node.exe');
    expect(whereProgram('node.exe', 'C:\\a;C:\\b')).toEqual(['C:\\b\\node.exe']);
    expect(spawnSync).toHaveBeenCalledTimes(1);
  });

  it('INFO: diagnostics are not returned as paths', () => {
    whereAnswers('INFO: Could not find files for the given pattern(s).\r\n');
    expect(whereProgram('nope.exe', 'C:\\x')).toEqual([]);
  });
});

describe('findGitBash: the standard install folders come before any PATH search', () => {
  const env = { ProgramFiles: 'C:\\Program Files' } as NodeJS.ProcessEnv;
  const bash = path.win32.join('C:\\Program Files\\Git', 'bin', 'bash.exe');

  it('finds Git in Program Files without asking where.exe', () => {
    const which = vi.fn<RunnerProbe['which']>(() => []);
    const probe: RunnerProbe = { which, exists: (candidate) => candidate === bash };
    expect(findGitBash(probe, env)).toBe(bash);
    expect(which).not.toHaveBeenCalled();
  });

  it('falls back to the git.exe on PATH when the standard folders miss', () => {
    const scoop = 'D:\\scoop\\apps\\git\\current';
    const scoopBash = path.win32.join(scoop, 'bin', 'bash.exe');
    const which = vi.fn<RunnerProbe['which']>(() => [path.win32.join(scoop, 'cmd', 'git.exe')]);
    const probe: RunnerProbe = { which, exists: (candidate) => candidate === scoopBash };
    expect(findGitBash(probe, env)).toBe(scoopBash);
    expect(which).toHaveBeenCalledWith('git.exe');
  });

  it('returns undefined when neither the folders nor PATH have Git', () => {
    const probe: RunnerProbe = { which: () => [], exists: () => false };
    expect(findGitBash(probe, env)).toBeUndefined();
  });
});
