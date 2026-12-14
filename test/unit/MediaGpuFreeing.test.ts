/**
 * Phase 3 acceptance: "unload only overlapping entries through `unloadModel`,
 * idle-first" (docs/plans/MEDIA_SHIPPED_PLAN.md, Acceptance criteria).
 *
 * Nothing here spawns a process or touches a port: the loaded entries, the busy
 * answer and the unload are the injected lifecycle seam, and the wait is an
 * injected timer. What the tests pin is the ORDERING the plan is about — a
 * busy model is waited out BEFORE it is unloaded, a non-overlapping model is
 * never unloaded, and an entry that never named its cards is unloaded
 * conservatively with the reason logged.
 */
import { describe, expect, it } from 'vitest';
import {
  describeGpuFreeing,
  freeGpusForEngine,
  REASON_OWN_CONVERSATION_MODEL,
  type MediaLoadedModel,
  type MediaModelLifecycle,
} from '../../src/tools/media/mediaGpuFreeing';

interface LifecycleCall {
  kind: 'busy' | 'unload';
  model: string;
}

function lifecycle(
  models: readonly MediaLoadedModel[],
  busyFor: (model: string, call: number) => boolean,
  calls: LifecycleCall[],
  unloadError?: (model: string) => string | undefined,
): MediaModelLifecycle {
  let busyCalls = 0;
  return {
    loadedModels: () => models,
    isBusy: (model) => {
      busyCalls += 1;
      calls.push({ kind: 'busy', model });
      return busyFor(model, busyCalls);
    },
    unloadModel: async (model) => {
      calls.push({ kind: 'unload', model });
      const error = unloadError?.(model);
      return error ? { unloaded: false, error } : { unloaded: true };
    },
  };
}

const neverWaits = async (): Promise<void> => undefined;

