import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { powershellScratch } from '../../src/util/powershellScratchDir';
import { windowsFileHolders } from '../../src/util/windowsFileHolders';

// The owner/ACL probe and the ACL reset spawn Windows children; the unit test
// never does. The real `spawn`/`spawnSync` stay intact for the windowsFileHolders
// tests below.
const execFileMock = vi.hoisted(() => vi.fn());
const execFileSyncMock = vi.hoisted(() => vi.fn());
vi.mock('child_process', async (importOriginal) => ({
  ...(await importOriginal<typeof import('child_process')>()),
  execFile: execFileMock,
  execFileSync: execFileSyncMock,
}));

// The same pass-through shape `AtomicWrite.test.ts` uses: an ESM namespace is
// not configurable, so `vi.spyOn(fs, 'rmSync')` only works after this factory
// hands the module back as a plain object.
vi.mock('fs', async (importOriginal) => ({
  ...(await importOriginal<typeof import('fs')>()),
}));

const IS_WINDOWS = process.platform === 'win32';
/** .NET's CodeDom names each scratch file after eight random lowercase
 *  characters: `<8chars>.0.cs`, `.dll`, `.err`, `.out`, `.cmdline`. The same
 *  shape `test/integration/DesktopTransport.test.ts` cleans up after. */
const CODEDOM_SCRATCH = /^[a-z0-9]{8}(\.|$)/u;

let home: string;

beforeEach(async () => {
  home = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'forge-ps-scratch-'));
});

afterEach(async () => {
  await fs.promises.rm(home, { recursive: true, force: true });
});

describe('powershellScratch', () => {
  it('gives the compiling child a folder of our own, on all three temp names', () => {
    const scratch = powershellScratch('rm-probe', home);
    const dir = scratch.env.TEMP;
    expect(dir.startsWith(path.join(home, '.forge', 'rm-probe', 'ps-'))).toBe(true);
    expect(scratch.env.TMP).toBe(dir);
    expect(scratch.env.TMPDIR).toBe(dir);
    expect(fs.statSync(dir).isDirectory()).toBe(true);
    scratch.dispose();
  });

  it('prunes only its own scratch folders, and only once they are a day old', () => {
    const root = path.join(home, '.forge', 'rm-probe');
    fs.mkdirSync(root, { recursive: true });
    const stale = path.join(root, 'ps-17-older');
    const fresh = path.join(root, 'ps-17-newer');
    const foreign = path.join(root, 'someone-elses-folder');
    for (const dir of [stale, fresh, foreign]) fs.mkdirSync(dir, { recursive: true });
    // 25 h old against a 24 h ceiling; the other two are now, so a coarse clock
    // cannot read them as stale the way it can read a one-millisecond margin.
    const old = new Date(Date.now() - 25 * 60 * 60 * 1000);
    fs.utimesSync(stale, old, old);

    const scratch = powershellScratch('rm-probe', home);

    expect(fs.existsSync(stale)).toBe(false);
    expect(fs.existsSync(fresh)).toBe(true);
    expect(fs.existsSync(foreign)).toBe(true);
    scratch.dispose();
  });

  it('removes its folder on dispose, and does not care who got there first', () => {
    // The probe runs many times a day, so a folder that waited 24 h for the
    // prune would pile up; the prune is only the backstop for a process that
    // died while its child was still compiling.
    const scratch = powershellScratch('rm-probe', home);
    const dir = scratch.env.TEMP;
    fs.writeFileSync(path.join(dir, 'ab12cd34.0.cs'), 'class Q {}');

    scratch.dispose();

    expect(fs.existsSync(dir)).toBe(false);
    expect(() => scratch.dispose()).not.toThrow();

    const handedOver = powershellScratch('rm-probe', home);
    fs.rmSync(handedOver.env.TEMP, { recursive: true, force: true });
    expect(() => handedOver.dispose()).not.toThrow();
  });

  it('yields an empty env instead of throwing when no folder of ours can be made', () => {
    const inTheWay = path.join(home, 'a-file');
    fs.writeFileSync(inTheWay, 'a file where a directory has to be');
    const scratch = powershellScratch('rm-probe', inTheWay);
    expect(scratch.env).toEqual({});
    expect(() => scratch.dispose()).not.toThrow();
  });
});

