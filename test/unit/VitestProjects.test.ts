import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { describe, expect, it } from 'vitest';
import config, { POOL_WORKERS, projectTestOptions } from '../../vitest.config.mts';

const REPO_ROOT = path.resolve(import.meta.dirname, '..', '..');

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function projects(): unknown[] {
  const declared = config.test?.projects;
  if (!declared) throw new Error('vitest.config.mts declares no projects');
  return Object.values(declared);
}

/** The two projects `vitest.config.mts` declares, by name. */
function project(name: string): Record<string, unknown> {
  const found = projects().find(
    (entry) => isRecord(entry) && isRecord(entry['test']) && entry['test']['name'] === name,
  );
  if (!isRecord(found) || !isRecord(found['test']))
    throw new Error(`vitest.config.mts declares no project named ${name}`);
  return found['test'];
}

/** The whole project entry: `plugins` and `resolve` sit beside `test`, not in it. */
function projectEntry(name: string): Record<string, unknown> {
  const found = projects().find(
    (entry) => isRecord(entry) && isRecord(entry['test']) && entry['test']['name'] === name,
  );
  if (!isRecord(found)) throw new Error(`vitest.config.mts declares no project named ${name}`);
  return found;
}

describe('the vitest projects split', () => {
  const serial = project('serial');
  const parallel = project('parallel');
  const serialFiles = serial.include as string[];
  const parallelExcludes = parallel.exclude as string[];

  it('names only suites that exist, so a rename cannot quietly move one back to parallel', () => {
    const missing = serialFiles.filter((file) => !fs.existsSync(path.join(REPO_ROOT, file)));
    expect(missing).toEqual([]);
    expect(serialFiles.length).toBeGreaterThan(0);
  });

  it('keeps every serialised suite out of the parallel project', () => {
    const leaked = serialFiles.filter((file) => !parallelExcludes.includes(file));
    expect(leaked).toEqual([]);
  });

  it('runs the contention suites two files at a time and leaves the rest parallel', () => {
    // Two at a time, not one: alone, the 40 s Chrome suite held up the 17
    // files behind it. `groupOrder: 1` still keeps the pair off the machine
    // until the parallel pool has drained. Measured 2026-11-26:
    // docs/reports/ci-speed-2026-11-26.md.
    expect(serial.fileParallelism).toBeUndefined();
    expect(serial.maxWorkers).toBe(2);
    // The parallel pool runs side by side, capped at ten or vitest's own default
    // (threads - 1), whichever is lower, so the desktop and the model servers keep room.
    expect(parallel.fileParallelism).not.toBe(false);
    expect(parallel.maxWorkers).toBe(POOL_WORKERS);
    expect(POOL_WORKERS).toBeLessThanOrEqual(10);
    expect(POOL_WORKERS).toBeLessThanOrEqual(Math.max(os.availableParallelism() - 1, 1));
  });

  it('runs every vitest process below normal priority', () => {
    // The config lowers the priority when it loads; workers inherit it.
    expect(os.getPriority()).toBeGreaterThanOrEqual(10);
  });

  it('declares both halves, because Vitest never runs the root config as a project', () => {
    expect(project('parallel').include).toEqual(['test/**/*.test.ts']);
    expect((serial.include as string[]).length).toBeLessThan(40);
  });

  it('gives each project the temp guard, which the root copy does not reach', () => {
    // Without it `os.tmpdir()` is the run folder instead of the file's own, and
    // `defaultPolicyPath` is not stubbed, so a suite writing a temp config.yaml
    // reads the owner's real policy file. 122 failures, 22 files, 2026-11-20.
    for (const name of ['parallel', 'serial']) {
      expect(project(name).setupFiles).toEqual(['test/support/tempGuard.setup.ts']);
      const alias = (projectEntry(name).resolve as { alias: Record<string, string> }).alias;
      expect(alias.vscode).toContain(path.join('test', 'support', 'vscode.ts'));
    }
  });

  it('runs the serial group only after the parallel pool has drained', () => {
    // Projects sharing a group number share a machine; groups run lowest-first.
    // Without this the 18 suites run beside 797 parallel workers anyway.
    expect(parallel.sequence).toEqual({ groupOrder: 0 });
    expect(serial.sequence).toEqual({ groupOrder: 1 });
  });

  it('gives each project the timeout allowance, not just the root, on every run', () => {
    // `testTimeout`/`hookTimeout` are project options, and an inline project
    // does not inherit the root block, so a root-only copy left both projects
    // on the 5 s default. The allowance is for every run, not only CI: three
    // red local full runs on a green tree, every failure a 5 s timeout on a
    // rotating file the change never touched (BL-068). `retry` stays CI-only.
    expect(projectTestOptions({})).toEqual({
      setupFiles: ['test/support/tempGuard.setup.ts'],
      testTimeout: 20_000,
      hookTimeout: 20_000,
    });
    const ci = projectTestOptions({ CI: '1' });
    expect(ci.testTimeout).toBe(20_000);
    expect(ci.hookTimeout).toBe(20_000);
    expect(ci.retry).toBe(1);
    expect(projectTestOptions({}).retry).toBeUndefined();
    const loaded = projectTestOptions();
    for (const name of ['parallel', 'serial']) {
      expect(project(name).testTimeout).toBe(loaded.testTimeout);
      expect(project(name).hookTimeout).toBe(loaded.hookTimeout);
    }
  });

  it('collects every suite on disk, so an explicit include cannot drop one', () => {
    // Vitest's own default include covers more extensions than this config
    // names; a suite written in one of the others would leave the run unseen.
    const strays: string[] = [];
    const walk = (dir: string): void => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          walk(full);
        } else if (
          /\.(test|spec)\.(tsx?|jsx?|mjs|mts)$/.test(entry.name) &&
          !/\.test\.ts$/.test(entry.name)
        ) {
          strays.push(path.relative(REPO_ROOT, full));
        }
      }
    };
    walk(path.join(REPO_ROOT, 'test'));
    expect(strays).toEqual([]);
  });
});