describe('freeGpusForEngine: overlap selection', () => {
  it('unloads only the entries whose GPUs overlap the engine, and says why not for the rest', async () => {
    const calls: LifecycleCall[] = [];
    const result = await freeGpusForEngine([2], {
      lifecycle: lifecycle(
        [
          { name: 'strata', gpus: [0, 1] },
          { name: 'coder', gpus: [2] },
        ],
        () => false,
        calls,
      ),
      wait: neverWaits,
      log: () => {},
    });
    expect(result.unloaded).toEqual(['coder']);
    expect(result.untouched).toEqual([
      { name: 'strata', reason: 'its GPUs do not overlap this engine' },
    ]);
    expect(calls.filter((call) => call.kind === 'unload')).toEqual([
      { kind: 'unload', model: 'coder' },
    ]);
  });

  it('treats an entry that names no GPUs as wanting every card, and logs that reason', async () => {
    const logs: string[] = [];
    const result = await freeGpusForEngine([2], {
      lifecycle: lifecycle([{ name: 'primary' }], () => false, []),
      wait: neverWaits,
      log: (line) => logs.push(line),
    });
    expect(result.unloaded).toEqual(['primary']);
    expect(logs.join(' ')).toContain('names no gpus');
  });

  it('waits out a busy model before unloading it, then unloads it', async () => {
    const calls: LifecycleCall[] = [];
    const waits: number[] = [];
    const result = await freeGpusForEngine([2], {
      lifecycle: lifecycle(
        [{ name: 'worker', gpus: [2] }],
        // Busy for the first two polls, idle on the third.
        (_model, call) => call < 3,
        calls,
      ),
      wait: (ms) => {
        waits.push(ms);
        return Promise.resolve();
      },
      idlePollMs: 250,
      log: () => {},
    });
    expect(waits.length).toBeGreaterThanOrEqual(2);
    const firstUnload = calls.findIndex((call) => call.kind === 'unload');
    expect(firstUnload).toBeGreaterThan(0);
    expect(calls.slice(0, firstUnload).every((call) => call.kind === 'busy')).toBe(true);
    expect(result.unloaded).toEqual(['worker']);
  });

  it('refuses the render when a model is still busy after the wait, naming the models already unloaded', async () => {
    const calls: LifecycleCall[] = [];
    await expect(
      freeGpusForEngine([2], {
        lifecycle: lifecycle(
          [
            { name: 'idle-one', gpus: [2] },
            { name: 'busy-one', gpus: [2] },
          ],
          // idle-one is free; busy-one never clears.
          (model) => model === 'busy-one',
          calls,
        ),
        wait: async () => undefined,
        idleWaitMs: 50,
        idlePollMs: 10,
        log: () => {},
      }),
    ).rejects.toThrow(/"busy-one" is still generating after .*Already unloaded: idle-one/);
  });

  it('aborts the render when the unload itself fails, and never unloads a non-overlapping entry', async () => {
    const calls: LifecycleCall[] = [];
    await expect(
      freeGpusForEngine([2], {
        lifecycle: lifecycle(
          [
            { name: 'strata', gpus: [0, 1] },
            { name: 'coder', gpus: [2] },
          ],
          () => false,
          calls,
          (model) =>
            model === 'coder' ? 'has active holds - POST /release them first' : undefined,
        ),
        wait: neverWaits,
        log: () => {},
      }),
    ).rejects.toThrow(/Could not unload "coder".*No model was unloaded/);
    expect(calls.filter((call) => call.kind === 'unload')).toEqual([
      { kind: 'unload', model: 'coder' },
    ]);
  });

  it('leaves the chat model serving this conversation loaded when another conversation is using it', async () => {
    // The one rule the own model gets (owner's decision, 2026-12-14): it IS
    // unloaded when idle, but a busy answer here is somebody else's turn on that
    // server, and cutting it off is the BL-025 fault this guard exists for. No
    // waiting either — that chat holds its server for its whole turn.
    const calls: LifecycleCall[] = [];
    const result = await freeGpusForEngine([0], {
      lifecycle: lifecycle([{ name: 'chat-model', gpus: [0] }], () => true, calls),
      ownModel: { name: 'chat-model' },
      wait: () => {
        throw new Error('the calling turn must not be waited out');
      },
      log: () => {},
    });
    expect(result.unloaded).toEqual([]);
    expect(result.untouched).toEqual([
      { name: 'chat-model', reason: REASON_OWN_CONVERSATION_MODEL },
    ]);
    expect(calls.filter((call) => call.kind === 'unload')).toEqual([]);
  });

  it('unloads the idle chat model serving this conversation, and reports it as its own', async () => {
    // The foreground switch depends on this being reported separately: a render
    // that dropped this chat's model must wait for itself rather than wake the
    // chat, whose next step would load that model back onto the working card.
    const calls: LifecycleCall[] = [];
    const logs: string[] = [];
    const result = await freeGpusForEngine([0], {
      lifecycle: lifecycle(
        [
          { name: 'chat-model', gpus: [0] },
          { name: 'coder', gpus: [0] },
        ],
        () => false,
        calls,
      ),
      ownModel: { name: 'chat-model' },
      wait: () => {
        throw new Error('an idle model is unloaded without a wait');
      },
      log: (line) => logs.push(line),
    });
    expect(result.unloaded).toEqual(['chat-model', 'coder']);
    expect(result.unloadedOwnModel).toEqual(['chat-model']);
    expect(result.untouched).toEqual([]);
    expect(logs.join(' ')).toContain('the model serving this conversation');
    expect(logs.join(' ')).toContain('foreground');
  });

  it('refuses at once when the own model turns busy under it, without waiting it out', async () => {
    // `isBusy` said idle and the engine disagreed: the disagreement is somebody
    // else's stream, so this refuses rather than parking the call for idleWaitMs.
    await expect(
      freeGpusForEngine([0], {
        lifecycle: lifecycle(
          [{ name: 'chat-model', gpus: [0] }],
          () => false,
          [],
          () => 'a request is running on it',
        ),
        ownModel: { name: 'chat-model' },
        wait: () => {
          throw new Error('the own model is never waited out');
        },
        log: () => {},
      }),
    ).rejects.toThrow(/is the model serving this conversation.*a request is running on it/su);
  });

  it('matches the calling model through its profile suffix, and frees it too', async () => {
    const calls: LifecycleCall[] = [];
    const result = await freeGpusForEngine([0], {
      lifecycle: lifecycle(
        [
          { name: 'chat-model@long', gpus: [0] },
          { name: 'coder', gpus: [0] },
        ],
        () => false,
        calls,
      ),
      ownModel: { name: 'chat-model' },
      wait: neverWaits,
      log: () => {},
    });
    expect(result.unloaded).toEqual(['chat-model@long', 'coder']);
    expect(result.unloadedOwnModel).toEqual(['chat-model@long']);
    expect(result.untouched).toEqual([]);
  });

  it('recognises a differently-named entry that is the same engine or port as this chat\u2019s own', async () => {
    // Review finding 8 (2026-12-14): matching by base name alone meant a second
    // config entry with its own name but the chat's engine, or the chat's address,
    // was read as somebody else's model. It is now reported as the own model —
    // which is what decides foreground versus background — not left loaded.
    const calls: LifecycleCall[] = [];
    const result = await freeGpusForEngine([0], {
      lifecycle: lifecycle(
        [
          { name: 'chat-secondary', gpus: [0], engine: 'strata-multi' },
          { name: 'chat-by-port', gpus: [0], endpoint: 'http://127.0.0.1:8091/' },
          { name: 'unrelated', gpus: [0], engine: 'maya', endpoint: 'http://127.0.0.1:8070' },
        ],
        () => false,
        calls,
      ),
      ownModel: { name: 'chat-model', engine: 'strata-multi', endpoint: 'http://127.0.0.1:8091' },
      wait: neverWaits,
      log: () => {},
    });
    expect(result.unloaded).toEqual(['chat-secondary', 'chat-by-port', 'unrelated']);
    expect(result.unloadedOwnModel).toEqual(['chat-secondary', 'chat-by-port']);
    expect(result.untouched).toEqual([]);
  });
});

