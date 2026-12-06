import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { JobStore } from '../../src/jobs/JobStore';
import { JobSchema, JobStateSchema, RunRowSchema, type RunRow } from '../../src/jobs/jobSchema';
import {
  admittedTiming,
  pendingOccurrencePatch,
  persistRunCompletion,
  resolveOccurrence,
} from '../../src/jobs/jobTiming';
import { deferBusyTask } from '../../src/jobs/agentTaskAdmission';
import { recoverInterruptedRuns, startTaskRunHeartbeat } from '../../src/jobs/agentTaskState';

let root: string;
let store: JobStore;
const row: RunRow = {
  run_id: 'occurrence',
  at: 100,
  late: false,
  outcome: 'ok',
  changed: true,
  summary: 'completed',
  delivered: 1,
  scheduled_due_at: 50,
  admitted_at: 120,
  admission_attempt_at: 100,
  overdue_ms: 70,
  completed_at: 150,
};
beforeEach(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-job-timing-'));
  store = new JobStore(root);
  await store.saveJob(
    JobSchema.parse({
      version: 1,
      id: 'job',
      name: 'Job',
      enabled: true,
      wake: false,
      after: 'stay_awake',
      schedule: { kind: 'interval', minutes: 15 },
      check: { kind: 'none' },
      action: { kind: 'agent_task', task: 'check' },
      on_change: { kind: 'notify' },
      created_at: 0,
      updated_at: 0,
    }),
  );
  store.patchState('job', { next_due_at: 50 });
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  fs.rmSync(root, { recursive: true, force: true });
});

describe('occurrence evidence', () => {
  it('keeps old rows readable and preserves all optional timing fields', () => {
    expect(RunRowSchema.parse({ at: 1, outcome: 'ok', summary: 'legacy' }).run_id).toBeUndefined();
    expect(RunRowSchema.parse(row)).toEqual(row);
  });
  it('uses original due, not pending_since, and records the last real gate reason', async () => {
    await deferBusyTask(store, (await store.load('job'))!, 100, false, 'capacity full');
    const first = (await store.load('job'))!.state;
    await deferBusyTask(store, (await store.load('job'))!, 200, false, 'user was active');
    const second = (await store.load('job'))!.state;
    expect(second.task_run_id).toBe(first.task_run_id);
    expect(second.task_scheduled_due_at).toBe(50);
    expect(second.task_pending_since).toBe(100);
    expect(admittedTiming(resolveOccurrence(second), 210, 240)).toMatchObject({
      run_id: first.task_run_id,
      scheduled_due_at: 50,
      admission_attempt_at: 210,
      admitted_at: 240,
      overdue_ms: 190,
      deferral_reason: 'user was active',
    });
  });
  it('does not label generic queue text as a gate reason', () => {
    expect(
      resolveOccurrence(
        JobStateSchema.parse({ task_pending_reason: 'waiting for model admission' }),
      ).deferral_reason,
    ).toBeUndefined();
  });
  it('run-now has no due unless consuming a pending occurrence', () => {
    const state = JobStateSchema.parse({ next_due_at: 50 });
    const timing = resolveOccurrence(state, true);
    expect(timing.scheduled_due_at).toBeUndefined();
    expect(
      resolveOccurrence({ ...state, ...pendingOccurrencePatch(timing), task_pending: true }, true)
        .scheduled_due_at,
    ).toBeUndefined();
    expect(resolveOccurrence({ ...state, task_pending: true }, true).scheduled_due_at).toBe(50);
  });
  it('pause/resume preserves an already-pending occurrence despite reseeding due', async () => {
    await deferBusyTask(store, (await store.load('job'))!, 100, false, 'busy');
    const before = (await store.load('job'))!;
    await store.setEnabled(before, false, new Date(200));
    await store.setEnabled((await store.load('job'))!, true, new Date(300));
    const after = (await store.load('job'))!.state;
    expect(after.next_due_at).toBeGreaterThan(300);
    expect(resolveOccurrence(after)).toEqual(resolveOccurrence(before.state));
  });
  it.each(['interval', 'daily'] as const)(
    'TTL skip preserves evidence before %s due advances',
    async (kind) => {
      const file = (await store.load('job'))!;
      if (kind === 'daily')
        await store.saveJob({ ...file.job, schedule: { kind: 'daily', at: '03:00' } });
      await deferBusyTask(store, (await store.load('job'))!, 100, false, 'busy');
      const original = (await store.load('job'))!.state;
      const append = store.appendRunOnce.bind(store);
      vi.spyOn(store, 'appendRunOnce').mockImplementation(async (id, result) => {
        const state = (await store.load(id))!.state;
        expect(state.next_due_at).toBe(50);
        expect(state.task_run?.finished_row).toEqual(result);
        return append(id, result);
      });
      await deferBusyTask(store, (await store.load('job'))!, 3 * 86_400_000, false, 'still busy');
      expect((await store.readRuns('job'))[0]).toMatchObject({
        run_id: original.task_run_id,
        scheduled_due_at: 50,
        deferral_reason: 'still busy',
        outcome: 'skipped',
      });
      expect((await store.load('job'))!.state.task_run).toBeNull();
    },
  );
  it('heartbeat preserves timing and a decided final row', async () => {
    let beat!: () => void;
    vi.spyOn(globalThis, 'setInterval').mockImplementation((callback) => {
      beat = callback as () => void;
      return 0 as unknown as ReturnType<typeof setInterval>;
    });
    store.patchState('job', {
      task_run: {
        heartbeat_at: null,
        started_at: 100,
        conversation_id: null,
        run_id: 'occurrence',
        scheduled_due_at: 50,
        finished_row: row,
      },
    });
    const stop = startTaskRunHeartbeat(
      store,
      'job',
      100,
      () => 'conversation',
      () => 1000,
    );
    const patch = store.patchTaskRun.bind(store);
    let patched!: () => void;
    const completed = new Promise<void>((resolve) => {
      patched = resolve;
    });
    vi.spyOn(store, 'patchTaskRun').mockImplementation((...args) => {
      const persisted = patch(...args);
      patched();
      return persisted;
    });
    beat();
    await completed;
    expect((await store.load('job'))!.state.task_run).toMatchObject({
      run_id: 'occurrence',
      scheduled_due_at: 50,
      finished_row: row,
      conversation_id: 'conversation',
      heartbeat_at: 1000,
    });
    await stop(false);
  });
});

