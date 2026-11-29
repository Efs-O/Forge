import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { JobStore } from '../../src/jobs/JobStore';
import { appendRunRowOnce } from '../../src/jobs/jobRunLog';
import { JobSchema, type RunRow } from '../../src/jobs/jobSchema';

let root: string;
let store: JobStore;
const row = (run_id?: string): RunRow => ({
  ...(run_id ? { run_id } : {}),
  at: 1,
  late: false,
  outcome: 'ok',
  changed: false,
  summary: 'done',
  delivered: 0,
});
beforeEach(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-run-log-'));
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
      on_change: { kind: 'notify' },
      created_at: 0,
      updated_at: 0,
    }),
  );
});
afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(root, { recursive: true, force: true });
});

describe('durable run log serialization', () => {
  it('deduplicates one occurrence across concurrent store instances', async () => {
    const other = new JobStore(root);
    expect(
      await Promise.all([
        store.appendRunOnce('job', row('one')),
        other.appendRunOnce('job', row('one')),
      ]),
    ).toEqual([true, false]);
    expect(await store.readRuns('job')).toEqual([row('one')]);
    expect(fs.readdirSync(path.join(root, 'runs'))).toEqual(['job.jsonl']);
  });
  it('retains distinct occurrence ids and legacy rows without ids', async () => {
    const other = new JobStore(root);
    await Promise.all([
      store.appendRunOnce('job', row('one')),
      other.appendRunOnce('job', row('two')),
    ]);
    await store.appendRun('job', row());
    await other.appendRun('job', row());
    expect(await store.readRuns('job')).toEqual([row('one'), row('two'), row(), row()]);
  });
  it('a deleted definition cannot revive logs in another window', async () => {
    const other = new JobStore(root);
    await store.appendRunOnce('job', row('one'));
    await store.delete('job');
    expect(await other.appendRunOnce('job', row('two'))).toBe(false);
    expect(fs.readdirSync(path.join(root, 'runs'))).toEqual([]);
    expect(await other.load('job')).toBeUndefined();
  });
  it('separates a torn last row from the new complete append', async () => {
    fs.writeFileSync(path.join(root, 'runs', 'job.jsonl'), '{"run_id":"torn');
    await store.appendRunOnce('job', row('one'));
    expect(await store.readRuns('job')).toEqual([row('one')]);
  });
  it('re-fsyncs an existing id before treating a failed fsync as durable', async () => {
    const spy = vi.fn(fs.fsyncSync).mockImplementationOnce(() => {
      throw new Error('fsync failed');
    });
    expect(() => appendRunRowOnce(root, 'job', row('one'), () => true, spy)).toThrow(
      'fsync failed',
    );
    expect(appendRunRowOnce(root, 'job', row('one'), () => true, spy)).toBe(false);
    expect(spy).toHaveBeenCalledTimes(2);
    expect(await store.readRuns('job')).toEqual([row('one')]);
  });
});
