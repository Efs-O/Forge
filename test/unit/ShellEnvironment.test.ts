/**
 * `shellEnvironment` tells each child how its call runs: the kill timer as
 * `FORGE_SHELL_TIMEOUT_MS` and a detached run as `FORGE_SHELL_BACKGROUND=1`.
 * The CI-hold wait reads both, so a key set on the wrong path would make a
 * hold either run detached or die at the shell's default timeout.
 */
import { describe, expect, it } from 'vitest';
import { shellEnvironment } from '../../src/tools/shellToolRun';
import { fakeRegReader, MACHINE_KEY, USER_KEY } from '../support/windowsRegistryFixture';

function environmentFor(extra: { timeoutMs?: number; background?: boolean }) {
  return shellEnvironment({
    env: { PATH: '/usr/bin' },
    platform: 'linux',
    gitBash: () => undefined,
    conversationId: 'conv-1',
    ...extra,
  });
}

describe('shellEnvironment: how the call runs', () => {
  it('a foreground call with a timeout names the timeout and no background flag', async () => {
    const env = await environmentFor({ timeoutMs: 600_000, background: false });
    expect(env['FORGE_SHELL_TIMEOUT_MS']).toBe('600000');
    expect(Object.prototype.hasOwnProperty.call(env, 'FORGE_SHELL_BACKGROUND')).toBe(false);
  });

  it('a background call with no timeout sets the background flag and no timeout', async () => {
    const env = await environmentFor({ background: true });
    expect(env['FORGE_SHELL_BACKGROUND']).toBe('1');
    expect(Object.prototype.hasOwnProperty.call(env, 'FORGE_SHELL_TIMEOUT_MS')).toBe(false);
  });

  it('drops the markers an outer Forge shell left in the inherited environment', async () => {
    const env = await shellEnvironment({
      env: { PATH: '/usr/bin', FORGE_SHELL_BACKGROUND: '1', FORGE_SHELL_TIMEOUT_MS: '5000' },
      platform: 'linux',
      gitBash: () => undefined,
      conversationId: 'conv-1',
      timeoutMs: 600_000,
      background: false,
    });
    expect(Object.prototype.hasOwnProperty.call(env, 'FORGE_SHELL_BACKGROUND')).toBe(false);
    expect(env['FORGE_SHELL_TIMEOUT_MS']).toBe('600000');
  });

  it('keeps the conversation id and the git prompt switch unchanged', async () => {
    const env = await environmentFor({ timeoutMs: 120_000, background: false });
    expect(env['FORGE_CONVERSATION_ID']).toBe('conv-1');
    expect(env['GIT_TERMINAL_PROMPT']).toBe('0');
  });
});

/**
 * The Windows PATH refresh (plan `2026-12-17-shell-child-fresh-windows-path`):
 * VS Code keeps the PATH it started with, so a CLI installed while it was open —
 * `agy.exe` into `%LOCALAPPDATA%\agy\bin`, three minutes after the window opened —
 * is missing from every shell child, and `where agy` answers nothing. The builder
 * reads the registry instead, but only for a call that handed it no `env` of its
 * own, and only on Windows. The reader is `test/support/windowsRegistryFixture`,
 * and `AGY_BIN` below is the folder the laptop's installer wrote to the user `Path`.
 */
const AGY_BIN = 'C:\\Users\\x\\AppData\\Local\\agy\\bin';

/**
 * Runs `body` with `process.env` swapped for `base`. The builder reads the host
 * block when the caller hands it no `env`, and a test needs the stale Windows
 * spelling — the one `process.env` really carries — to be the block it sees. The
 * body is awaited inside the swap so the registry read runs against `base` too.
 */
async function withHostEnv<T>(base: NodeJS.ProcessEnv, body: () => Promise<T>): Promise<T> {
  const previous = process.env;
  process.env = base;
  try {
    return await body();
  } finally {
    process.env = previous;
  }
}

/** The keys of a block that name PATH, whatever casing the caller wrote. */
function pathKeys(env: NodeJS.ProcessEnv): string[] {
  return Object.keys(env).filter((key) => key.toLowerCase() === 'path');
}

describe('shellEnvironment: the Windows PATH refresh', () => {
  it('hands a Windows child the registry PATH, Git Bash first, as one key', async () => {
    const { execFile, calls } = fakeRegReader('C:\\Windows\\system32', `${AGY_BIN};C:\\Tools`);
    const env = await withHostEnv({ Path: 'C:\\Stale\\tools', SystemRoot: 'C:\\Windows' }, () =>
      shellEnvironment({
        platform: 'win32',
        gitBash: () => 'C:\\Program Files\\Git\\bin\\bash.exe',
        conversationId: 'conv-1',
        pathDeps: { execFile },
      }),
    );
    // The registry was read, in Windows order: the machine key, then the user.
    expect(calls.map((call) => call.args[1])).toEqual([MACHINE_KEY, USER_KEY]);
    // One key, spelled `PATH`: a stale `Path` beside it would leave the choice to
    // whichever program sorts first.
    expect(pathKeys(env)).toEqual(['PATH']);
    // Git Bash stays first, and the folder the installer wrote is on the PATH the
    // child resolves `where agy` against — neither was on the host block.
    expect(env['PATH']?.startsWith('C:\\Program Files\\Git\\bin')).toBe(true);
    expect(env['PATH']).toContain(AGY_BIN);
    // The entries VS Code already had are appended, so its relative order survives.
    expect(env['PATH']).toContain('C:\\Stale\\tools');
  });

  it('never refreshes an env the caller handed in', async () => {
    const { execFile, calls } = fakeRegReader('C:\\Windows\\system32', `${AGY_BIN};C:\\Tools`);
    const env = await shellEnvironment({
      env: { PATH: '' },
      platform: 'win32',
      gitBash: () => undefined,
      conversationId: 'conv-1',
      pathDeps: { execFile },
    });
    // `{ PATH: '' }` is a caller override, and the shell tool's own tests pass it
    // to mean "nothing is on PATH": the registry is not consulted and nothing is
    // added beside the value it gave.
    expect(calls).toHaveLength(0);
    expect(env['PATH']).toBe('');
  });

  it('leaves the child untouched when the registry will not answer', async () => {
    const { execFile, calls } = fakeRegReader(undefined, undefined);
    const env = await withHostEnv({ Path: 'C:\\Stale\\tools' }, () =>
      shellEnvironment({
        platform: 'win32',
        gitBash: () => undefined,
        conversationId: 'conv-1',
        pathDeps: { execFile },
      }),
    );
    // The machine key is the one that decides: no answer there and the user key is
    // never asked, so the startup PATH stands exactly as it was.
    expect(calls.map((call) => call.args[1])).toEqual([MACHINE_KEY]);
    expect(pathKeys(env)).toEqual(['Path']);
    expect(env['Path']).toBe('C:\\Stale\\tools');
  });

  it('never reads the registry off Windows', async () => {
    const { execFile, calls } = fakeRegReader('C:\\Windows\\system32', `${AGY_BIN};C:\\Tools`);
    const env = await withHostEnv({ PATH: '/usr/bin' }, () =>
      shellEnvironment({
        platform: 'linux',
        gitBash: () => '/usr/bin/bash',
        conversationId: 'conv-1',
        pathDeps: { execFile },
      }),
    );
    expect(calls).toHaveLength(0);
    expect(env['PATH']).toBe('/usr/bin');
  });
});
