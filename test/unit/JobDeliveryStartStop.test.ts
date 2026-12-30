import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { JobDelivery } from '../../src/jobs/JobDelivery';
import type { Job } from '../../src/jobs/jobSchema';
import { ModelServerStartError } from '../../src/backend/ModelServerStartError';
import { StarterUnreachableError } from '../../src/llm/RemoteStarterHttp';

/**
 * Three jobs each have a summary pending, and all of them need the same model.
 * When the model is unavailable, every attempt relaunches the engine or dials
 * the laptop's starter again. The whole queue waits on the backoff, so the
 * ticks in between make no attempt at all.
 */
let outboxDir: string;

const T0 = new Date('2026-12-30T04:00:00Z').getTime();
const SECOND = 1_000;
const TICK_MS = 30 * SECOND;
/** The per-job schedule's first step (`SUMMARY_RETRY_BASE_MS`). */
const BASE_MS = 60 * SECOND;

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(T0);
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

/** A store that keeps each job's state between ticks, as the real one does. */
function storeOf(jobs: Job[]) {
  const states = new Map<string, Record<string, unknown>>(
    jobs.map((job) => [
      job.id,
      {
        summary_pending: true,
        summary_failures: 0,
        summary_retry_at: null,
        last_observation: 'free space fell',
      },
    ]),
  );
  return {
    load: async (id: string) => {
      const job = jobs.find((candidate) => candidate.id === id);
      return job ? { job, state: states.get(id) ?? {} } : undefined;
    },
    loadAll: async () => jobs.map((job) => ({ job, state: states.get(job.id) ?? {} })),
    patchState: vi.fn((id: string, patch: Record<string, unknown>) => {
      Object.assign(states.get(id) ?? {}, patch);
    }),
  };
}

function deliveryWith(
  summarize: () => Promise<string>,
  jobs: Job[],
  notices: string[] = [],
): JobDelivery {
  return new JobDelivery({
    store: storeOf(jobs) as never,
    outboxDir,
    notifyLocal: (message) => notices.push(message),
    busy: () => undefined,
    summarize,
    now: () => Date.now(),
  });
}

/** Run one idle tick, then move the clock on by `ms`. */
async function tickThen(delivery: JobDelivery, ms: number): Promise<void> {
  await delivery.processPendingSummaries();
  await vi.advanceTimersByTimeAsync(ms);
}