describe('final row crash boundaries', () => {
  const cleanup = { last_run_at: 150, last_ok_at: 150, next_due_at: 500, consecutive_failures: 0 };
  it('never appends a completion whose snapshot lost marker ownership', async () => {
    const original = { heartbeat_at: null, started_at: 100, conversation_id: null, run_id: 'old' };
    store.patchState('job', { task_run: { ...original, started_at: 200, run_id: 'new' } });
    const append = vi.spyOn(store, 'appendRunOnce');
    await expect(persistRunCompletion(store, 'job', row, cleanup, original)).rejects.toThrow(
      'lost its durable marker',
    );
    expect(append).not.toHaveBeenCalled();
    expect((await store.load('job'))!.state).toMatchObject({
      next_due_at: 50,
      task_run: { started_at: 200, run_id: 'new' },
    });
  });
  it('keeps marker and old due on append failure, then recovers the exact final row', async () => {
    const append = vi.spyOn(store, 'appendRunOnce').mockRejectedValueOnce(new Error('disk full'));
    await expect(persistRunCompletion(store, 'job', row, cleanup)).rejects.toThrow('disk full');
    const failed = (await store.load('job'))!.state;
    expect(failed.next_due_at).toBe(50);
    expect(failed.last_ok_at).toBeNull();
    expect(failed.task_run?.finished_row).toEqual(row);
    append.mockRestore();
    await recoverInterruptedRuns(store, path.join(root, 'outbox'), () => 200_000);
    expect(await store.readRuns('job')).toEqual([row]);
    expect((await store.load('job'))!.state).toMatchObject({ ...cleanup, task_run: null });
    expect(
      fs.existsSync(path.join(root, 'outbox')) ? fs.readdirSync(path.join(root, 'outbox')) : [],
    ).toEqual([]);
  });
  it('append-before-cleanup crash deduplicates and applies the stored cleanup once', async () => {
    const finish = vi.spyOn(store, 'finishTaskRun').mockImplementationOnce(() => {
      throw new Error('crash before cleanup');
    });
    await expect(persistRunCompletion(store, 'job', row, cleanup)).rejects.toThrow(
      'crash before cleanup',
    );
    expect(await store.readRuns('job')).toEqual([row]);
    expect((await store.load('job'))!.state.next_due_at).toBe(50);
    finish.mockRestore();
    await recoverInterruptedRuns(store, path.join(root, 'outbox'), () => 200_000);
    await recoverInterruptedRuns(store, path.join(root, 'outbox'), () => 300_000);
    expect(await store.readRuns('job')).toEqual([row]);
    expect((await store.load('job'))!.state.next_due_at).toBe(500);
  });
  it('crash after admission retains timing and a failed recovery append leaves the marker', async () => {
    store.patchState('job', {
      task_run: {
        heartbeat_at: null,
        started_at: 100,
        conversation_id: null,
        ...admittedTiming(
          { run_id: 'occurrence', scheduled_due_at: 50, deferral_reason: 'capacity' },
          100,
          120,
        ),
      },
    });
    const append = vi.spyOn(store, 'appendRunOnce').mockRejectedValueOnce(new Error('unavailable'));
    expect(await recoverInterruptedRuns(store, path.join(root, 'outbox'), () => 200_000)).toEqual(
      new Set(),
    );
    expect((await store.load('job'))!.state.task_run).not.toBeNull();
    expect((await store.load('job'))!.state.next_due_at).toBe(50);
    append.mockRestore();
    await recoverInterruptedRuns(store, path.join(root, 'outbox'), () => 400_000);
    expect((await store.readRuns('job'))[0]).toMatchObject({
      run_id: 'occurrence',
      scheduled_due_at: 50,
      admitted_at: 120,
      overdue_ms: 70,
      deferral_reason: 'capacity',
      outcome: 'failed',
    });
  });
});