/**
 * The tool result's own words about the cards. Two lies it must not tell: that
 * "nothing overlaps" means the card is clear (the chat model's vision tower sits
 * there and is not a model in the list), and that a model this call unloaded will
 * somehow still be loaded.
 */
describe('describeGpuFreeing', () => {
  it('names what was unloaded and says the next turn reloads them', () => {
    const lines = describeGpuFreeing({ unloaded: ['coder', 'worker'], untouched: [] }, [2]);
    expect(lines).toEqual([
      'Models unloaded to free GPU 2: coder, worker. The next turn loads them again.',
    ]);
  });

  it('says nothing overlaps, and never lets that read as the card being clear', () => {
    const lines = describeGpuFreeing(
      {
        unloaded: [],
        untouched: [{ name: 'strata', reason: 'its GPUs do not overlap this engine' }],
      },
      [2],
    );
    expect(lines[0]).toBe('Models unloaded to free GPU 2: none.');
    expect(lines[1]).toBe('No model in Forge\u2019s model list overlaps GPU 2.');
    expect(lines.join(' ')).toContain('That is not the same as the card being clear');
    expect(lines.join(' ')).toContain('vision tower');
  });

  it('names the chat model when it is what holds the card', () => {
    const lines = describeGpuFreeing(
      {
        unloaded: [],
        untouched: [{ name: 'strata-flash', reason: REASON_OWN_CONVERSATION_MODEL }],
      },
      [0],
    );
    expect(lines.join(' ')).toContain('GPU 0 is held by "strata-flash"');
    expect(lines.join(' ')).toContain('another conversation is using that server');
  });
});

describe('freeGpusForEngine: overlap selection (rest)', () => {
  it('stops waiting when the turn is aborted and reports an abort rather than a timeout', async () => {
    const controller = new AbortController();
    controller.abort();
    await expect(
      freeGpusForEngine(
        [2],
        {
          lifecycle: lifecycle([{ name: 'worker', gpus: [2] }], () => true, []),
          wait: (ms, signal) => {
            if (signal?.aborted) throw new Error('aborted');
            void ms;
            return Promise.resolve();
          },
          log: () => {},
        },
        controller.signal,
      ),
    ).rejects.toThrow(/media GPU free aborted/);
  });
});

/**
 * BL-093: two chats on one managed model. The pool's busy counter is a per-model
 * pin count with no conversation on it, so the calling chat's own skip hides the
 * other chat's turn and the unload comes back 409. The engine's own answer is
 * what says someone is still running, so it is waited out.
 */
