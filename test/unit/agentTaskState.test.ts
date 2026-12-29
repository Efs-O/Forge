import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { JobStore } from '../../src/jobs/JobStore';
import {
  configBackupPath,
  recoverInterruptedRuns,
  snapshotConfig,
} from '../../src/jobs/agentTaskState';
import { JobSchema, type Job } from '../../src/jobs/jobSchema';

let root: string;
let store: JobStore;

beforeEach(async () => {
  root = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'forge-task-state-'));
  store = new JobStore(path.join(root, 'jobs'));
});

afterEach(async () => {
  await fs.promises.rm(root, { recursive: true, force: true });
});

describe('snapshotConfig (U07-02)', () => {
  it('copies config.yaml to the job backup', async () => {
    const configPath = path.join(root, 'config.yaml');
    await fs.promises.writeFile(configPath, 'models: []\n');
    const backup = await snapshotConfig(store, configPath, 'job');
    expect(backup).toBe(configBackupPath(store, 'job'));
    expect(await fs.promises.readFile(backup!, 'utf8')).toBe('models: []\n');
  });

  it('a missing config has nothing to back up', async () => {
    await expect(snapshotConfig(store, path.join(root, 'absent.yaml'), 'job')).resolves.toBe(
      undefined,
    );
  });

  it('an unreadable config fails the task instead of running without a backup', async () => {
    // A directory reads as EISDIR on every platform, standing in for EACCES.
    await expect(snapshotConfig(store, root, 'job')).rejects.toThrow(
      'Could not read config.yaml to back it up',
    );
  });

  it('a backup that cannot be written fails the task', async () => {
    const configPath = path.join(root, 'config.yaml');
    await fs.promises.writeFile(configPath, 'models: []\n');
    // A file where the state directory belongs makes mkdir fail.
    await fs.promises.mkdir(store.root, { recursive: true });
    await fs.promises.writeFile(path.join(store.root, 'state'), '');
    await expect(snapshotConfig(store, configPath, 'job')).rejects.toThrow(
      'Could not back up config.yaml',
    );
  });
});

describe('recoverInterruptedRuns', () => {
  const now = Date.parse('2026-01-01T04:00:00Z');
  /** A marker that stopped beating five minutes before `now`: stale by definition. */
  const marker = { started_at: now - 300_000, conversation_id: 'conv-1', heartbeat_at: null };
  const job = (id: string): Job =>
    JobSchema.parse({
      version: 1,
      id,
      name: id,
      schedule: { kind: 'interval', minutes: 15 },
      check: { kind: 'none' },
      on_change: { kind: 'notify' },
    });

  it('recovers the second job when the first job’s file cannot be read', async () => {
    await store.saveJob(job('first'));
    await store.saveJob(job('second'));
    store.patchState('first', { task_run: marker });
    store.patchState('second', { task_run: marker });
    // `store.load` throws on any read error that is not ENOENT, and one throw
    // used to end the whole tick. A directory where the definition belongs reads
    // as EISDIR on every platform, standing in for EPERM.
    const snapshots = await store.loadAll();
    await fs.promises.rm(path.join(store.root, 'first.json'));
    await fs.promises.mkdir(path.join(store.root, 'first.json'));

    const cleared = await recoverInterruptedRuns(
      store,
      path.join(store.root, 'outbox'),
      () => now,
      { jobs: snapshots, isOwn: () => false },
    );

    // The unreadable job keeps its marker — the conservative choice, and the next
    // tick tries again — while the other one is recovered all the way through.
    expect(cleared).toEqual(new Set(['second']));
    expect((await store.load('second'))?.state.task_run).toBeNull();
    const firstState = JSON.parse(
      await fs.promises.readFile(path.join(store.root, 'state', 'first.json'), 'utf8'),
    ) as { task_run: unknown };
    expect(firstState.task_run).not.toBeNull();
  });
});
