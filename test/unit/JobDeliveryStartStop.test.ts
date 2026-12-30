import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { JobDelivery } from '../../src/jobs/JobDelivery';
import type { Job } from '../../src/jobs/jobSchema';
import { ModelServerStartError } from '../../src/backend/ModelServerStartError';

/**
 * Three jobs each have a summary pending. When the model server will not start,
 * every summary would relaunch the same engine. The idle tick stops at the first
 * start failure and the next tick may try once again.
 */
let outboxDir: string;

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-12-30T04:00:00Z'));
  outboxDir = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-deliver-start-'));
});
afterEach(() => {
  vi.useRealTimers();
  fs.rmSync(outboxDir, { recursive: true, force: true });
});

const pendingJob = (id: string): Job =>
  ({
    id,
    name: `lane ${id}`,
    enabled: true,
    schedule: { kind: 'interval', minutes: 30 },
    check: { kind: 'disk_space', path: outboxDir, min_free_gb: 1 },
    on_change: { kind: 'summarize', focus: ['release_notes'] },
  }) as Job;

function storeOf(jobs: Job[]) {
  const state = {
    summary_pending: true,
    summary_failures: 0,
    summary_retry_at: null,
    last_observation: 'free space fell',
  };
  return {
    load: async (id: string) => {
      const job = jobs.find((candidate) => candidate.id === id);
      return job ? { job, state } : undefined;
    },
    loadAll: async () => jobs.map((job) => ({ job, state })),
    patchState: vi.fn(),
  };
}

describe('JobDelivery stops the idle tick on a model start failure', () => {
  it('one tick makes one start attempt, and the next tick tries once more', async () => {
    const summarize = vi.fn(async () => {
      throw new ModelServerStartError('"strata" was started but did not become reachable');
    });
    const delivery = new JobDelivery({
      store: storeOf([pendingJob('a'), pendingJob('b'), pendingJob('c')]) as never,
      outboxDir,
      notifyLocal: () => {},
      busy: () => undefined,
      summarize,
      now: () => Date.now(),
    });

    await delivery.processPendingSummaries();
    expect(summarize).toHaveBeenCalledTimes(1);

    await delivery.processPendingSummaries();
    expect(summarize).toHaveBeenCalledTimes(2);
  });
});