describe('JobDelivery holds the whole queue after a model-unavailable failure', () => {
  it('a model server that will not start: one attempt until the queue backoff expires', async () => {
    const summarize = vi.fn(async () => {
      throw new ModelServerStartError('"strata" was started but did not become reachable');
    });
    const delivery = deliveryWith(summarize, [pendingJob('a'), pendingJob('b'), pendingJob('c')]);

    // Clock values are offsets from T0. The first tick (+0 s) tries job a and
    // fails. Ticks at +30 s and +59 s sit inside the 60 s backoff: no attempt
    // for any of the three jobs.
    await tickThen(delivery, TICK_MS); // tick at +0 s, then clock at +30 s
    expect(summarize).toHaveBeenCalledTimes(1);
    await tickThen(delivery, TICK_MS - SECOND); // tick at +30 s, clock +59 s
    expect(summarize).toHaveBeenCalledTimes(1);
    await tickThen(delivery, SECOND); // tick at +59 s, clock +60 s
    expect(summarize).toHaveBeenCalledTimes(1);
    // At +60 s the backoff has expired: one attempt, which fails again. The
    // second failure doubles the wait to 120 s, so the tick at +179 s waits.
    await tickThen(delivery, 2 * BASE_MS - SECOND); // tick at +60 s, clock +179 s
    expect(summarize).toHaveBeenCalledTimes(2);
    await tickThen(delivery, SECOND); // tick at +179 s, clock +180 s
    expect(summarize).toHaveBeenCalledTimes(2);
    await delivery.processPendingSummaries(); // tick at +180 s: the next attempt
    expect(summarize).toHaveBeenCalledTimes(3);
  });

  it('an unreachable laptop starter: the same queue hold', async () => {
    const summarize = vi.fn(async () => {
      throw new StarterUnreachableError('Desktop model starter not reachable', 'ECONNRESET', true);
    });
    const delivery = deliveryWith(summarize, [pendingJob('a'), pendingJob('b'), pendingJob('c')]);

    await tickThen(delivery, TICK_MS);
    expect(summarize).toHaveBeenCalledTimes(1);
    await tickThen(delivery, TICK_MS);
    expect(summarize).toHaveBeenCalledTimes(1);
    await delivery.processPendingSummaries();
    expect(summarize).toHaveBeenCalledTimes(2);
  });
});
describe('the queue hold clears when a delivery succeeds', () => {
  const unavailable = () =>
    new ModelServerStartError('"strata" was started but did not become reachable');

  it('the next model-unavailable failure waits the base delay again, not the doubled one', async () => {
    const summarize = vi.fn(async (): Promise<string> => {
      throw unavailable();
    });
    summarize
      .mockRejectedValueOnce(unavailable()) // +0 s: job a fails, hold to +60 s
      .mockResolvedValueOnce('ok') // +60 s: job a succeeds, the hold clears
      .mockRejectedValueOnce(unavailable()); // +60 s: job b fails, base hold to +120 s
    const delivery = deliveryWith(summarize, [pendingJob('a'), pendingJob('b'), pendingJob('c')]);

    await tickThen(delivery, TICK_MS); // tick at +0 s, clock at +30 s
    expect(summarize).toHaveBeenCalledTimes(1);
    await delivery.processPendingSummaries(); // +30 s: inside the hold
    expect(summarize).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(TICK_MS); // clock at +60 s
    await delivery.processPendingSummaries(); // +60 s: a succeeds, b fails
    expect(summarize).toHaveBeenCalledTimes(3);
    await vi.advanceTimersByTimeAsync(BASE_MS - SECOND); // clock at +119 s
    await delivery.processPendingSummaries(); // +119 s: inside the base hold
    expect(summarize).toHaveBeenCalledTimes(3);
    await vi.advanceTimersByTimeAsync(SECOND); // clock at +120 s
    await delivery.processPendingSummaries(); // +120 s: the base hold has expired
    expect(summarize).toHaveBeenCalledTimes(4);
  });

  it('a delivery that succeeds clears the hold, even when the clock steps back past it', async () => {
    const jobs = [pendingJob('a'), pendingJob('c')];
    const summarize = vi.fn(async (): Promise<string> => {
      throw unavailable();
    });
    summarize
      .mockRejectedValueOnce(unavailable()) // +0 s: job a fails, hold to +60 s
      .mockResolvedValueOnce('ok') // +60 s: job a succeeds, the hold clears
      .mockImplementationOnce(async () => {
        // +60 s: job c succeeds, but the owner pauses it, so it stays pending
        jobs[1].enabled = false;
        return 'ok';
      });
    const delivery = deliveryWith(summarize, jobs);

    await tickThen(delivery, TICK_MS); // tick at +0 s, clock at +30 s
    await vi.advanceTimersByTimeAsync(TICK_MS); // clock at +60 s
    await delivery.processPendingSummaries(); // a succeeds, c is paused
    expect(summarize).toHaveBeenCalledTimes(3);
    jobs[1].enabled = true;
    vi.setSystemTime(T0 + TICK_MS); // the clock steps back to +30 s, inside the old hold
    await delivery.processPendingSummaries(); // c is due, so it is attempted
    expect(summarize).toHaveBeenCalledTimes(4);
  });
});
describe('the queue hold starts when a failed attempt ends, not when its tick began', () => {
  it('a start that takes 180 s to fail still holds the queue 60 s after it fails', async () => {
    const summarize = vi.fn(async (): Promise<string> => {
      throw new ModelServerStartError('"strata" was started but did not become reachable');
    });
    summarize.mockImplementationOnce(async () => {
      // The start runs for the whole 180 s start timeout before it fails.
      vi.setSystemTime(Date.now() + 180 * SECOND);
      throw new ModelServerStartError('"strata" was started but did not become reachable');
    });
    const delivery = deliveryWith(summarize, [pendingJob('a'), pendingJob('b'), pendingJob('c')]);

    await delivery.processPendingSummaries(); // tick at +0 s; the failure lands at +180 s
    expect(summarize).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(TICK_MS); // clock at +210 s
    await delivery.processPendingSummaries(); // 30 s after the failure: inside its hold
    expect(summarize).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(TICK_MS); // clock at +240 s
    await delivery.processPendingSummaries(); // 60 s after the failure: the hold has expired
    expect(summarize).toHaveBeenCalledTimes(2);
  });
});
describe('a failed summary or outbox write stamps its retry from the failure, not the tick', () => {
  it('a plain summary error after a 120 s generation waits 60 s from the failure', async () => {
    const summarize = vi.fn(async (): Promise<string> => {
      throw new Error('the model returned no text');
    });
    summarize.mockImplementationOnce(async () => {
      // The generation runs for 120 s before it fails.
      vi.setSystemTime(Date.now() + 120 * SECOND);
      throw new Error('the model returned no text');
    });
    const delivery = deliveryWith(summarize, [pendingJob('a')]);

    await delivery.processPendingSummaries(); // tick at +0 s; the summary fails at +120 s
    expect(summarize).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(TICK_MS); // clock at +150 s: 30 s after the failure
    await delivery.processPendingSummaries();
    expect(summarize).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(TICK_MS); // clock at +180 s: 60 s after the failure
    await delivery.processPendingSummaries();
    expect(summarize).toHaveBeenCalledTimes(2);
  });

  it('a failed outbox write after a 180 s summary does not regenerate on the next idle tick', async () => {
    const summarize = vi.fn(async (): Promise<string> => 'ok');
    summarize.mockImplementationOnce(async () => {
      // The summary runs for 180 s, and the outbox path turns into a plain file
      // while it runs, so the write after it fails.
      vi.setSystemTime(Date.now() + 180 * SECOND);
      fs.rmSync(outboxDir, { recursive: true, force: true });
      fs.writeFileSync(outboxDir, 'not a directory');
      return 'ok';
    });
    summarize.mockResolvedValueOnce('ok');
    const delivery = deliveryWith(summarize, [pendingJob('a')]);

    await delivery.processPendingSummaries(); // tick at +0 s; the write fails at +180 s
    expect(summarize).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(TICK_MS); // clock at +210 s: 30 s after the failed write
    await delivery.processPendingSummaries();
    expect(summarize).toHaveBeenCalledTimes(1);
    fs.rmSync(outboxDir, { force: true });
    fs.mkdirSync(outboxDir); // the outbox is writable again
    await vi.advanceTimersByTimeAsync(TICK_MS); // clock at +240 s: 60 s after the failed write
    await delivery.processPendingSummaries();
    expect(summarize).toHaveBeenCalledTimes(2);
  });
});
describe('a scheduled check during a model-unavailable hold', () => {
  const change = { observation: 'free space fell', changed: true, summary: 'free space fell' };
  const unavailable = () =>
    new ModelServerStartError('"strata" was started but did not become reachable');

  it('a start failure holds the queue, and a change during the hold makes no model call', async () => {
    const summarize = vi.fn(async (): Promise<string> => {
      throw unavailable();
    });
    const delivery = deliveryWith(summarize, [pendingJob('a')]);

    // +0 s: the start fails, so the queue is held until +60 s.
    const first = await delivery.deliverForChange(pendingJob('a'), change);
    expect(first).toEqual({ delivered: 0, summaryPending: true });
    expect(summarize).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(10 * SECOND); // +10 s: inside the hold
    const during = await delivery.deliverForChange(pendingJob('a'), change);
    expect(during).toEqual({ delivered: 0, summaryPending: true });
    expect(summarize).toHaveBeenCalledTimes(1);
  });

  it('the held change is summarized once the hold expires, and a success clears the hold', async () => {
    const summarize = vi.fn(async (): Promise<string> => 'the summary');
    summarize
      .mockRejectedValueOnce(unavailable()) // +0 s: the start fails, hold to +60 s
      .mockResolvedValueOnce('the summary') // +60 s: the model is back
      .mockRejectedValueOnce(unavailable()); // +90 s: fails again
    const delivery = deliveryWith(summarize, [pendingJob('a')]);

    await delivery.deliverForChange(pendingJob('a'), change); // +0 s
    expect(summarize).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(BASE_MS); // +60 s: the hold has expired
    const delivered = await delivery.deliverForChange(pendingJob('a'), change);
    expect(delivered).toEqual({ delivered: 1, summaryPending: false });
    expect(summarize).toHaveBeenCalledTimes(2);

    // The success cleared the hold, so the next failure starts at the base delay.
    await vi.advanceTimersByTimeAsync(TICK_MS); // +90 s
    const failed = await delivery.deliverForChange(pendingJob('a'), change);
    expect(failed).toEqual({ delivered: 0, summaryPending: true });
    expect(summarize).toHaveBeenCalledTimes(3);
    await vi.advanceTimersByTimeAsync(BASE_MS - SECOND); // +149 s: inside the base hold
    await delivery.deliverForChange(pendingJob('a'), change);
    expect(summarize).toHaveBeenCalledTimes(3);
    await vi.advanceTimersByTimeAsync(SECOND); // +150 s: the base hold has expired
    await delivery.deliverForChange(pendingJob('a'), change);
    expect(summarize).toHaveBeenCalledTimes(4);
  });
  it('the first start failure of a scheduled check is reported once, and the next one is not', async () => {
    const notices: string[] = [];
    const summarize = vi.fn(async (): Promise<string> => {
      throw unavailable();
    });
    const delivery = deliveryWith(summarize, [pendingJob('a')], notices);
    const failures = () => notices.filter((notice) => notice.includes('could not summarize'));

    await delivery.deliverForChange(pendingJob('a'), change); // +0 s: the first failure
    expect(failures()).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(BASE_MS); // +60 s: the hold has expired
    await delivery.deliverForChange(pendingJob('a'), change); // +60 s: the second failure
    expect(summarize).toHaveBeenCalledTimes(2);
    expect(failures()).toHaveLength(1);
  });
});

