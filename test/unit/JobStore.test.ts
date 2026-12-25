import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { JobStore } from '../../src/jobs/JobStore';
import { JobSchema, type Job } from '../../src/jobs/jobSchema';
import { writeOutboxItem } from '../../src/jobs/JobOutbox';

let root: string;
let store: JobStore;

function job(overrides: Partial<Job> = {}): Job {
  return JobSchema.parse({
    version: 1,
    id: 'disk',
    name: 'Disk',
    enabled: true,
    wake: false,
    after: 'stay_awake',
    schedule: { kind: 'interval', minutes: 15 },
    check: { kind: 'disk_space', path: 'C:\\', min_free_gb: 10 },
    on_change: { kind: 'notify' },
    action: null,
    created_at: 0,
    updated_at: 0,
    ...overrides,
  });
}

beforeEach(async () => {
  root = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'forge-jobs-store-'));
  store = new JobStore(root);
});

afterEach(async () => {
  JobStore.setQuarantineNotifier(undefined);
  await fs.promises.rm(root, { recursive: true, force: true });
});

describe('JobStore', () => {
  it('saves and loads a job, giving a default state when none exists', async () => {
    await store.saveJob(job());
    const loaded = await store.load('disk');
    expect(loaded?.job.name).toBe('Disk');
    expect(loaded?.state.next_due_at).toBeNull();
    expect(loaded?.state.consecutive_failures).toBe(0);
  });

  it('persists state in a separate file from the definition', async () => {
    await store.saveJob(job());
    await store.saveState('disk', {
      last_run_at: 1,
      last_ok_at: 1,
      last_observation: 'x',
      consecutive_failures: 2,
      next_due_at: 99,
      conversation_id: null,
      summary_pending: false,
    });
    // The definition file has no state; the state file does.
    const defRaw = await fs.promises.readFile(path.join(root, 'disk.json'), 'utf8');
    expect(defRaw).not.toContain('next_due_at');
    const stateRaw = await fs.promises.readFile(path.join(root, 'state', 'disk.json'), 'utf8');
    expect(stateRaw).toContain('next_due_at');
    expect((await store.load('disk'))!.state.consecutive_failures).toBe(2);
  });

  it('quarantines a malformed job file and keeps the scheduler loadable', async () => {
    await store.ensureDirs();
    const bad = path.join(root, 'bad.json');
    await fs.promises.writeFile(bad, '{not json');
    await expect(store.loadAll()).resolves.toEqual([]);
    await expect(fs.promises.access(bad)).rejects.toThrow();
    const quarantined = (await fs.promises.readdir(root)).find((name) =>
      name.startsWith('bad.json.corrupt-'),
    );
    expect(quarantined).toBeDefined();
  });

  it('quarantine removes the orphaned artifacts and notifies the owner', async () => {
    await store.ensureDirs();
    await store.saveJob(job());
    await fs.promises.writeFile(path.join(root, 'bad.json'), '{not json');
    await fs.promises.writeFile(path.join(root, 'state', 'bad.json'), '{}');
    await fs.promises.writeFile(path.join(root, 'runs', 'bad.jsonl'), '{"ok":true}\n');
    await fs.promises.writeFile(path.join(root, 'run_requests', 'bad'), '');
    await fs.promises.writeFile(path.join(root, 'state', 'bad.config.bak'), 'old config');
    await fs.promises.mkdir(path.join(root, 'staged'), { recursive: true });
    await fs.promises.writeFile(path.join(root, 'staged', 'bad.json'), '{"staged_at":1}');
    await writeOutboxItem(store.outboxDir, 'bad', 'Weekly check', 'text', 100);
    const seen: string[] = [];
    JobStore.setQuarantineNotifier((name, reason) => seen.push(`${name}: ${reason}`));
    const loaded = await store.loadAll();
    expect(loaded.map((file) => file.job.id)).toEqual(['disk']);
    const quarantined = (await fs.promises.readdir(root)).find((name) =>
      name.startsWith('bad.json.corrupt-'),
    );
    expect(quarantined).toBeDefined();
    const orphans = [
      'state/bad.json',
      'runs/bad.jsonl',
      'run_requests/bad',
      'state/bad.config.bak',
      'staged/bad.json',
    ];
    for (const orphan of orphans) {
      await expect(fs.promises.access(path.join(root, orphan))).rejects.toThrow();
    }
    expect(await fs.promises.readdir(store.outboxDir)).toHaveLength(0);
    expect(seen).toHaveLength(1);
    expect(seen[0]).toContain('bad.json');
    expect(seen[0]).toContain('invalid JSON');
  });

  it('a corrupt state file falls back to the default state', async () => {
    await store.saveJob(job());
    await store.ensureDirs();
    await fs.promises.writeFile(path.join(root, 'state', 'disk.json'), 'garbage');
    const loaded = await store.load('disk');
    expect(loaded?.state.next_due_at).toBeNull();
  });

  it('patchState updates only the patched field, preserving the rest', async () => {
    await store.saveJob(job());
    await store.saveState('disk', {
      last_run_at: 100,
      last_ok_at: 100,
      last_observation: 'obs',
      consecutive_failures: 2,
      next_due_at: 500,
      conversation_id: null,
      summary_pending: true,
    });
    // Patch only conversation_id; the other fields must survive.
    store.patchState('disk', { conversation_id: 'conv-9' });
    const loaded = (await store.load('disk'))!;
    expect(loaded.state.conversation_id).toBe('conv-9');
    expect(loaded.state.last_run_at).toBe(100);
    expect(loaded.state.consecutive_failures).toBe(2);
    expect(loaded.state.next_due_at).toBe(500);
    expect(loaded.state.summary_pending).toBe(true);
  });

  it('patchState works when no state file exists yet', async () => {
    await store.saveJob(job());
    store.patchState('disk', { conversation_id: 'conv-1' });
    expect((await store.load('disk'))?.state.conversation_id).toBe('conv-1');
    // The rest of the state is the default.
    expect((await store.load('disk'))?.state.last_run_at).toBeNull();
  });

  it('a write cannot revive the artifacts of a job another window deleted', async () => {
    await store.saveJob(job());
    store.patchState('disk', { last_run_at: 1 });
    await store.appendRun('disk', { at: 1, outcome: 'ok', summary: 'ran', delivered: 0 });
    // A second store over the same root is another window: its `deletedJobs`
    // set is its own, so this one still believes the job is alive.
    await new JobStore(root).delete('disk');

    store.patchState('disk', { last_run_at: 2 });
    await store.saveState('disk', { last_run_at: 3, consecutive_failures: 0 });
    await store.appendRun('disk', { at: 4, outcome: 'ok', summary: 'ran', delivered: 0 });

    expect(fs.existsSync(path.join(root, 'state', 'disk.json'))).toBe(false);
    expect(fs.existsSync(path.join(root, 'runs', 'disk.jsonl'))).toBe(false);
    expect(await store.load('disk')).toBeUndefined();
  });

  it('patchState treats malformed state as the default, like load does', async () => {
    await store.saveJob(job());
    const stateFile = path.join(root, 'state', 'disk.json');
    await fs.promises.writeFile(stateFile, '{ not json', 'utf8');

    store.patchState('disk', { conversation_id: 'conv-1' });

    const loaded = (await store.load('disk'))!;
    expect(loaded.state).toEqual({
      last_run_at: null,
      last_ok_at: null,
      last_observation: null,
      consecutive_failures: 0,
      next_due_at: null,
      conversation_id: 'conv-1',
      summary_pending: false,
      summary_failures: 0,
      summary_retry_at: null,
      task_run: null,
      task_run_id: null,
      task_scheduled_due_at: null,
      task_pending: false,
      task_pending_reason: null,
      task_pending_since: null,
      task_pending_observation: null,
    });
  });

  it('loadAll returns jobs in a deterministic order (creation, then id)', async () => {
    // Write in an order that is not the canonical one; the store must not rely
    // on readdir order (which is platform-dependent).
    await store.saveJob(job({ id: 'zeta', name: 'Zeta', created_at: 3 }));
    await store.saveJob(job({ id: 'alpha', name: 'Alpha', created_at: 1 }));
    await store.saveJob(job({ id: 'mid', name: 'Mid', created_at: 2 }));
    const all = await store.loadAll();
    expect(all.map((jf) => jf.job.id)).toEqual(['alpha', 'mid', 'zeta']);
    // A tie on created_at breaks by id.
    await store.saveJob(job({ id: 'tie-a', name: 'Tie A', created_at: 5 }));
    await store.saveJob(job({ id: 'tie-b', name: 'Tie B', created_at: 5 }));
    const ties = (await store.loadAll())
      .filter((jf) => jf.job.created_at === 5)
      .map((jf) => jf.job.id);
    expect(ties).toEqual(['tie-a', 'tie-b']);
  });
});

