/**
 * `resources/skills/lane-ci-gate/scripts/wait-ci-free.mjs`, run as a child with
 * no shell. The shell tool's `FORGE_SHELL_*` variables decide what a steered
 * chat is told: a detached run is not holding, and a foreground wait must stop
 * before the shell's own timeout kills it.
 */
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const SCRIPT = path.resolve(
  __dirname,
  '..',
  '..',
  'resources',
  'skills',
  'lane-ci-gate',
  'scripts',
  'wait-ci-free.mjs',
);
const NOT_HOLDING =
  'NOT HOLDING: this wait ran in the background, so you were not on hold. Run it again now ' +
  'as a foreground call with shell timeout 600000 and no run_in_background, and do no other work first.';

let dir: string;
let lockPath: string;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(tmpdir(), 'wait-ci-free-'));
  lockPath = path.join(dir, 'forge-ci.lock');
});

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

/** The parent environment without any inherited shell variables. */
function childEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, FORGE_CI_LOCK_PATH: lockPath };
  for (const key of Object.keys(env)) if (key.startsWith('FORGE_SHELL_')) delete env[key];
  return { ...env, ...extra };
}

function runWait(args: string[], env: NodeJS.ProcessEnv, timeout: number) {
  return spawnSync(process.execPath, [SCRIPT, ...args], {
    env,
    encoding: 'utf8',
    timeout,
    windowsHide: true,
  });
}

describe('wait-ci-free.mjs', () => {
  it('refuses to wait when the shell ran it in the background', () => {
    const started = Date.now();
    const result = runWait([], childEnv({ FORGE_SHELL_BACKGROUND: '1' }), 3_000);
    expect(result.status).toBe(0);
    expect(Date.now() - started).toBeLessThan(3_000);
    expect(result.stdout).toBe(`${NOT_HOLDING}\n`);
  });

  it('reports a free lock after the grace period with the grace in seconds', () => {
    const result = runWait(['--grace-ms', '200'], childEnv(), 15_000);
    expect(result.status).toBe(0);
    const line = result.stdout.trim();
    expect(line.startsWith('ci lock free (no gate took it within')).toBe(true);
    expect(line.endsWith(': go ahead')).toBe(true);
    expect(line).toContain('within 0.2 s');
  });

  it('stops with STILL HELD before the shell timeout when the lock stays held', () => {
    fs.writeFileSync(lockPath, JSON.stringify({ pid: process.pid, cwd: 'test' }));
    const result = runWait(
      ['--grace-ms', '200'],
      childEnv({ FORGE_SHELL_TIMEOUT_MS: '16000' }),
      15_000,
    );
    expect(result.status).toBe(0);
    expect(result.stdout).toContain('STILL HELD');
  }, 20_000);

  it('reads a lock whose only live number was recycled as free', () => {
    // 2026-12-14: a dead run's childPid had been handed to the shell of the next
    // run. Here the live number is this test process, recorded as starting an
    // hour before it really did, so it is some other process's number now.
    fs.writeFileSync(
      lockPath,
      JSON.stringify({
        pid: 999_999,
        childPid: process.pid,
        childStartedAt: Date.now() - 3_600_000,
        cwd: 'test',
      }),
    );
    const result = runWait(['--grace-ms', '200'], childEnv(), 15_000);
    expect(result.status).toBe(0);
    expect(result.stdout).toMatch(/^ci lock free \(no gate took it within 0\.2 s\): go ahead\n$/u);
  }, 20_000);

  it('a plain terminal run with no shell variables still reports a free lock', () => {
    const result = runWait(['--grace-ms', '200'], childEnv(), 15_000);
    expect(result.status).toBe(0);
    expect(result.stdout).toMatch(/^ci lock free \(no gate took it within 0\.2 s\): go ahead\n$/u);
  });
});
