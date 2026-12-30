import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { randomUUID } from 'crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  EXECUTION_LEDGER_STALE_FILE_MS,
  EXECUTION_RECORD_TTL_MS,
  ExecutionLedger,
  LOST_EXECUTION_NOTE,
  foreignWindowNote,
  type ExecutionRecord,
  type ExecutionRecordInput,
} from '../../src/tools/backgroundExecutionLedger';
import { osProcessStartMs, type HostId } from '../../src/agentMesh/state/hostIdentity';
import { isProcessAlive } from '../../src/util/processLiveness';
import { BackgroundExecutionManager } from '../../src/tools/BackgroundExecutionManager';
import { backgroundRegistry } from '../../src/tools/backgroundRegistry';
import { makeExecutionTool } from '../../src/tools/backgroundExecutionTools';

/**
 * Background `shell` jobs lived only in memory, so after a window reload
 * `execution` action "list" answered `unknown execution id` and the job — and
 * the chat waiting on it — vanished without a trace. These records let a new
 * window report what happened instead: lost, or running in the window that
 * still owns it — once, without two windows reporting the same lost job or
 * racing over each other's files.
 */

const SELF_PID = 4_242_424;
/** The start time this test window claims, so a record it wrote would carry it. */
const OWN_STARTED_AT = 123_456;
const MINUTE_MS = 60 * 1000;
/** A pid no OS here hands out, so "dead" is provable rather than assumed. */
const DEAD_PID = 4_000_000_001;

let root: string;
let nowMs: number;
const logs: string[] = [];
/** Pids this test declares alive, with the OS start time a reader would find. */
const liveOwners = new Map<number, number>();

function id(letters: string): string {
  return `exec-${letters}-0000-4000-8000-000000000000`;
}

/** Write a record the way the owning window would, before a reader looks at it. */
function seed(
  jobId: string,
  ownerPid: number,
  ownerStartedAt: number,
  extra: Partial<ExecutionRecordInput> = {},
): string {
  const record: ExecutionRecord = {
    id: jobId,
    command: 'npm',
    args: ['run', 'ci'],
    cwd: '/repo',
    startedAt: nowMs,
    ownerPid,
    ownerStartedAt,
    ...extra,
  };
  const file = path.join(root, `${jobId}.json`);
  fs.writeFileSync(file, `${JSON.stringify(record)}\n`);
  return file;
}

/** Backdate a file so a reader sees it as debris a crashed window left. */
function ageFile(file: string, ageMs: number): string {
  const when = new Date((nowMs - ageMs) / 1000);
  fs.utimesSync(file, when, when);
  return file;
}

/** `ownIdentity` override, for the case where this window's identity cannot be resolved. */
function ledger(ownIdentity?: () => Promise<HostId>): ExecutionLedger {
  return new ExecutionLedger({
    directory: root,
    nowMs: () => nowMs,
    selfPid: SELF_PID,
    // This window's full identity, so "is this mine" answers on pid AND start
    // time, not on the pid alone.
    owner: ownIdentity ?? (async () => ({ pid: SELF_PID, startedAt: OWN_STARTED_AT })),
    // The real identity rule (hostIdentity.ts) with the OS reads faked, so a
    // recycled pid reads as dead and a live one does not.
    isHostAlive: async (recorded) => {
      const startedAt = liveOwners.get(recorded.pid);
      if (startedAt === undefined) return false;
      return Math.abs(startedAt - recorded.startedAt) <= 2_000;
    },
    log: (line) => logs.push(line),
  });
}

beforeAll(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'exec-ledger-'));
  nowMs = Date.now();
  expect(isProcessAlive(DEAD_PID)).toBe(false);
});