describe('freeGpusForEngine: an engine that refuses the unload as busy', () => {
  function engine(busyTimes: number, opts: { abortDuringWait?: boolean } = {}) {
    let unloads = 0;
    const waits: number[] = [];
    return {
      waits,
      unloads: () => unloads,
      lifecycle: {
        loadedModels: (): readonly MediaLoadedModel[] => [{ name: 'strata', gpus: [2] }],
        isBusy: () => false,
        unloadModel: async () => {
          unloads += 1;
          return unloads <= busyTimes
            ? {
                unloaded: false,
                busy: true,
                error: 'Could not unload "strata": HTTP 409 — a request is still running on it',
              }
            : { unloaded: true };
        },
      } satisfies MediaModelLifecycle,
      wait: async (ms: number): Promise<void> => {
        waits.push(ms);
        if (opts.abortDuringWait) throw new Error('aborted');
      },
    };
  }

  it('retries the unload once the engine is free, instead of refusing the render', async () => {
    const fake = engine(1);
    const result = await freeGpusForEngine([2], {
      lifecycle: fake.lifecycle,
      wait: fake.wait,
      idlePollMs: 250,
      idleWaitMs: 5_000,
      log: () => {},
    });
    expect(result.unloaded).toEqual(['strata']);
    expect(fake.unloads()).toBe(2);
    expect(fake.waits).toEqual([250]);
  });

  it('refuses with the engine’s own reason when it never frees', async () => {
    const fake = engine(10);
    await expect(
      freeGpusForEngine([2], {
        lifecycle: fake.lifecycle,
        wait: fake.wait,
        idlePollMs: 1,
        idleWaitMs: 0,
        log: () => {},
      }),
    ).rejects.toThrow(/would not unload after 0s of waiting.*a request is still running on it/s);
    expect(fake.unloads()).toBe(1);
  });

  it('does not retry an error that is not a busy refusal', async () => {
    let unloads = 0;
    await expect(
      freeGpusForEngine([2], {
        lifecycle: {
          loadedModels: (): readonly MediaLoadedModel[] => [{ name: 'strata', gpus: [2] }],
          isBusy: () => false,
          unloadModel: async () => {
            unloads += 1;
            return { unloaded: false, error: 'no model control server in this window' };
          },
        } satisfies MediaModelLifecycle,
        wait: neverWaits,
        log: () => {},
      }),
    ).rejects.toThrow(/Could not unload "strata".*no model control server/);
    expect(unloads).toBe(1);
  });

  it('reports the abort, not a busy refusal, when the turn is cancelled while waiting', async () => {
    const fake = engine(10, { abortDuringWait: true });
    const controller = new AbortController();
    controller.abort();
    await expect(
      freeGpusForEngine(
        [2],
        {
          lifecycle: fake.lifecycle,
          wait: fake.wait,
          idlePollMs: 250,
          idleWaitMs: 5_000,
          log: () => {},
        },
        controller.signal,
      ),
    ).rejects.toThrow(/media GPU free aborted/);
    // The abort is checked before the unload, so a cancelled turn never asks the
    // engine to unload anything.
    expect(fake.unloads()).toBe(0);
  });

  it('names the abort, not the busy refusal, when the cancel lands during the retry wait', async () => {
    let unloads = 0;
    const controller = new AbortController();
    await expect(
      freeGpusForEngine(
        [2],
        {
          lifecycle: {
            loadedModels: (): readonly MediaLoadedModel[] => [{ name: 'strata', gpus: [2] }],
            isBusy: () => false,
            unloadModel: async () => {
              unloads += 1;
              return { unloaded: false, busy: true, error: 'a request is still running on it' };
            },
          } satisfies MediaModelLifecycle,
          // The cancel lands while the loop sleeps, so the wait throws: the
          // message must name the cancelled turn, not the engine.
          wait: async () => {
            controller.abort();
            throw new Error('sleep interrupted');
          },
          idlePollMs: 250,
          idleWaitMs: 5_000,
          log: () => {},
        },
        controller.signal,
      ),
    ).rejects.toThrow(/media GPU free aborted/);
    expect(unloads).toBe(1);
  });
});