describe('JobStore run log', () => {
  it('appends run rows only; they are never rewritten', async () => {
    await store.saveJob(job());
    const row = (at: number) => ({
      at,
      late: false,
      outcome: 'ok' as const,
      changed: false,
      summary: 'ran',
      delivered: 0,
    });
    await store.appendRun('disk', row(1));
    await store.appendRun('disk', row(2));
    await store.appendRun('disk', row(3));
    const runs = await store.readRuns('disk');
    expect(runs).toHaveLength(3);
    expect(runs.map((r) => r.at)).toEqual([1, 2, 3]);
  });

  it('readRuns returns empty when there is no log yet', async () => {
    expect(await store.readRuns('disk')).toEqual([]);
  });

  it('a run row that violates the schema is rejected', async () => {
    await store.saveJob(job());
    await expect(
      store.appendRun('disk', { at: 1, outcome: 'bogus', summary: 'x' } as never),
    ).rejects.toThrow();
  });

  it('skips a malformed run row without hiding later valid rows', async () => {
    await store.ensureDirs();
    await fs.promises.writeFile(
      path.join(root, 'runs', 'disk.jsonl'),
      '{"at":1,"outcome":"ok","changed":false,"summary":"first","delivered":0}\n' +
        '{torn row}\n' +
        '{"at":3,"outcome":"ok","changed":false,"summary":"third","delivered":0}\n',
      'utf8',
    );
    expect((await store.readRuns('disk')).map((row) => row.at)).toEqual([1, 3]);
  });
});