describe('powershellScratch failure reporting', () => {
  /** Hands back the real `process.platform` that `stubPlatform` replaced. */
  let restorePlatform: (() => void) | undefined;

  beforeEach(() => {
    execFileMock.mockReset();
    execFileSyncMock.mockReset();
  });

  afterEach(() => {
    restorePlatform?.();
    restorePlatform = undefined;
    vi.restoreAllMocks();
  });

  /** Pretend to be `platform` for the rest of this test. The owner/ACL probe
   *  only runs on Windows, so the tests that pin it name the platform they need:
   *  skipping them off Windows instead is how the Linux and macOS CI runners
   *  stopped covering the probe at all and reported a shorter message list.
   *  `process.platform` is configurable but not writable, so a redefine is the
   *  way to set it, and the captured descriptor is what `afterEach` restores. */
  function stubPlatform(platform: NodeJS.Platform): void {
    const previous = Object.getOwnPropertyDescriptor(process, 'platform');
    if (!previous) throw new Error('process.platform has no descriptor to restore');
    restorePlatform = () => Object.defineProperty(process, 'platform', previous);
    Object.defineProperty(process, 'platform', { value: platform });
  }

  /** A `ps-*` folder the prune will try to remove: 25 h old against 24 h. */
  function staleFolder(root: string, name: string): string {
    const dir = path.join(root, name);
    fs.mkdirSync(dir, { recursive: true });
    const old = new Date(Date.now() - 25 * 60 * 60 * 1000);
    fs.utimesSync(dir, old, old);
    return dir;
  }

  function errno(code: string): Error {
    return Object.assign(new Error(`simulated ${code}`), { code });
  }

  it('stays silent without a reporter, exactly as before', () => {
    const root = path.join(home, '.forge', 'rm-probe');
    fs.mkdirSync(root, { recursive: true });
    staleFolder(root, 'ps-1-old');
    const rm = vi.spyOn(fs, 'rmSync').mockImplementation(() => {
      throw errno('EPERM');
    });

    const scratch = powershellScratch('rm-probe', home);

    expect(() => scratch.dispose()).not.toThrow();
    expect(rm).toHaveBeenCalled();
    // No reporter: no owner probe either — the spawn would log to nothing.
    expect(execFileMock).not.toHaveBeenCalled();
  });

  it('reports a prune failure with the operation, the folder, the code and the times', () => {
    stubPlatform('win32');
    const root = path.join(home, '.forge', 'rm-probe');
    fs.mkdirSync(root, { recursive: true });
    const stale = staleFolder(root, 'ps-1-old');
    vi.spyOn(fs, 'rmSync').mockImplementation(() => {
      throw errno('EPERM');
    });
    execFileMock.mockImplementation((_file, _args, _options, callback) => {
      callback(null, 'Owner: NT AUTHORITY\\SYSTEM');
    });

    const messages: string[] = [];
    powershellScratch('rm-probe', home, (message) => messages.push(message));

    expect(messages).toHaveLength(2); // the failure line, then the owner line
    expect(messages[0]).toContain('prune');
    expect(messages[0]).toContain('ps-1-old');
    expect(messages[0]).toContain(stale);
    expect(messages[0]).toContain('EPERM');
    expect(messages[0]).toContain('birthtime');
    expect(messages[0]).toContain('mtime');
    expect(messages[1]).toContain('Owner');
    expect(execFileMock).toHaveBeenCalledTimes(1);
    expect(execFileMock.mock.calls[0]?.[0]).toBe('powershell.exe');
    const args = execFileMock.mock.calls[0]?.[1] as string[];
    expect(args).toContain('-Command');
    // The folder path reaches the script as a single-quoted PowerShell literal.
    expect(args.join(' ')).toContain(`'${stale}'`);
  });

  it('reports a dispose failure with the operation name, and never probes for it', () => {
    const messages: string[] = [];
    const scratch = powershellScratch('rm-probe', home, (message) => messages.push(message));
    vi.spyOn(fs, 'rmSync').mockImplementation(() => {
      throw errno('EPERM');
    });

    scratch.dispose();

    expect(messages).toHaveLength(1);
    expect(messages[0]).toContain('dispose');
    expect(messages[0]).toContain('EPERM');
    expect(messages[0]).toContain(scratch.env.TEMP);
    expect(execFileMock).not.toHaveBeenCalled();
  });

  it('stays quiet for a folder that is already gone (ENOENT)', () => {
    const root = path.join(home, '.forge', 'rm-probe');
    fs.mkdirSync(root, { recursive: true });
    staleFolder(root, 'ps-2-old');
    vi.spyOn(fs, 'rmSync').mockImplementation(() => {
      throw errno('ENOENT');
    });

    const messages: string[] = [];
    powershellScratch('rm-probe', home, (message) => messages.push(message));

    expect(messages).toEqual([]);
    expect(execFileMock).not.toHaveBeenCalled();
  });

  it('reports the first failing folder fully, counts the rest of the pass, and probes once', () => {
    stubPlatform('win32');
    const root = path.join(home, '.forge', 'rm-probe');
    fs.mkdirSync(root, { recursive: true });
    staleFolder(root, 'ps-3-old-a');
    staleFolder(root, 'ps-3-old-b');
    vi.spyOn(fs, 'rmSync').mockImplementation(() => {
      throw errno('EPERM');
    });
    execFileMock.mockImplementation((_file, _args, _options, callback) => {
      callback(null, 'Owner: NT AUTHORITY\\SYSTEM');
    });

    const messages: string[] = [];
    powershellScratch('rm-probe', home, (message) => messages.push(message));

    // Three lines for the pass: the first folder's full report, the probe's
    // owner answer, then the one summary counting the rest. The second failing
    // folder contributes only its count — no second full line, no second probe.
    expect(messages).toHaveLength(3);
    expect(messages[0]).toContain('prune');
    expect(messages[0]).toContain('ps-3-old-a');
    expect(messages[0]).toContain('EPERM');
    expect(messages[1]).toContain('Owner');
    expect(messages[1]).toContain('ps-3-old-a');
    expect(messages[2]).toContain('1 more');
    expect(messages[2]).toContain(root);
    expect(execFileMock).toHaveBeenCalledTimes(1);

    // No hidden state between calls: a later start gets its own full line and
    // its own probe again.
    const second: string[] = [];
    powershellScratch('rm-probe', home, (message) => second.push(message));
    expect(second).toHaveLength(3);
    expect(second[0]).toContain('prune');
    expect(second[1]).toContain('Owner');
    expect(second[2]).toContain('1 more');
    expect(execFileMock).toHaveBeenCalledTimes(2);
  });

  it('logs a failed owner probe in one line and never throws', () => {
    stubPlatform('win32');
    const root = path.join(home, '.forge', 'rm-probe');
    fs.mkdirSync(root, { recursive: true });
    staleFolder(root, 'ps-4-old');
    vi.spyOn(fs, 'rmSync').mockImplementation(() => {
      throw errno('EPERM');
    });
    execFileMock.mockImplementation((_file, _args, _options, callback) => {
      callback(errno('ENOENT'));
    });

    const messages: string[] = [];
    expect(() =>
      powershellScratch('rm-probe', home, (message) => messages.push(message)),
    ).not.toThrow();

    expect(messages).toHaveLength(2);
    expect(messages[1]).toContain('probe failed');
    expect(messages[1]).toContain('ENOENT');
  });

  it('still reports the prune failure on a non-Windows platform, and never spawns PowerShell', () => {
    stubPlatform('linux');
    const root = path.join(home, '.forge', 'rm-probe');
    fs.mkdirSync(root, { recursive: true });
    const stale = staleFolder(root, 'ps-5-old');
    staleFolder(root, 'ps-6-old');
    vi.spyOn(fs, 'rmSync').mockImplementation(() => {
      throw errno('EPERM');
    });

    const messages: string[] = [];
    powershellScratch('rm-probe', home, (message) => messages.push(message));

    // The failure report is the platform-independent half of a prune pass: only
    // the owner/ACL probe is Windows-only. So off Windows the reporter still
    // hears the full first line and the count of the rest, and the probe that
    // would have spawned `powershell.exe` never runs.
    expect(messages).toHaveLength(2);
    expect(messages[0]).toContain('prune');
    expect(messages[0]).toContain('ps-5-old');
    expect(messages[0]).toContain(stale);
    expect(messages[0]).toContain('EPERM');
    expect(messages[0]).toContain('birthtime');
    expect(messages[1]).toContain('1 more');
    expect(messages[1]).toContain(root);
    expect(execFileMock).not.toHaveBeenCalled();
  });

  it('heals a denied folder with one ACL reset and removes it without a failure line', () => {
    stubPlatform('win32');
    const root = path.join(home, '.forge', 'rm-probe');
    fs.mkdirSync(root, { recursive: true });
    const stale = staleFolder(root, 'ps-7-old');
    // The real `rmSync` refuses once with the deny shape, then succeeds after
    // the reset - the folder really disappears, which an always-throwing mock
    // cannot show.
    const realRmSync = fs.rmSync;
    let firstCall = true;
    vi.spyOn(fs, 'rmSync').mockImplementation((target, options) => {
      if (firstCall) {
        firstCall = false;
        throw errno('EPERM');
      }
      return realRmSync(target, options);
    });

    const messages: string[] = [];
    powershellScratch('rm-probe', home, (message) => messages.push(message));

    expect(fs.existsSync(stale)).toBe(false);
    expect(execFileSyncMock).toHaveBeenCalledTimes(1);
    expect(execFileSyncMock.mock.calls[0]?.[0]).toBe('icacls');
    expect(execFileSyncMock.mock.calls[0]?.[1]).toEqual([stale, '/reset', '/t', '/c']);
    // A healed folder is not a failure: the pass reports the one healing line
    // and nothing else.
    expect(messages).toHaveLength(1);
    expect(messages[0]).toContain('cleared denied ACLs');
    expect(messages[0]).toContain(root);
  });

  it('keeps the old failure report when the ACL reset itself fails', () => {
    stubPlatform('win32');
    const root = path.join(home, '.forge', 'rm-probe');
    fs.mkdirSync(root, { recursive: true });
    const stale = staleFolder(root, 'ps-8-old');
    vi.spyOn(fs, 'rmSync').mockImplementation(() => {
      throw errno('EPERM');
    });
    execFileSyncMock.mockImplementation(() => {
      throw errno('ENOENT'); // no icacls, or the reset itself refused
    });
    execFileMock.mockImplementation((_file, _args, _options, callback) => {
      callback(null, 'Owner: NT AUTHORITY\\SYSTEM');
    });

    const messages: string[] = [];
    powershellScratch('rm-probe', home, (message) => messages.push(message));

    // Reset failed: the pass reports exactly what it reported before the heal -
    // the full first line, then the owner probe.
    expect(messages).toHaveLength(2);
    expect(messages[0]).toContain('prune');
    expect(messages[0]).toContain('ps-8-old');
    expect(messages[0]).toContain('EPERM');
    expect(messages[1]).toContain('Owner');
    expect(execFileSyncMock).toHaveBeenCalledTimes(1);
    expect(fs.existsSync(stale)).toBe(true);
  });

  it('never attempts the ACL reset off Windows', () => {
    stubPlatform('linux');
    const root = path.join(home, '.forge', 'rm-probe');
    fs.mkdirSync(root, { recursive: true });
    staleFolder(root, 'ps-9-old');
    vi.spyOn(fs, 'rmSync').mockImplementation(() => {
      throw errno('EPERM');
    });

    const messages: string[] = [];
    powershellScratch('rm-probe', home, (message) => messages.push(message));

    expect(messages).toHaveLength(1);
    expect(messages[0]).toContain('prune');
    expect(execFileSyncMock).not.toHaveBeenCalled();
  });
});

