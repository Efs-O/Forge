import { describe, expect, it } from 'vitest';
import { executeScheduledJob, type ScheduledJobRunDeps } from '../../src/jobs/jobRunLifecycle';
import { JobStateSchema, type Job, type JobFile } from '../../src/jobs/jobSchema';
import type { JobStore } from '../../src/jobs/JobStore';
import type { JobDelivery } from '../../src/jobs/JobDelivery';
import type { PowerControl } from '../../src/system/PowerControl';

/**
 * A check is async, so the definition the run began with can be older than the
 * file on disk by the time the run is recorded. `recordHealthyRun` re-reads it
 * for that reason; these tests pin what the re-read is used for.
 */

const CHECKED_AT = new Date('2026-11-13T12:00:00Z');

function makeDeps(
  store: JobStore,
  overrides: Partial<ScheduledJobRunDeps> = {},
): ScheduledJobRunDeps {
  return {
    store,
    power: {
      holdAwake: () => ({ dispose: () => undefined }),
    } as unknown as PowerControl,
    delivery: {
      deliverForChange: async () => ({ delivered: 0, summaryPending: false }),
      liveCheckTarget: async () => undefined,
      deliver: async () => undefined,
    } as unknown as JobDelivery,
    now: () => CHECKED_AT,
    runCheck: async () => ({ observation: null, changed: false, summary: 'nothing new' }),
    applyBackoff: async () => undefined,
    hasModelRunner: () => true,
    queueModelAction: () => undefined,
    ...overrides,
  };
}

function jobOf(overrides: Partial<Job> = {}): Job {
  return {
    id: 'lane-1',
    name: 'lane 1',
    enabled: true,
    wake: false,
    schedule: { kind: 'interval', minutes: 30 },
    check: { kind: 'none' },
    on_change: { kind: 'notify' },
    ...overrides,
  } as unknown as Job;
}

function storeOf(
  liveJob: Job,
  patches: Array<Record<string, unknown>>,
  state = JobStateSchema.parse({}),
): JobStore {
  return {
    load: async () => ({ job: liveJob, state }),
    appendRun: async () => undefined,
    patchState: (_id: string, patch: Record<string, unknown>) => {
      patches.push(patch);
    },
  } as unknown as JobStore;
}

describe('the reschedule after a healthy run', () => {
  /**
   * The owner widened the schedule while the check was in flight. The next run
   * must wait by the schedule they saved; reading it off the definition the run
   * started with ran it again half an hour later, on the old cadence, forever.
   */
  it('reschedules from the schedule saved during the check, not the one the run began with', async () => {
    const started = jobOf();
    const saved = jobOf({ schedule: { kind: 'interval', minutes: 60 } });
    const patches: Array<Record<string, unknown>> = [];

    await executeScheduledJob(
      { job: started, state: JobStateSchema.parse({}) } as JobFile,
      false,
      false,
      makeDeps(storeOf(saved, patches)),
    );

    expect(patches.at(-1)?.next_due_at).toBe(CHECKED_AT.getTime() + 60 * 60_000);
  });
});