describe('JobStore delete', () => {
  it('removes the definition, state, and run log', async () => {
    await store.saveJob(job());
    await store.saveState('disk', {
      last_run_at: 1,
      last_ok_at: 1,
      last_observation: null,
      consecutive_failures: 0,
      next_due_at: null,
      conversation_id: null,
      summary_pending: false,
    });
    await store.appendRun('disk', {
      at: 1,
      late: false,
      outcome: 'ok',
      changed: false,
      summary: 'ran',
      delivered: 0,
    });
    await store.delete('disk');
    expect(await store.load('disk')).toBeUndefined();
    expect(await store.readRuns('disk')).toEqual([]);
    await expect(fs.promises.access(path.join(root, 'state', 'disk.json'))).rejects.toThrow();
  });

  it('delete is idempotent for a job that never existed', async () => {
    await expect(store.delete('ghost')).resolves.toBeUndefined();
  });

  it('a definition restored after delete (Undo) takes writes again', async () => {
    await store.saveJob(job());
    const defFile = path.join(root, 'disk.json');
    const defText = fs.readFileSync(defFile, 'utf8');
    await store.appendRun('disk', {
      at: 1,
      late: false,
      outcome: 'ok',
      changed: false,
      summary: 'first',
      delivered: 0,
    });
    await store.delete('disk');
    // Turn Undo puts the definition back. The in-memory delete mark must stop
    // swallowing this job's state and run writes until the window reloads.
    fs.writeFileSync(defFile, defText);
    await store.saveState('disk', { last_run_at: 2, consecutive_failures: 0 });
    await store.appendRun('disk', {
      at: 3,
      late: false,
      outcome: 'ok',
      changed: false,
      summary: 'second',
      delivered: 0,
    });
    expect(await fs.promises.readFile(path.join(root, 'state', 'disk.json'), 'utf8')).toContain(
      '"last_run_at": 2',
    );
    expect(await store.readRuns('disk')).toEqual([expect.objectContaining({ at: 3 })]);
  });

  it('removes a staged llamacpp_update build, so a deleted job cannot still switch', async () => {
    await store.saveJob(job());
    const stagedDir = path.join(root, 'staged');
    await fs.promises.mkdir(stagedDir, { recursive: true });
    await fs.promises.writeFile(
      path.join(stagedDir, 'disk.json'),
      JSON.stringify({
        job_id: 'disk',
        tag: 'b10991',
        new_binary: 'C:\\x\\llama-server.exe',
        old_binary: 'C:\\old\\llama-server.exe',
        assets: [],
        staged_at: Date.now(),
        switch_pending: true,
        mode: 'apply',
      }),
      'utf8',
    );

    await store.delete('disk');

    // processPendingSwitches enumerates staged/ directly and never consults the
    // store, so a leftover file here would still rewrite llama_server.binary
    // and restart the backend for a job the user just deleted.
    await expect(fs.promises.access(path.join(stagedDir, 'disk.json'))).rejects.toThrow();
  });

  it('removes a pending outbox notification', async () => {
    await store.saveJob(job());
    await fs.promises.mkdir(store.outboxDir, { recursive: true });
    await fs.promises.writeFile(
      path.join(store.outboxDir, 'disk.json'),
      JSON.stringify({
        job_id: 'disk',
        name: 'Disk',
        text: 'Job "Disk": something',
        changed_at: 1,
        earlier_count: 0,
        first_undelivered_at: 1,
      }),
      'utf8',
    );

    await store.delete('disk');

    await expect(fs.promises.access(path.join(store.outboxDir, 'disk.json'))).rejects.toThrow();
  });

  /**
   * The cross-phase guard. Every high-severity defect in the jobs audit lived in
   * a seam between two phases, and this one — B2's `delete` not knowing about
   * B5's `staged/` — is the shape this test exists to stop repeating.
   *
   * It enumerates the jobs root with `readdir` instead of naming directories, so
   * a LATER phase that invents a new per-job directory fails this EARLIER
   * phase's test until someone wires it into `delete`. That is the point: the
   * check has to come from the filesystem, not from a list a new phase can
   * forget to update.
   */
  it('leaves nothing behind in ANY directory under the jobs root', async () => {
    await store.saveJob(job());
    await store.saveState('disk', {
      last_run_at: 1,
      last_ok_at: 1,
      last_observation: '{}',
      consecutive_failures: 0,
      next_due_at: 1,
      conversation_id: null,
      summary_pending: false,
    });
    await store.appendRun('disk', {
      at: 1,
      late: false,
      outcome: 'ok',
      changed: false,
      summary: 'ran',
      delivered: 0,
    });
    await store.requestRun('disk');
    await fs.promises.mkdir(path.join(root, 'state'), { recursive: true });
    await fs.promises.writeFile(path.join(root, 'state', 'disk.config.bak'), 'config', 'utf8');
    // Every other per-job directory the feature writes, discovered rather than
    // assumed: seed each with a file named for the job.
    for (const dir of ['staged', 'outbox']) {
      await fs.promises.mkdir(path.join(root, dir), { recursive: true });
      await fs.promises.writeFile(path.join(root, dir, 'disk.json'), '{}', 'utf8');
    }

    await store.delete('disk');

    const survivors: string[] = [];
    const findSurvivors = async (dir: string, relative = ''): Promise<void> => {
      for (const entry of await fs.promises.readdir(dir, { withFileTypes: true })) {
        const childRelative = path.join(relative, entry.name);
        if (entry.isDirectory()) await findSurvivors(path.join(dir, entry.name), childRelative);
        else if (entry.name.includes('disk')) survivors.push(childRelative);
      }
    };
    await findSurvivors(root);
    expect(survivors).toEqual([]);
  });
});