afterAll(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

describe('the background-execution ledger', () => {
  it('drops a record older than the 24-hour TTL whose owner is gone, without showing lost', async () => {
    // A dead owner: the TTL is only the backstop for a record no window will
    // ever delete itself, so it must not delete one whose job is still running.
    const file = seed(id('aaa11111'), DEAD_PID, 100_000, {
      startedAt: nowMs - EXECUTION_RECORD_TTL_MS - 1000,
    });

    await expect(ledger().readCrossWindow()).resolves.toEqual([]);
    expect(fs.existsSync(file)).toBe(false);
  });

  it('keeps a record 25 hours old whose owner is alive, and lists it as running there', async () => {
    // A background job has no runtime cap: a two-day-old record still names a
    // job that is running, so the owning window's age must not retire it.
    liveOwners.set(9_112, 100_000);
    const file = seed(id('aaa11112'), 9_112, 100_000, {
      startedAt: nowMs - EXECUTION_RECORD_TTL_MS - 60 * 60 * 1000,
    });

    const entries = await ledger().readCrossWindow();
    expect(entries).toHaveLength(1);
    expect(entries[0]?.ownerState).toBe('running-elsewhere');
    expect(entries[0]?.note).toBe(foreignWindowNote(9_112));
    // Listed exactly as a young one: the record is left for its owner to clear.
    expect(fs.existsSync(file)).toBe(true);
    fs.rmSync(file, { force: true });
  });

  it('skips this window’s own record past the TTL instead of deleting it', async () => {
    // This window is the live owner, so the TTL backstop does not apply: the
    // record outlives the read and goes when the job's end is answered here.
    const file = seed(id('aaa11113'), SELF_PID, OWN_STARTED_AT, {
      startedAt: nowMs - EXECUTION_RECORD_TTL_MS - 60 * 60 * 1000,
    });

    await expect(ledger().readCrossWindow()).resolves.toEqual([]);
    expect(fs.existsSync(file)).toBe(true);
    fs.rmSync(file, { force: true });
  });

  it('deletes a 25-hour-old record carrying this window’s pid but another start time', async () => {
    // Windows reuses pids: this is a dead earlier window's record that happens
    // to name our pid, so it is foreign and the TTL backstop still applies.
    const file = seed(id('aaa11114'), SELF_PID, OWN_STARTED_AT + 1, {
      startedAt: nowMs - EXECUTION_RECORD_TTL_MS - 1000,
    });

    await expect(ledger().readCrossWindow()).resolves.toEqual([]);
    expect(fs.existsSync(file)).toBe(false);
  });

  it('shows a young record with this window’s pid but another start time as lost, once', async () => {
    const file = seed(id('aaa11115'), SELF_PID, OWN_STARTED_AT + 1);

    const entries = await ledger().readCrossWindow();
    expect(entries).toHaveLength(1);
    expect(entries[0]?.ownerState).toBe('lost');
    expect(entries[0]?.note).toBe(LOST_EXECUTION_NOTE);
    // Shown once: claimed and cleared, so the next read is empty.
    expect(fs.existsSync(file)).toBe(false);
    await expect(ledger().readCrossWindow()).resolves.toEqual([]);
  });

  it('keeps the pid-only skip while this window’s identity cannot be resolved', async () => {
    // A record we wrote, met before our identity is knowable: calling our own
    // live record a dead window's would report a running job as lost.
    const file = seed(id('aaa11116'), SELF_PID, OWN_STARTED_AT);
    logs.length = 0;

    await expect(
      ledger(async () => {
        throw new Error('identity unavailable');
      }).readCrossWindow(),
    ).resolves.toEqual([]);
    expect(fs.existsSync(file)).toBe(true);
    expect(logs.filter((line) => line.includes('identity unavailable'))).toHaveLength(1);
    fs.rmSync(file, { force: true });
  });

  it('shows a record whose live pid has another start time as lost', async () => {
    liveOwners.set(9_222, 500_000);
    // The pid is alive, but it is a recycled pid: a different process started
    // a minute later, so the window that wrote the record is gone.
    seed(id('bbb22222'), 9_222, 500_000 - 60_000);

    const entries = await ledger().readCrossWindow();
    expect(entries).toHaveLength(1);
    expect(entries[0]?.ownerState).toBe('lost');
    expect(entries[0]?.note).toBe(LOST_EXECUTION_NOTE);
    // Shown once: the record is claimed and cleared, so the next read is empty.
    expect(fs.readdirSync(root)).toEqual([]);
    await expect(ledger().readCrossWindow()).resolves.toEqual([]);
  });

  it('shows a record owned by another live window as running there, and leaves it alone', async () => {
    liveOwners.set(9_333, 700_000);
    const file = seed(id('ccc33333'), 9_333, 700_000);

    const entries = await ledger().readCrossWindow();
    expect(entries).toHaveLength(1);
    expect(entries[0]?.ownerState).toBe('running-elsewhere');
    expect(entries[0]?.note).toBe(foreignWindowNote(9_333));
    expect(entries[0]?.command).toBe('npm');
    // Another window's record is never claimed, deleted or stopped from here.
    expect(fs.existsSync(file)).toBe(true);
    fs.rmSync(file, { force: true });
  });

  it('shows one dead-owner record as lost to exactly one of three readers at the same moment', async () => {
    const file = seed(id('ddd44444'), DEAD_PID, 800_000);

    const both = await Promise.all([
      ledger().readCrossWindow(),
      ledger().readCrossWindow(),
      ledger().readCrossWindow(),
    ]);
    const lost = both.filter((entries) => entries.some((entry) => entry.ownerState === 'lost'));
    expect(lost).toHaveLength(1);
    expect(lost[0]?.[0]?.note).toBe(LOST_EXECUTION_NOTE);
    expect(fs.existsSync(file)).toBe(false);
  });

  it('deletes a claimed file a crashed window left behind, without showing lost again', async () => {
    // The claimer renamed the record and died before deleting it.
    const claimed = path.join(root, `${id('eee55555')}.json.claimed-9876`);
    fs.writeFileSync(claimed, 'not a record\n');
    ageFile(claimed, EXECUTION_LEDGER_STALE_FILE_MS + MINUTE_MS);

    await expect(ledger().readCrossWindow()).resolves.toEqual([]);
    expect(fs.existsSync(claimed)).toBe(false);
  });

  it('keeps a claim a live window still holds, and never lists it', async () => {
    const claimed = path.join(root, `${id('fff66666')}.json.claimed-9877`);
    fs.writeFileSync(claimed, 'not a record\n');

    await expect(ledger().readCrossWindow()).resolves.toEqual([]);
    expect(fs.existsSync(claimed)).toBe(true);
    fs.rmSync(claimed, { force: true });
  });

  it('deletes an atomicWrite temp file a crashed writer left behind, and never reads it', async () => {
    const temp = path.join(
      root,
      `.exec-77777777-0000-4777-8777-777777777777.json.forge-${randomUUID()}.tmp`,
    );
    fs.writeFileSync(temp, '{"id":"exec-77777777-0000-4777-8777-777777777777",');
    ageFile(temp, EXECUTION_LEDGER_STALE_FILE_MS + MINUTE_MS);

    await expect(ledger().readCrossWindow()).resolves.toEqual([]);
    expect(fs.existsSync(temp)).toBe(false);
  });

  it('leaves a temp file a live writer is still using', async () => {
    const temp = path.join(
      root,
      `.exec-88888888-0000-4888-8888-888888888888.json.forge-${randomUUID()}.tmp`,
    );
    fs.writeFileSync(temp, 'partial');

    await expect(ledger().readCrossWindow()).resolves.toEqual([]);
    expect(fs.existsSync(temp)).toBe(true);
    fs.rmSync(temp, { force: true });
  });

  it('skips a half-written record, names it in the log, and never deletes it', async () => {
    const file = path.join(root, `${id('99999999')}.json`);
    fs.writeFileSync(file, '{"id":"exec-99999999-0000-4999-8999-999999999');
    logs.length = 0;

    await expect(ledger().readCrossWindow()).resolves.toEqual([]);
    expect(fs.existsSync(file)).toBe(true);
    expect(logs.filter((line) => line.includes(file))).toHaveLength(1);
    fs.rmSync(file, { force: true });
  });

  it('ignores a record this window owns: its live entry is already listed', async () => {
    const file = seed(id('10101010'), SELF_PID, OWN_STARTED_AT);

    await expect(ledger().readCrossWindow()).resolves.toEqual([]);
    expect(fs.existsSync(file)).toBe(true);
    fs.rmSync(file, { force: true });
  });
});

describe('the manager writes and clears its records', () => {
  it('records a running job and clears it once this window has answered how it ended', async () => {
    const manager = new BackgroundExecutionManager(
      backgroundRegistry,
      new ExecutionLedger({ directory: root, nowMs: () => nowMs, selfPid: SELF_PID }),
    );
    const started = await manager.start({
      command: process.execPath,
      args: ['-e', 'setInterval(() => {}, 1000)'],
      cwd: process.cwd(),
    });
    const file = path.join(root, `${started.id}.json`);
    // The first record this process writes pays the one-time OS start-time
    // read for its own pid (PowerShell on Windows), so the wait is generous.
    await vi.waitFor(() => expect(fs.existsSync(file)).toBe(true), { timeout: 25_000 });
    expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toMatchObject({
      id: started.id,
      ownerPid: process.pid,
      ownerStartedAt: expect.any(Number),
      cwd: process.cwd(),
    });

    await manager.stop(started.id);
    // The outcome is known and was answered here, so nothing is left to report.
    await vi.waitFor(() => expect(fs.existsSync(file)).toBe(false));
  }, 30_000);

  it('keeps the record of a job a window shutdown killed, for the next window to report', async () => {
    const manager = new BackgroundExecutionManager(
      backgroundRegistry,
      new ExecutionLedger({ directory: root, nowMs: () => nowMs, selfPid: SELF_PID }),
    );
    const started = await manager.start({
      command: process.execPath,
      args: ['-e', 'setInterval(() => {}, 1000)'],
      cwd: process.cwd(),
    });
    const file = path.join(root, `${started.id}.json`);
    await vi.waitFor(() => expect(fs.existsSync(file)).toBe(true), { timeout: 25_000 });

    await manager.dispose();
    // dispose() kills the tree and the child's close event runs finish(), but
    // a job that ends during shutdown was never shown to anyone: its record,
    // and the lost report it carries, outlive this window.
    expect(fs.existsSync(file)).toBe(true);
    fs.rmSync(file, { force: true });
  }, 30_000);
});

describe('execution action "list" across windows', () => {
  // The production ledger resolves under `os.homedir()`, which
  // tempGuard.setup.ts redirects per test file, so seeding that folder is what
  // a window that reloaded would leave behind.
  const homeLedger = path.join(os.homedir(), '.forge', 'executions');

  it('lists another window’s live job and a job whose window reloaded', async () => {
    fs.mkdirSync(homeLedger, { recursive: true });
    const foreignPid = process.ppid;
    const foreignStarted = osProcessStartMs(foreignPid) ?? 0;
    const lostId = `exec-${randomUUID()}`;
    const foreignId = `exec-${randomUUID()}`;
    const write = (jobId: string, ownerPid: number, ownerStartedAt: number): void => {
      fs.writeFileSync(
        path.join(homeLedger, `${jobId}.json`),
        `${JSON.stringify({
          id: jobId,
          command: 'npm',
          args: ['run', 'ci'],
          cwd: '/repo',
          startedAt: Date.now() - 5 * MINUTE_MS,
          ownerPid,
          ownerStartedAt,
        })}\n`,
      );
    };
    write(lostId, DEAD_PID, 1);
    write(foreignId, foreignPid, foreignStarted);

    const parsed = JSON.parse(String(await makeExecutionTool().handler({ action: 'list' }))) as {
      count: number;
      executions: { execution_id: string; status: string; note?: string; owner_pid?: number }[];
    };
    const lost = parsed.executions.find((entry) => entry.execution_id === lostId);
    const foreign = parsed.executions.find((entry) => entry.execution_id === foreignId);
    expect(lost?.status).toBe('lost');
    expect(lost?.note).toBe(LOST_EXECUTION_NOTE);
    expect(foreign?.status).toBe('running');
    expect(foreign?.note).toBe(foreignWindowNote(foreignPid));
    expect(foreign?.owner_pid).toBe(foreignPid);
    expect(parsed.count).toBe(parsed.executions.length);
    // The lost one is shown once and then deleted; the foreign one stays.
    expect(fs.existsSync(path.join(homeLedger, `${lostId}.json`))).toBe(false);
    expect(fs.existsSync(path.join(homeLedger, `${foreignId}.json`))).toBe(true);
    fs.rmSync(path.join(homeLedger, `${foreignId}.json`), { force: true });
  });
});
