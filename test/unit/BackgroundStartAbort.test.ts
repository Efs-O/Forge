/**
 * A background start aborted during the Windows PATH refresh spawns nothing.
 * A media render has no PATH key of its own, so `start` reads the registry
 * before the spawn; that read is the await the abort lands in. The abort is
 * fired from inside the injected reader, so it is in flight when the refresh
 * returns, and the spawn must not happen.
 */
import * as fs from 'fs';
import * as path from 'path';
import { afterEach, describe, expect, it } from 'vitest';
import { BackgroundExecutionManager } from '../../src/tools/BackgroundExecutionManager';
import { BackgroundStartCancelledError } from '../../src/tools/backgroundExecutionTypes';
import { ExecutionLedger } from '../../src/tools/backgroundExecutionLedger';
import {
  BackgroundRegistry,
  type BackgroundRegistryDeps,
} from '../../src/tools/backgroundRegistry';
import { fakeRegReader } from '../support/windowsRegistryFixture';
import { withPlatform } from '../support/platformStub';

const root = path.join(process.cwd(), '.test-tmp', 'background-start-abort');
const ledgerDir = path.join(root, 'ledger');
/** The folder a CLI installer wrote to the user `Path`. */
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

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

describe('background start abort', () => {
  it('spawns nothing when the start is aborted during the PATH refresh', async () => {
    fs.mkdirSync(root, { recursive: true });
    const registry = fakeRegReader('C:\\Windows\\system32', AGY_BIN);
    const controller = new AbortController();
    const manager = new BackgroundExecutionManager(
      new BackgroundRegistry(root, registryDeps()),
      new ExecutionLedger({ directory: ledgerDir }),
      undefined,
      {
        // The abort lands inside the registry read, the await before the spawn.
        execFile: (file, args, env) => {
          controller.abort();
          return registry.execFile(file, args, env);
        },
      },
    );
    // The child would write this file if it were spawned.
    const marker = path.join(root, 'spawned.txt');
    await withPlatform('win32', async () => {
      // No `env` on the call: the inherited block has no PATH key, so the
      // refresh runs and is the await the abort lands in.
      await expect(
        manager.start({
          command: process.execPath,
          args: ['-e', `require('fs').writeFileSync(${JSON.stringify(marker)}, 'spawned')`],
          cwd: root,
          signal: controller.signal,
        }),
      ).rejects.toBeInstanceOf(BackgroundStartCancelledError);
    });

    expect(registry.calls.length).toBeGreaterThan(0);
    expect(fs.existsSync(marker)).toBe(false);
    expect(manager.list()).toHaveLength(0);
  }, 20_000);
});