describe('JobStore setEnabled', () => {
  const now = new Date(2026, 9, 2, 2, 30);
  const daily = { kind: 'daily', at: '08:00' } as const;

  async function resumeWith(due: number | null): Promise<number | null> {
    await store.saveJob(job({ enabled: false, schedule: daily }));
    const loaded = (await store.load('disk'))!;
    await store.saveState('disk', { ...loaded.state, next_due_at: due });
    await store.setEnabled((await store.load('disk'))!, true, now);
    const after = (await store.load('disk'))!;
    expect(after.job.enabled).toBe(true);
    return after.state.next_due_at;
  }

  it('moves a past slot to the next scheduled time instead of firing it', async () => {
    const past = new Date(2026, 9, 1, 8, 0).getTime();
    expect(await resumeWith(past)).toBe(new Date(2026, 9, 2, 8, 0).getTime());
    expect(await resumeWith(null)).toBe(new Date(2026, 9, 2, 8, 0).getTime());
  });

  it('keeps a slot still in the future', async () => {
    const future = new Date(2026, 9, 3, 8, 0).getTime();
    expect(await resumeWith(future)).toBe(future);
  });

  it('pausing leaves the state alone', async () => {
    await store.saveJob(job({ schedule: daily }));
    const loaded = (await store.load('disk'))!;
    await store.saveState('disk', { ...loaded.state, next_due_at: 5 });
    await store.setEnabled((await store.load('disk'))!, false, now);
    const after = (await store.load('disk'))!;
    expect(after.job.enabled).toBe(false);
    expect(after.state.next_due_at).toBe(5);
  });

  /**
   * Pause and resume take a `JobFile` the caller loaded earlier, and a pause can
   * be in flight while the owner saves an edit from another window. Writing the
   * caller's copy back used to undo that edit — name, schedule and any other
   * field the pause never touched.
   */
  it('keeps an edit another window saved while the pause was in flight', async () => {
    await store.saveJob(job({ name: 'before', schedule: daily }));
    const stale = (await store.load('disk'))!;
    await store.saveJob({
      ...stale.job,
      name: 'after',
      schedule: { kind: 'interval', minutes: 45 },
    });

    await store.setEnabled(stale, false, now);

    const after = (await store.load('disk'))!;
    expect(after.job.enabled).toBe(false);
    expect(after.job.name).toBe('after');
    expect(after.job.schedule).toEqual({ kind: 'interval', minutes: 45 });
  });

  it("resumes on the schedule that is saved, not the caller's stale copy", async () => {
    await store.saveJob(job({ enabled: false, schedule: { kind: 'interval', minutes: 45 } }));
    const stale = (await store.load('disk'))!;
    await store.saveJob({ ...stale.job, schedule: daily });

    await store.setEnabled(stale, true, now);

    const after = (await store.load('disk'))!;
    expect(after.job.enabled).toBe(true);
    expect(after.state.next_due_at).toBe(new Date(2026, 9, 2, 8, 0).getTime());
  });

  it('a resume whose state write loses to another window leaves the job paused', async () => {
    // The 2026-11-22 `strata-update` resume: Windows refused the state rename
    // (`EPERM … held by 30544 Visual Studio Code`) after the definition had
    // already been written, so the refusal read as a failed resume while the
    // job was in fact enabled with a stale `next_due_at`.
    await store.saveJob(job({ enabled: false, schedule: daily }));
    const loaded = (await store.load('disk'))!;
    const spy = vi.spyOn(store, 'patchState').mockImplementation(() => {
      throw new Error(
        "EPERM: operation not permitted, rename 'state/.disk.json.forge-x.tmp' -> 'state/disk.json'",
      );
    });
    await expect(store.setEnabled(loaded, true, now)).rejects.toThrow('operation not permitted');
    spy.mockRestore();
    expect((await store.load('disk'))!.job.enabled).toBe(false);
  });
});

