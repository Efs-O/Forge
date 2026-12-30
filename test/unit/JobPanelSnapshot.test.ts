import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { defaultState, JobStore } from '../../src/jobs/JobStore';
import { JobSchema, JobStateSchema, type Job, type JobFile } from '../../src/jobs/jobSchema';
import { buildJobsPanelSnapshot, JOB_DETAIL_MAX_CHARS } from '../../src/jobs/jobPanelSnapshot';

let root: string;
let store: JobStore;

function job(overrides: Partial<Job> = {}): Job {
  return JobSchema.parse({
    version: 1,
    id: 'alpha',
    name: 'Alpha',
    enabled: true,
    wake: false,
    after: 'stay_awake',
    schedule: { kind: 'daily', at: '07:00' },
    check: { kind: 'none' },
    on_change: { kind: 'notify' },
    action: null,
    created_at: 100,
    updated_at: 0,
    ...overrides,
  });
}

/** A full state, so a test patches what it means to and inherits the rest. */
function state(over: Record<string, unknown> = {}) {
  return JobStateSchema.parse({ ...defaultState(), ...over });
}

/** Three jobs: two daily jobs that tie on the next run (the name breaks the
 *  tie) and one interval job that has never run, which has no next run. */
async function seedStore(target: JobStore): Promise<void> {
  await target.saveJob(job({ id: 'alpha', name: 'Alpha', created_at: 100 }));
  await target.saveJob(
    job({
      id: 'beta',
      name: 'Beta',
      created_at: 200,
      schedule: { kind: 'interval', minutes: 15 },
      action: { kind: 'agent_task', task: 'check the thing', report: 'always' },
    }),
  );
  await target.saveJob(job({ id: 'gamma', name: 'Gamma', created_at: 200 }));
}

beforeEach(async () => {
  root = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'forge-jobs-panel-'));
  store = new JobStore(root);
  await seedStore(store);
});

afterEach(async () => {
  await fs.promises.rm(root, { recursive: true, force: true });
});

