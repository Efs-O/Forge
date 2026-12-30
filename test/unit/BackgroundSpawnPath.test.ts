/**
 * The environment a background child is spawned with (plan
 * `2026-12-17-shell-child-fresh-windows-path`). Two rules, both about a CLI
 * installed while VS Code was open:
 *
 * - a caller that names PATH itself keeps its value, and every casing of the
 *   stale key is dropped from the inherited block first, so exactly one PATH key
 *   reaches `spawn` and no registry read is spent — the shell path refreshes its
 *   own env before it gets here;
 * - a caller that names none (a media render) gets the inherited block refreshed
 *   from the registry on Windows.
 *
 * The child is a real `node -e` process that prints the PATH keys it was handed:
 * the question is what `spawn` received, not what the builder returned. The host
 * block and the platform are swapped for the call, because `process.env` on
 * Windows stores the name as `Path` and matches names case-insensitively, so a
 * test cannot put two spellings in the block the extension host really carries.
 */
import * as fs from 'fs';
import * as path from 'path';
import { afterEach, describe, expect, it } from 'vitest';
import { BackgroundExecutionManager } from '../../src/tools/BackgroundExecutionManager';
import { ExecutionLedger } from '../../src/tools/backgroundExecutionLedger';
import {
  BackgroundRegistry,
  type BackgroundRegistryDeps,
} from '../../src/tools/backgroundRegistry';
import {
  fakeRegReader,
  MACHINE_KEY,
  USER_KEY,
  type RegReader,
} from '../support/windowsRegistryFixture';

const root = path.join(process.cwd(), '.test-tmp', 'background-spawn-path');
const ledgerDir = path.join(root, 'ledger');
/** The folder the laptop's installer wrote to the user `Path`. */
const AGY_BIN = 'C:\\Users\\x\\AppData\\Local\\agy\\bin';

function registryDeps(): BackgroundRegistryDeps {
  return {
    isAlive: () => true,
    processStartMsAsync: async () => 1234,
    killTree: async () => {},
    owner: { pid: process.pid, startedAt: 1234 },
    error: () => undefined,
    warn: () => undefined,
    info: () => undefined,
  };
}

/** Prints the PATH keys the child was handed, exactly as `spawn` stored them. */
const PRINT_PATH_KEYS =
  "process.stdout.write(JSON.stringify(Object.entries(process.env).filter(([key]) => key.toLowerCase() === 'path')))";

/** Runs `body` on a platform and a host block of the test's own. */
function withHost<T>(platform: NodeJS.Platform, base: NodeJS.ProcessEnv, body: () => T): T {
  const previousPlatform = Object.getOwnPropertyDescriptor(process, 'platform');
  if (!previousPlatform) throw new Error('process.platform has no descriptor to restore');
  const previousEnv = process.env;
  Object.defineProperty(process, 'platform', { value: platform });
  process.env = base;
  try {
    return body();
  } finally {
    Object.defineProperty(process, 'platform', previousPlatform);
    process.env = previousEnv;
  }
}

/** A manager whose registry and ledger live in the temp folder, and whose
 *  registry reader is the fake. The job-keeper step is not what this file is
 *  about, so `undefined` keeps the production default for it. */
function managerWith(registry: RegReader): BackgroundExecutionManager {
  return new BackgroundExecutionManager(
    new BackgroundRegistry(root, registryDeps()),
    new ExecutionLedger({ directory: ledgerDir }),
    undefined,
    { execFile: registry.execFile },
  );
}

/** The PATH keys the child saw, read from its own environment after it exits. */
async function pathKeysOf(
  manager: BackgroundExecutionManager,
  id: string,
): Promise<Array<[string, string]>> {
  await manager.waitFinished(id);
  const observation = await manager.observe(id, 0, 0, 0);
  return JSON.parse(observation.stdout) as Array<[string, string]>;
}

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

describe('background child environment', () => {
  it('hands the caller\u2019s PATH to the child as the one key, and reads no registry', async () => {
    fs.mkdirSync(root, { recursive: true });
    const registry = fakeRegReader('C:\\Windows\\system32', `${AGY_BIN};C:\\Tools`);
    const manager = managerWith(registry);
    const started = await withHost(
      'win32',
      { Path: 'C:\\Stale\\tools', SystemRoot: 'C:\\Windows' },
      async () =>
        manager.start({
          command: process.execPath,
          args: ['-e', PRINT_PATH_KEYS],
          cwd: root,
          env: { PATH: 'C:\\Program Files\\Git\\cmd', FORGE_CONVERSATION_ID: 'chat' },
        }),
    );

    const keys = await pathKeysOf(manager, started.id);
    // One key, the caller's spelling and the caller's value: the stale `Path` in
    // the inherited block is gone, so nothing competes with the fresh one.
    expect(keys.map(([key]) => key)).toEqual(['PATH']);
    expect(keys[0]?.[1]).toBe('C:\\Program Files\\Git\\cmd');
    // The shell path already refreshed its own env, so a second read would spend
    // two `reg.exe` calls per background command for nothing.
    expect(registry.calls).toHaveLength(0);
  }, 20_000);

  it('refreshes the inherited PATH for a caller that names none', async () => {
    fs.mkdirSync(root, { recursive: true });
    const registry = fakeRegReader('C:\\Windows\\system32', `${AGY_BIN};C:\\Tools`);
    const manager = managerWith(registry);
    const started = await withHost(
      'win32',
      { Path: 'C:\\Stale\\tools', SystemRoot: 'C:\\Windows' },
      async () =>
        manager.start({
          command: process.execPath,
          args: ['-e', PRINT_PATH_KEYS],
          cwd: root,
          env: { FORGE_CONVERSATION_ID: 'chat' },
        }),
    );

    const keys = await pathKeysOf(manager, started.id);
    expect(keys.map(([key]) => key)).toEqual(['PATH']);
    // Both keys were read, in Windows order, and the entries VS Code already had
    // are appended behind them: a render finds a CLI installed mid-session.
    expect(registry.calls.map((call) => call.args[1])).toEqual([MACHINE_KEY, USER_KEY]);
    const value = keys[0]?.[1] ?? '';
    expect(value).toContain(AGY_BIN);
    expect(value).toContain('C:\\Stale\\tools');
  }, 20_000);

  it('never reads the registry off Windows', async () => {
    fs.mkdirSync(root, { recursive: true });
    const registry = fakeRegReader('C:\\Windows\\system32', `${AGY_BIN};C:\\Tools`);
    const manager = managerWith(registry);
    const started = await withHost('linux', { PATH: '/usr/bin' }, async () =>
      manager.start({
        command: process.execPath,
        args: ['-e', PRINT_PATH_KEYS],
        cwd: root,
        env: { FORGE_CONVERSATION_ID: 'chat' },
      }),
    );

    expect(registry.calls).toHaveLength(0);
    expect(await pathKeysOf(manager, started.id)).toEqual([['PATH', '/usr/bin']]);
  }, 20_000);
});