describe('JobStore local change listeners', () => {
  it('notifies after every durable write, and stops when unsubscribed', async () => {
    const seen: number[] = [];
    const stop = store.addLocalChangeListener(() => seen.push(seen.length + 1));
    await store.saveJob(job());
    store.patchState('disk', { last_run_at: 1 });
    await store.appendRun('disk', { at: 1, outcome: 'ok', summary: 'ran', delivered: 0 });
    await store.saveState('disk', { last_run_at: 2, consecutive_failures: 0 });
    await store.delete('disk');
    // Definition, state patch, run row, state write, delete: five writes.
    expect(seen).toHaveLength(5);
    stop();
    await store.saveJob(job({ updated_at: 5 }));
    expect(seen).toHaveLength(5);
  });

  it('keeps the panel listener independent of the scheduler watch', async () => {
    // The scheduler owns `watch()` and its single callback. The sessions panel
    // subscribes here instead, so a panel opening or closing can never replace
    // or cancel what makes jobs fire — and the scheduler releasing its watcher
    // must not stop the panel from hearing about writes in this process.
    await store.saveJob(job());
    const scheduler: string[] = [];
    store.watch(() => scheduler.push('tick'));
    const panel: string[] = [];
    const stop = store.addLocalChangeListener(() => panel.push('tick'));
    store.patchState('disk', { last_run_at: 1 });
    expect(panel).toHaveLength(1);
    store.unwatch();
    store.patchState('disk', { last_run_at: 2 });
    expect(panel).toHaveLength(2);
    stop();
    store.patchState('disk', { last_run_at: 3 });
    expect(panel).toHaveLength(2);
  });

  it('a second watch() closes the first watcher instead of leaking it', async () => {
    // jobsSetup retries `startIfEnabled` after a scheduler start that failed,
    // and `watch()` used to overwrite `this.watcher`: the first fs.FSWatcher and
    // its debounce timer stayed alive for the life of the window, and a write
    // to the jobs directory fired the stale callback as well as the new one.
    store.watch(() => undefined);
    const first = (store as unknown as { watcher?: fs.FSWatcher }).watcher;
    expect(typeof first?.close).toBe('function');
    const close = vi.spyOn(first!, 'close');
    store.watch(() => undefined);
    const second = (store as unknown as { watcher?: fs.FSWatcher }).watcher;
    expect(close).toHaveBeenCalledOnce();
    expect(second).not.toBe(first);
    store.unwatch();
  });

  it('a listener that throws cannot fail the write that triggered it', async () => {
    store.addLocalChangeListener(() => {
      throw new Error('the panel blew up');
    });
    await store.saveJob(job());
    expect((await store.load('disk'))?.job.name).toBe('Disk');
  });
});