describe('buildJobsPanelSnapshot', () => {
  it('sorts jobs soonest-first by next run time', async () => {
    const rows = await buildJobsPanelSnapshot(store);
    // alpha and gamma are both daily at 07:00, so they tie on the same next
    // run and the name breaks the tie; beta is an interval job that has never
    // run, which has no next run to anchor and goes last.
    expect(rows.map((row) => row.id)).toEqual(['alpha', 'gamma', 'beta']);
    expect(rows.map((row) => row.name)).toEqual(['Alpha', 'Gamma', 'Beta']);
  });

  it('orders daily, weekly and interval soonest-first, disabled and never-run last', async () => {
    vi.useFakeTimers();
    try {
      // Monday 23:00 local: the 23:30 daily job is still today, the 00:30 one
      // wraps past midnight to tomorrow, the weekly Monday job lands on the
      // next Monday, and the interval job is due fifteen minutes after its
      // last run at 22:55.
      vi.setSystemTime(new Date(2026, 0, 5, 23, 0, 0, 0));
      await store.saveJob(
        job({ id: 'daily', name: 'Daily job', schedule: { kind: 'daily', at: '23:30' } }),
      );
      await store.saveJob(
        job({ id: 'wrap', name: 'Wrap job', schedule: { kind: 'daily', at: '00:30' } }),
      );
      await store.saveJob(
        job({
          id: 'weekly',
          name: 'Weekly job',
          schedule: { kind: 'weekly', days: ['Mon'], at: '09:00' },
        }),
      );
      await store.saveJob(
        job({ id: 'interval', name: 'Interval job', schedule: { kind: 'interval', minutes: 15 } }),
      );
      await store.saveJob(
        job({
          id: 'paused',
          name: 'Paused job',
          enabled: false,
          schedule: { kind: 'daily', at: '01:00' },
        }),
      );
      await store.appendRun('interval', {
        at: Date.now() - 5 * 60_000,
        outcome: 'ok',
        summary: 'ran',
        delivered: 0,
      });
      const rows = await buildJobsPanelSnapshot(store);
      expect(rows.map((row) => row.id)).toEqual([
        'interval', // 23:10 today
        'daily', // 23:30 today
        'wrap', // 00:30 tomorrow — past midnight
        'alpha', // 07:00 tomorrow, tied with gamma: Alpha first
        'gamma',
        'weekly', // next Monday 09:00
        'beta', // no next run; then the unscheduled group in name order
        'paused',
      ]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('shows a never-run job its schedule and says it has not run', async () => {
    const [alpha] = await buildJobsPanelSnapshot(store);
    expect(alpha?.schedule).toBe('daily at 07:00');
    expect(alpha?.enabled).toBe(true);
    expect(alpha?.lastRun).toBeNull();
    expect(alpha?.lastOutcomeLabel).toBe('no runs yet');
    // The count behind the label, as a number: the panel's status dot and its
    // Jobs-tab badge decide from this, never from the wording of the label.
    expect(alpha?.consecutiveFailures).toBe(0);
    expect(alpha?.runningConversationId).toBeNull();
    // The row's tooltip is the same text `manage_jobs get` returns.
    expect(alpha?.description).toContain('status: enabled');
    expect(alpha?.description).toContain('schedule: daily at 07:00');
  });

  it('marks a paused job paused without losing its schedule', async () => {
    await store.saveJob(job({ id: 'alpha', enabled: false }));
    // A paused job has no place in the soonest-first order, so it is read by
    // id, never as the first row.
    const alpha = (await buildJobsPanelSnapshot(store)).find((row) => row.id === 'alpha');
    expect(alpha?.enabled).toBe(false);
    expect(alpha?.schedule).toBe('daily at 07:00');
    expect(alpha?.description).toContain('status: paused');
  });

  it('reads the newest run for its outcome and detail', async () => {
    const at = 1_700_000_000_000;
    await store.appendRun('beta', { at, outcome: 'ok', summary: 'ran fine', delivered: 0 });
    await store.appendRun('beta', {
      at: at + 1000,
      outcome: 'failed',
      summary: 'failed',
      error: 'the /unload patch does not apply',
      delivered: 0,
    });
    await store.saveState('beta', state({ last_run_at: at + 1000, consecutive_failures: 1 }));
    const rows = await buildJobsPanelSnapshot(store);
    const beta = rows.find((row) => row.id === 'beta')!;
    // The later row wins, and a failure's detail is its error, not its summary.
    expect(beta.lastRun).toEqual({
      at: at + 1000,
      outcome: 'failed',
      detail: 'the /unload patch does not apply',
    });
    expect(beta.lastOutcomeLabel).toBe('failing ×1');
    expect(beta.consecutiveFailures).toBe(1);
  });

  it('passes a skipped run through as skipped', async () => {
    await store.appendRun('alpha', {
      at: 1_700_000_000_000,
      outcome: 'skipped',
      summary: 'skipped: busy',
      delivered: 0,
    });
    const [alpha] = await buildJobsPanelSnapshot(store);
    expect(alpha?.lastRun?.outcome).toBe('skipped');
    expect(alpha?.lastRun?.detail).toBe('skipped: busy');
  });

  it('clips a long detail to the row limit, so one run cannot widen the panel', async () => {
    await store.appendRun('alpha', {
      at: 1_700_000_000_000,
      outcome: 'failed',
      summary: 'failed',
      error: 'x'.repeat(300),
      delivered: 0,
    });
    const [alpha] = await buildJobsPanelSnapshot(store);
    expect(alpha?.lastRun?.detail).toHaveLength(JOB_DETAIL_MAX_CHARS);
    expect(alpha?.lastRun?.detail.endsWith('…')).toBe(true);
  });

  it('names the running conversation only for an agent_task', async () => {
    const taskRun = { started_at: 1, conversation_id: 'conv-7', heartbeat_at: 1 };
    await store.saveState('beta', state({ task_run: taskRun }));
    await store.saveState('alpha', state({ task_run: taskRun }));
    const rows = await buildJobsPanelSnapshot(store);
    expect(rows.find((row) => row.id === 'beta')?.runningConversationId).toBe('conv-7');
    // `alpha` has no action, so a `task_run` marker on it means nothing: the
    // webview would otherwise show a job Running that no turn is streaming.
    expect(rows.find((row) => row.id === 'alpha')?.runningConversationId).toBeNull();
  });

  it('drops a job deleted between the listing and its own read', async () => {
    // The delete race the panel must not paper over: `loadAll` returns three
    // jobs, one is removed before the projection reads it, and the row is
    // dropped rather than shown stale or resurrected.
    class StoreDeletingAfterList extends JobStore {
      override async loadAll(): Promise<JobFile[]> {
        const listed = await super.loadAll();
        await this.delete(listed[2]!.job.id);
        return listed;
      }
    }
    const racing = new StoreDeletingAfterList(root);
    const rows = await buildJobsPanelSnapshot(racing);
    expect(rows.map((row) => row.id)).toEqual(['alpha', 'beta']);
    expect(await racing.load('gamma')).toBeUndefined();
  });

  it('rejects rather than returning a list that looks empty', async () => {
    class BrokenStore extends JobStore {
      override async loadAll(): Promise<JobFile[]> {
        throw new Error('EACCES: permission denied');
      }
    }
    await expect(buildJobsPanelSnapshot(new BrokenStore(root))).rejects.toThrow(
      'permission denied',
    );
  });
});