describe('a failed state write still holds the queue', () => {
  const unavailable = () =>
    new ModelServerStartError('"strata" was started but did not become reachable');
  const change = { observation: 'free space fell', changed: true, summary: 'free space fell' };

  /** A store whose state writes throw, as an EPERM on the state file does. */
  function unwritableStore(jobs: Job[]) {
    return {
      ...storeOf(jobs),
      patchState: vi.fn(() => {
        throw new Error('EPERM: state file is locked');
      }),
    };
  }
  function deliveryOn(
    store: object,
    summarize: (prompt: string) => Promise<string>,
    notices: string[] = [],
  ): JobDelivery {
    return new JobDelivery({
      store: store as never,
      outboxDir,
      notifyLocal: (message) => notices.push(message),
      busy: () => undefined,
      summarize,
      now: () => Date.now(),
    });
  }

  it('a scheduled check whose state write throws holds the queue, and the error surfaces', async () => {
    const summarize = vi.fn(async (): Promise<string> => {
      throw unavailable();
    });
    const delivery = deliveryOn(unwritableStore([pendingJob('a')]), summarize);

    // The write throws, so the call rejects: the error is surfaced, not swallowed.
    await expect(delivery.deliverForChange(pendingJob('a'), change)).rejects.toThrow('EPERM');
    expect(summarize).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(BASE_MS - SECOND); // +59 s: inside the hold
    await expect(delivery.deliverForChange(pendingJob('a'), change)).resolves.toEqual({
      delivered: 0,
      summaryPending: true,
    });
    await delivery.processPendingSummaries();
    expect(summarize).toHaveBeenCalledTimes(1);
  });

  it('the pending path holds the queue too when its state write throws', async () => {
    const summarize = vi.fn(async (): Promise<string> => {
      throw unavailable();
    });
    const notices: string[] = [];
    const delivery = deliveryOn(unwritableStore([pendingJob('a')]), summarize, notices);

    // The write error does not escape the pass: it is shown once, as a notice.
    await expect(delivery.processPendingSummaries()).resolves.toBeUndefined();
    expect(summarize).toHaveBeenCalledTimes(1);
    expect(notices).toHaveLength(1);
    expect(notices[0]).toContain('EPERM');
    await vi.advanceTimersByTimeAsync(BASE_MS - SECOND); // +59 s: inside the hold
    await delivery.processPendingSummaries();
    expect(summarize).toHaveBeenCalledTimes(1);
  });

  describe('a failing state write on the pending path', () => {
    /** A store whose state writes throw for one job only, as its state file is locked. */
    function storeFailingFor(failingId: string, jobs: Job[]) {
      const base = storeOf(jobs);
      return {
        ...base,
        patchState: vi.fn((id: string, patch: Record<string, unknown>) => {
          if (id === failingId) throw new Error('EPERM: state file is locked');
          base.patchState(id, patch);
        }),
      };
    }

    it('one model call and one notice across several ticks, when the model errors too', async () => {
      const notices: string[] = [];
      const summarize = vi.fn(async (): Promise<string> => {
        throw new Error('the model returned an error');
      });
      const delivery = deliveryOn(unwritableStore([pendingJob('a')]), summarize, notices);

      // Ticks at +0, +10, +20 and +30 s sit inside the 60 s hold: one attempt, and
      // no tick rejects.
      for (let i = 0; i < 4; i++) {
        await expect(delivery.processPendingSummaries()).resolves.toBeUndefined();
        await vi.advanceTimersByTimeAsync(10 * SECOND);
      }
      expect(summarize).toHaveBeenCalledTimes(1);
      expect(notices).toHaveLength(1);
      expect(notices[0]).toContain('could not record a failed summary');

      // +60 s: the hold has expired, so the model is asked again. The same fault
      // is not shown a second time.
      await vi.advanceTimersByTimeAsync(20 * SECOND);
      await expect(delivery.processPendingSummaries()).resolves.toBeUndefined();
      expect(summarize).toHaveBeenCalledTimes(2);
      expect(notices).toHaveLength(1);
    });

    it("another job's pending summary in the same pass is still delivered", async () => {
      const notices: string[] = [];
      const summarize = vi
        .fn<(prompt: string) => Promise<string>>()
        .mockRejectedValueOnce(new Error('the model returned an error')) // job a, first in the pass
        .mockResolvedValueOnce('summary of b'); // job b, after a's failed write
      const delivery = deliveryOn(
        storeFailingFor('a', [pendingJob('a'), pendingJob('b')]),
        summarize,
        notices,
      );

      await expect(delivery.processPendingSummaries()).resolves.toBeUndefined();
      expect(summarize).toHaveBeenCalledTimes(2);
      expect(notices.some((n) => n.includes('summary of b'))).toBe(true);
      expect(notices.filter((n) => n.includes('could not record a failed summary'))).toHaveLength(
        1,
      );
    });
  });

  it('a delivered summary whose settling write keeps failing is summarized once, and the backoff doubles', async () => {
    const notices: string[] = [];
    const base = storeOf([pendingJob('a')]);
    const store = {
      ...base,
      patchState: vi.fn((id: string, patch: Record<string, unknown>) => {
        if (patch.summary_pending === false) throw new Error('EPERM: state file is locked');
        base.patchState(id, patch);
      }),
    };
    const summarize = vi.fn(async (): Promise<string> => 'summary of a');
    const delivery = deliveryOn(store, summarize, notices);
    const writeNotices = () =>
      notices.filter((n) => n.includes('could not record a delivered summary'));
    const delivered = () => notices.filter((n) => n.includes('summary of a')).length;
    const settleAttempts = () =>
      store.patchState.mock.calls.filter(([, patch]) => patch.summary_pending === false).length;

    // t=0: summarized and delivered; the settle write throws. Hold 60 s.
    await expect(delivery.processPendingSummaries()).resolves.toBeUndefined();
    expect(summarize).toHaveBeenCalledTimes(1);
    expect(delivered()).toBe(1);
    expect(writeNotices()).toHaveLength(1);
    expect(settleAttempts()).toBe(1);

    // t=+60 s: only the settle write is retried, and it fails again. Hold doubles to 120 s.
    await vi.advanceTimersByTimeAsync(BASE_MS);
    await delivery.processPendingSummaries();
    expect(summarize).toHaveBeenCalledTimes(1);
    expect(delivered()).toBe(1);
    expect(settleAttempts()).toBe(2);

    // t=+120 s: still inside the doubled hold, so nothing is tried.
    await vi.advanceTimersByTimeAsync(BASE_MS);
    await delivery.processPendingSummaries();
    expect(settleAttempts()).toBe(2);

    // t=+180 s: tried again, still failing, and the notice is not repeated.
    await vi.advanceTimersByTimeAsync(BASE_MS);
    await delivery.processPendingSummaries();
    expect(summarize).toHaveBeenCalledTimes(1);
    expect(delivered()).toBe(1);
    expect(settleAttempts()).toBe(3);
    expect(writeNotices()).toHaveLength(1);
  });

  it('a new observation is summarized normally, and its failed settle keeps the backoff doubling', async () => {
    const notices: string[] = [];
    const base = storeOf([pendingJob('a')]);
    const store = {
      ...base,
      patchState: vi.fn((id: string, patch: Record<string, unknown>) => {
        if (patch.summary_pending === false) throw new Error('EPERM: state file is locked');
        base.patchState(id, patch);
      }),
    };
    const summarize = vi
      .fn<(prompt: string) => Promise<string>>()
      .mockResolvedValueOnce('first summary')
      .mockResolvedValueOnce('second summary');
    const delivery = deliveryOn(store, summarize, notices);
    const settleAttempts = () =>
      store.patchState.mock.calls.filter(([, patch]) => patch.summary_pending === false).length;

    // t=0: the first summary is delivered; its settle write is locked.
    await delivery.processPendingSummaries();
    expect(summarize).toHaveBeenCalledTimes(1);

    // A new change is recorded while the file is still locked.
    base.patchState('a', { last_observation: 'free space fell again', summary_pending: true });

    // t=+60 s: the new change is summarized, not the old one settled again.
    await vi.advanceTimersByTimeAsync(BASE_MS);
    await delivery.processPendingSummaries();
    expect(summarize).toHaveBeenCalledTimes(2);
    expect(notices.some((n) => n.includes('second summary'))).toBe(true);
    expect(settleAttempts()).toBe(2);

    // t=+120 s: the second failure doubled the hold to 120 s, so nothing is tried.
    await vi.advanceTimersByTimeAsync(BASE_MS);
    await delivery.processPendingSummaries();
    expect(summarize).toHaveBeenCalledTimes(2);
    expect(settleAttempts()).toBe(2);
  });

  it('a summary that cannot be delivered, with its retry time unwritable, holds the queue and reports the write once', async () => {
    const notices: string[] = [];
    const store = {
      ...storeOf([pendingJob('a')]),
      patchState: vi.fn((): void => {
        throw new Error('EPERM: state file is locked');
      }),
    };
    const summarize = vi.fn(async (): Promise<string> => 'summary of a');
    fs.rmSync(outboxDir, { recursive: true, force: true });
    fs.writeFileSync(outboxDir, 'not a directory'); // the outbox write fails
    try {
      const delivery = deliveryOn(store, summarize, notices);
      await expect(delivery.processPendingSummaries()).resolves.toBeUndefined();
      expect(summarize).toHaveBeenCalledTimes(1);
      expect(notices.some((n) => n.includes('could not deliver the summary'))).toBe(true);
      expect(notices.filter((n) => n.includes('could not record'))).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(BASE_MS - SECOND); // inside the hold
      await delivery.processPendingSummaries();
      expect(summarize).toHaveBeenCalledTimes(1);
    } finally {
      fs.rmSync(outboxDir, { force: true });
      fs.mkdirSync(outboxDir); // the outbox is writable again
    }
  });
});