describe('powershellScratchDir import graph', () => {
  // The `vscode:uninstall` bundle graph includes this module and may not pull
  // in vscode or the logger; callers bring their own reporter instead.
  it('never imports vscode or the logger', () => {
    const source = fs.readFileSync(
      fileURLToPath(new URL('../../src/util/powershellScratchDir.ts', import.meta.url)),
      'utf8',
    );
    const importLines = source.split('\n').filter((line) => /^\s*import\b/.test(line));
    expect(importLines.join('\n')).not.toContain('vscode');
    expect(importLines.join('\n')).not.toContain('./logger');
    // No dynamic import of either, either: the module stays logger-free whole.
    expect(source).not.toContain("import('./logger')");
    expect(source).not.toContain("import('vscode')");
  });

  // windowsFileHolders sits in the same graph through atomicWrite, and its
  // dynamic `import('./logger')` failed the uninstall build on `vscode`
  // (esbuild.config.mjs keeps `external: []` there on purpose). Its scratch
  // stays silent; the job-keeper caller, outside the graph, reports.
  it('keeps windowsFileHolders out of the logger too', () => {
    const source = fs.readFileSync(
      fileURLToPath(new URL('../../src/util/windowsFileHolders.ts', import.meta.url)),
      'utf8',
    );
    const importLines = source.split('\n').filter((line) => /^\s*import\b/.test(line));
    expect(importLines.join('\n')).not.toContain('./logger');
    expect(importLines.join('\n')).not.toContain('vscode');
    expect(source).not.toContain("import('./logger')");
    expect(source).not.toContain("from 'vscode'");
  });
});

describe('windowsFileHolders', () => {
  // The bug this pins: the probe's PowerShell child compiled into the temp
  // folder it inherited. Under load the 3 s timeout killed it mid-compile and
  // CodeDom's five scratch files survived there - which in the suite is the
  // per-file folder the temp guard counts, so it failed whole test files
  // (`AtomicWriteAsync`, `AtomicWriteWindows`, `AtomicWriteContention`) with a
  // "temp leak" they could not have caused.
  it.skipIf(!IS_WINDOWS)(
    'leaves no compile scratch in the folder the caller is running in',
    () => {
      const target = path.join(home, 'held-by-nobody.txt');
      fs.writeFileSync(target, 'contents');
      const before = new Set(fs.readdirSync(os.tmpdir()));

      // The result is not the point: a busy machine can time the probe out, and
      // a probe that never got to compile is still a probe that leaked nothing.
      windowsFileHolders(target);

      const appeared = fs
        .readdirSync(os.tmpdir())
        .filter((name) => !before.has(name) && CODEDOM_SCRATCH.test(name));
      expect(appeared).toEqual([]);
    },
    // The probe may run up to HOLDER_PROBE_TIMEOUT_MS (10 s), past vitest's 5 s local default.
    30_000,
  );
});
