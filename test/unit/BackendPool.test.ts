import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { BackendPool } from '../../src/backend/BackendPool';
import { ModelStarterLeases } from '../../src/backend/ModelStarterLeases';
import { ExternalModelServers } from '../../src/backend/ExternalModelServers';
import { SharedRuntimeRegistry, sharedRuntimeKey } from '../../src/backend/SharedRuntimeRegistry';
import { resolveSpawnModel } from '../../src/config/ConfigResolver';
import type { RemoteLeaseReleaser } from '../../src/backend/poolTypes';
import type { ForgeConfig } from '../../src/config/types';

const warnings: string[] = [];
vi.mock('vscode', () => ({
  window: {
    showWarningMessage: (msg: string) => {
      warnings.push(msg);
      return Promise.resolve(undefined);
    },
    createOutputChannel: () => ({ appendLine: () => {}, clear: () => {}, show: () => {} }),
  },
}));

// Controllable fake of DirectBackend: each hotSwap parks a deferred the
// test settles by hand, so we can interleave release() with a failing boot.
const harness = vi.hoisted(() => ({
  pending: [] as Array<{ resolve: () => void; reject: (err: unknown) => void }>,
  exitCbs: [] as Array<() => void>,
  /** hotSwap/stop calls in order, so eviction ordering is observable. */
  events: [] as string[],
  /** Which port's console was revealed, so a test can tell whose slot was shown. */
  consoleShown: [] as number[],
  /** While true, stop() parks until the test releases it. */
  blockStops: false,
  failStops: false,
  /** Ports whose stop() alone rejects, so one failing backend can be staged. */
  failPorts: [] as number[],
  pendingStops: [] as Array<() => void>,
}));

function resetHarness(): void {
  warnings.length = 0;
  harness.pending.length = 0;
  harness.exitCbs.length = 0;
  harness.events.length = 0;
  harness.consoleShown.length = 0;
  harness.pendingStops.length = 0;
  harness.blockStops = false;
  harness.failStops = false;
  harness.failPorts.length = 0;
}

/** Let every already-scheduled promise callback run. */
const flush = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

vi.mock('../../src/backend/DirectBackend', () => {
  class FakeDirectBackend {
    private ready = false;
    constructor(
      _config: unknown,
      private readonly port: number,
    ) {}
    hotSwap(): Promise<void> {
      harness.events.push(`hotSwap:${this.port}`);
      return new Promise<void>((resolve, reject) => {
        harness.pending.push({
          resolve: () => {
            this.ready = true;
            resolve();
          },
          reject,
        });
      });
    }
    async stop(): Promise<void> {
      this.ready = false;
      harness.events.push(`stop:${this.port}`);
      if (harness.failStops || harness.failPorts.includes(this.port))
        throw new Error('termination failed');
      if (harness.blockStops) {
        await new Promise<void>((resolve) => harness.pendingStops.push(resolve));
      }
    }
    isReady(): boolean {
      return this.ready;
    }
    baseUrl(): string {
      return `http://127.0.0.1:${this.port}`;
    }
    loadedModel(): string | null {
      return null;
    }
    applyForgeConfig(): void {}
    showConsole(): boolean {
      harness.consoleShown.push(this.port);
      return true;
    }
    async start(): Promise<void> {}
    onUnexpectedExit(cb: () => void): void {
      harness.exitCbs.push(cb);
    }
  }
  return { DirectBackend: FakeDirectBackend };
});

function makeConfig(maxModels: number): ForgeConfig {
  return {
    models: [
      { name: 'A', provider: 'llama.cpp', gguf_path: '/a.gguf' },
      { name: 'B', provider: 'llama.cpp', gguf_path: '/b.gguf' },
      { name: 'C', provider: 'llama.cpp', gguf_path: '/c.gguf' },
      { name: 'ollama-local', provider: 'ollama', model: 'local:latest' },
    ],
    active_model: 'A',
    llama_server: { port: 8080 },
    max_simultaneous_models: maxModels,
  } as ForgeConfig;
}

const freePortsOf = (pool: BackendPool): number[] =>
  (pool as unknown as { freePorts: number[] }).freePorts;

const configOf = (pool: BackendPool): ForgeConfig =>
  (pool as unknown as { config: ForgeConfig }).config;

describe('BackendPool port accounting', () => {
  beforeEach(resetHarness);

  it('frees the slot when a ready backend dies unexpectedly (F5 reconcile)', async () => {
    const pool = new BackendPool(makeConfig(1)); // freePorts [8080]

    const acquireA = pool.acquire('A');
    harness.pending[0].resolve();
    await acquireA;
    expect(pool.loadedModelNames()).toEqual(['A']);
    expect(pool.isLoaded('A')).toBe(true);

    // External kill: the process exit handler fires the reconcile callback.
    harness.exitCbs[0]();
    expect(pool.loadedModelNames()).toEqual([]);
    expect(pool.isLoaded('A')).toBe(false);
    expect(freePortsOf(pool)).toEqual([8080]);

    // The freed port is immediately reusable for a different model.
    const acquireB = pool.acquire('B');
    harness.pending[1].resolve();
    await acquireB;
    expect(pool.loadedModelNames()).toEqual(['B']);
  });

  it('release() racing a failed boot frees the port exactly once', async () => {
    const pool = new BackendPool(makeConfig(2)); // freePorts [8080, 8081]

    const acquireP = pool.acquire('A'); // parks on hotSwap deferred
    acquireP.catch(() => {}); // settled below; silence unhandled-rejection
    const releaseP = pool.release('A'); // awaits the in-flight start

    harness.pending[0].reject(new Error('boom')); // boot fails under release
    await releaseP;
    await expect(acquireP).rejects.toThrow('boom');

    // Without the freeSlot ownership guard the port came back twice
    // ([8081, 8080, 8080]) and two future models could share one port.
    expect([...freePortsOf(pool)].sort()).toEqual([8080, 8081]);
    expect(pool.loadedModelNames()).toEqual([]);
  });

  it('keys slots by base model: @profile and aliases never force a second spawn (F6)', async () => {
    const cfg = makeConfig(1); // freePorts [8080]
    cfg.profiles = { main: {}, worker: {} };
    cfg.aliases = { 'A-legacy': 'A@worker' };
    const pool = new BackendPool(cfg);

    const acquireA = pool.acquire('A@worker');
    harness.pending[0].resolve();
    await acquireA;
    expect(pool.loadedModelNames()).toEqual(['A']); // base key, not "A@worker"

    // A different profile + the alias must reuse the same ready slot — no new
    // hotSwap deferred is created (harness.pending stays length 1).
    await pool.acquire('A@main');
    await pool.acquire('A-legacy');
    expect(harness.pending).toHaveLength(1);
    expect(pool.isLoaded('A@main')).toBe(true);
    expect(pool.isLoaded('A-legacy')).toBe(true);
  });

  it('reads parallel capacity from the spawn block, through @profile and aliases', () => {
    const cfg = makeConfig(1);
    cfg.profiles = { main: {} };
    cfg.aliases = { 'A-legacy': 'A@main' };
    cfg.models[0].spawn = { n_parallel: 1 };
    const pool = new BackendPool(cfg);
    // The 08:00 job was admitted beside a streaming turn on a 1-slot server
    // because the request-time model never sees `spawn:` and this read 4.
    expect(pool.parallelCapacity('A@main')).toBe(1);
    expect(pool.parallelCapacity('A-legacy')).toBe(1);
    expect(pool.parallelCapacity('B')).toBe(4);
  });

  it('retains the old slot and port when eviction fails, then permits retry', async () => {
    const pool = new BackendPool(makeConfig(1));
    const first = pool.acquire('A');
    harness.pending[0].resolve();
    await first;
    harness.failStops = true;
    await expect(pool.acquire('B')).rejects.toThrow('termination failed');
    expect(pool.loadedModelNames()).toEqual(['A']);
    expect(freePortsOf(pool)).toEqual([]);
    expect(harness.pending).toHaveLength(1);
    await expect(pool.release('A')).rejects.toThrow('termination failed');
    expect(pool.loadedModelNames()).toEqual(['A']);
    harness.failStops = false;
    await pool.release('A');
    expect(freePortsOf(pool)).toEqual([8080]);
  });

  it('waits for the evicted backend to exit before spawning its replacement', async () => {
    const pool = new BackendPool(makeConfig(1)); // one port: B must evict A

    const acquireA = pool.acquire('A');
    harness.pending[0].resolve();
    await acquireA;

    harness.blockStops = true; // A's process lingers, still holding its VRAM
    const acquireB = pool.acquire('B');
    await flush();

    // The eviction is under way but unfinished, so B must not have spawned:
    // two llama-servers alive at once is what OOM'd the GPU.
    expect(harness.events).toEqual(['hotSwap:8080', 'stop:8080']);
    expect(harness.pending).toHaveLength(1);
    // The slot is claimed synchronously, so a concurrent acquire of B joins
    // this boot rather than starting a second one.
    expect(pool.loadedModelNames()).toEqual(['B']);

    harness.pendingStops[0](); // A is finally gone
    await flush();
    expect(harness.events).toEqual(['hotSwap:8080', 'stop:8080', 'hotSwap:8080']);

    harness.pending[1].resolve();
    await acquireB;
    expect(pool.loadedModelNames()).toEqual(['B']);
    expect(freePortsOf(pool)).toEqual([]);
  });

  it('waits for an explicit release before using an otherwise free port', async () => {
    const pool = new BackendPool(makeConfig(2));

    const acquireA = pool.acquire('A');
    harness.pending[0].resolve();
    await acquireA;

    harness.blockStops = true;
    const releaseA = pool.release('A');
    await flush();

    // A free second port must not allow B to start while A still owns VRAM.
    const acquireB = pool.acquire('B');
    await flush();
    expect(harness.events).toEqual(['hotSwap:8080', 'stop:8080']);
    expect(harness.pending).toHaveLength(1);

    harness.pendingStops[0]();
    await releaseA;
    await flush();
    expect(harness.events).toEqual(['hotSwap:8080', 'stop:8080', 'hotSwap:8081']);

    harness.pending[1].resolve();
    await acquireB;
    expect(pool.loadedModelNames()).toEqual(['B']);
  });

  it('normal lifecycle returns the port once and reuses it', async () => {
    const pool = new BackendPool(makeConfig(1)); // freePorts [8080]

    const acquireA = pool.acquire('A');
    harness.pending[0].resolve();
    await acquireA;
    expect(pool.loadedModelNames()).toEqual(['A']);
    expect(freePortsOf(pool)).toEqual([]);

    await pool.release('A');
    expect(freePortsOf(pool)).toEqual([8080]);

    const acquireB = pool.acquire('B');
    harness.pending[1].resolve();
    await acquireB;
    expect(pool.loadedModelNames()).toEqual(['B']);
    expect(freePortsOf(pool)).toEqual([]);
  });

  /**
   * stopAll() deleted slot map entries directly instead of freeing them, so it
   * leaked one port per call. `freePorts` is built once in the constructor, so
   * a four-slot pool died on the fifth load and only a window reload recovered
   * it. The release() path was tested; this one never was.
   */
  it('stopAll returns every port to the free list', async () => {
    const pool = new BackendPool(makeConfig(2)); // freePorts [8080, 8081]

    const acquireA = pool.acquire('A');
    harness.pending[0].resolve();
    await acquireA;
    expect(freePortsOf(pool)).toEqual([8081]);

    await pool.stopAll();
    expect(pool.loadedModelNames()).toEqual([]);
    expect([...freePortsOf(pool)].sort()).toEqual([8080, 8081]);
  });

  /**
   * The cleanup after `settleAll` ran only when every stop succeeded, so one
   * backend throwing at termination skipped `removeOwner` and `freeSlot` for
   * every model: the ports were never returned and the owner records stayed
   * published, so another window kept being told a runtime nobody owns is live.
   */
  it('frees every slot even when one backend stop rejects', async () => {
    const pool = new BackendPool(makeConfig(2)); // freePorts [8080, 8081]

    const acquireA = pool.acquire('A');
    harness.pending[0].resolve();
    await acquireA;
    const acquireB = pool.acquire('B');
    harness.pending[1].resolve();
    await acquireB;

    const internals = pool as unknown as {
      freeSlot(model: string, slot: unknown): void;
      sharedRegistry: { removeOwner(key: string): void };
      runtimeKey(model: string): string;
      ollamaSlots: Map<string, unknown>;
    };
    const freed = vi.spyOn(internals, 'freeSlot');
    const owners = vi.spyOn(internals.sharedRegistry, 'removeOwner');
    harness.failPorts.push(8080); // only A's backend fails to terminate

    await expect(pool.stopAll()).rejects.toThrow('termination failed');
    // The error still reaches the caller, and both slots were cleaned anyway.
    expect(freed.mock.calls.map(([model]) => model).sort()).toEqual(['A', 'B']);
    expect(owners.mock.calls.map(([key]) => key).sort()).toEqual(
      ['A', 'B'].map((model) => internals.runtimeKey(model)).sort(),
    );
    expect(internals.ollamaSlots.size).toBe(0);
  });

  it('survives more load/stop cycles than it has ports', async () => {
    const pool = new BackendPool(makeConfig(1)); // freePorts [8080]

    const sequence = ['A', 'B', 'C', 'A'];
    for (const [cycle, model] of sequence.entries()) {
      const acquire = pool.acquire(model);
      harness.pending[cycle].resolve();
      await acquire;
      expect(pool.loadedModelNames()).toEqual([model]);
      await pool.stopAll();
      expect(freePortsOf(pool)).toEqual([8080]);
    }
  });
});

describe('BackendPool delegation safety', () => {
  beforeEach(resetHarness);

  it('rejects a second llama.cpp model at capacity without starting or evicting', async () => {
    const pool = new BackendPool(makeConfig(1));
    const acquireA = pool.acquire('A');
    harness.pending[0].resolve();
    await acquireA;

    const result = pool.canDelegate('A', 'B');

    expect(result.safe).toBe(false);
    expect(result.reason).toContain('B');
    expect(result.reason).toContain('max_simultaneous_models');
    expect(result.reason).toContain('VRAM');
    expect(pool.loadedModelNames()).toEqual(['A']);
    expect(harness.pending).toHaveLength(1);
  });

  it('counts a ready borrowed runtime as loaded, not as needing a port (U04-05)', async () => {
    const pool = new BackendPool(makeConfig(1));
    const acquireA = pool.acquire('A');
    harness.pending[0].resolve();
    await acquireA;
    (pool as unknown as { sharedSlots: Map<string, unknown> }).sharedSlots.set('B', {
      backend: { isReady: () => true, detach: vi.fn(), stop: vi.fn() },
      key: 'runtime-key',
      leaseId: 'lease-1',
    });

    expect(pool.canDelegate('A', 'B')).toEqual({ safe: true });
  });

  it('allows a second llama.cpp model when a port is free', async () => {
    const pool = new BackendPool(makeConfig(2));
    const acquireA = pool.acquire('A');
    harness.pending[0].resolve();
    await acquireA;

    expect(pool.canDelegate('A', 'B')).toEqual({ safe: true });
  });

  it('allows the same base model across profiles', () => {
    const config = makeConfig(1);
    config.profiles = { main: {}, worker: {} };
    const pool = new BackendPool(config);

    expect(pool.canDelegate('A', 'A')).toEqual({ safe: true });
    expect(pool.canDelegate('A@main', 'A@worker')).toEqual({ safe: true });
  });

  it('allows an Ollama target on a best-effort basis', () => {
    const pool = new BackendPool(makeConfig(1));

    expect(pool.canDelegate('A', 'ollama-local')).toEqual({
      safe: true,
      bestEffort: true,
    });
  });

  it('recognises an Ollama target whose provider comes from a group', () => {
    // Group merge runs at request time only, so a raw scan of config.models
    // saw provider: undefined here and classified the model as llama.cpp. It
    // was then gated on a free llama-server slot and dragged through the
    // shared-runtime key derivation, which fails on the absent gguf_path
    // before the daemon is ever reached.
    const config = makeConfig(1);
    config.models.push({ name: 'grouped-ollama', group: 'ollama-board' });
    config.groups = { 'ollama-board': { provider: 'ollama', endpoint: 'http://127.0.0.1:11434' } };
    const pool = new BackendPool(config);

    expect(pool.canDelegate('A', 'grouped-ollama')).toEqual({
      safe: true,
      bestEffort: true,
    });
  });

  it('does not spend a llama.cpp slot on a group-inherited Ollama target', () => {
    const config = makeConfig(1);
    config.models.push({ name: 'grouped-ollama', group: 'ollama-board' });
    config.groups = { 'ollama-board': { provider: 'ollama', endpoint: 'http://127.0.0.1:11434' } };
    const pool = new BackendPool(config);

    // The single port stays free: the daemon needs none.
    void pool.acquire('grouped-ollama').catch(() => {});
    expect(freePortsOf(pool)).toEqual([8080]);
  });
});

describe('BackendPool delegation holds', () => {
  beforeEach(resetHarness);

  async function loadPrimary(pool: BackendPool, name = 'A'): Promise<void> {
    const acquireP = pool.acquire(name);
    harness.pending[harness.pending.length - 1].resolve();
    await acquireP;
  }

  it('at capacity rejects a different llama.cpp target without starting or evicting', async () => {
    const pool = new BackendPool(makeConfig(1));
    await loadPrimary(pool);

    await expect(pool.acquireForDelegation('A', 'B')).rejects.toThrow('max_simultaneous_models');
    expect(pool.loadedModelNames()).toEqual(['A']);
    expect(harness.pending).toHaveLength(1); // no hotSwap was ever started
  });

  it('starts the target when a slot is free', async () => {
    const pool = new BackendPool(makeConfig(2));
    await loadPrimary(pool);

    const holdP = pool.acquireForDelegation('A', 'B');
    harness.pending[1].resolve();
    const hold = await holdP;

    expect(hold.targetKey).toBe('B');
    expect(hold.bestEffort).toBe(false);
    expect(pool.loadedModelNames().sort()).toEqual(['A', 'B']);
    hold.release();
  });

  it('reuses the same backend across profiles of one base model', async () => {
    const cfg = makeConfig(1);
    cfg.profiles = { main: {}, worker: {} };
    const pool = new BackendPool(cfg);
    await loadPrimary(pool, 'A@main');

    const hold = await pool.acquireForDelegation('A@main', 'A@worker');
    expect(harness.pending).toHaveLength(1); // no second spawn
    expect(hold.targetKey).toBe('A');
    hold.release();
  });

  it('reuses an already loaded target', async () => {
    const pool = new BackendPool(makeConfig(2));
    await loadPrimary(pool, 'A');
    await loadPrimary(pool, 'B');

    const hold = await pool.acquireForDelegation('A', 'B');
    expect(harness.pending).toHaveLength(2); // no new hotSwap
    hold.release();
  });

  it('a live hold pins primary and target against concurrent eviction; release unpins', async () => {
    const pool = new BackendPool(makeConfig(2));
    await loadPrimary(pool);
    const holdP = pool.acquireForDelegation('A', 'B');
    harness.pending[1].resolve();
    const hold = await holdP;

    // Concurrent acquire of a third model finds no eviction candidate.
    await expect(pool.acquire('C')).rejects.toThrow('delegation holds');
    expect(pool.loadedModelNames().sort()).toEqual(['A', 'B']);

    hold.release();
    hold.release(); // idempotent — extra calls are no-ops

    // After release, normal LRU eviction applies again. An evicting acquire
    // boots only once the evicted backend has stopped, so let that settle.
    const acquireC = pool.acquire('C');
    await flush();
    harness.pending[2].resolve();
    await acquireC;
    expect(pool.loadedModelNames()).toContain('C');
  });

  it('pins apply during the in-flight target boot (TOCTOU window)', async () => {
    const pool = new BackendPool(makeConfig(2));
    await loadPrimary(pool);
    const holdP = pool.acquireForDelegation('A', 'B'); // boot parked

    await expect(pool.acquire('C')).rejects.toThrow('delegation holds');

    harness.pending[1].resolve();
    const hold = await holdP;
    expect(pool.loadedModelNames().sort()).toEqual(['A', 'B']);
    hold.release();
  });

  it('a failed target boot rejects and unpins the primary', async () => {
    const pool = new BackendPool(makeConfig(2));
    await loadPrimary(pool);
    const holdP = pool.acquireForDelegation('A', 'B');
    holdP.catch(() => {});

    harness.pending[1].reject(new Error('boot boom'));
    await expect(holdP).rejects.toThrow('boot boom');

    // A is unpinned again: release() would throw if a hold still pinned it.
    await pool.release('A');
    expect(pool.loadedModelNames()).toEqual([]);
  });

  it('release() refuses to stop a model pinned by a live hold', async () => {
    const pool = new BackendPool(makeConfig(2));
    await loadPrimary(pool);
    const holdP = pool.acquireForDelegation('A', 'B');
    harness.pending[1].resolve();
    const hold = await holdP;

    await expect(pool.release('A')).rejects.toThrow('delegation hold');
    await expect(pool.release('B')).rejects.toThrow('delegation hold');

    hold.release();
    await pool.release('B');
    expect(pool.loadedModelNames()).toEqual(['A']);
  });

  it('Ollama targets produce best-effort holds', async () => {
    const pool = new BackendPool(makeConfig(1)); // ollama needs no port slot
    await loadPrimary(pool);

    const holdP = pool.acquireForDelegation('A', 'ollama-local');
    harness.pending[1].resolve();
    const hold = await holdP;
    expect(hold.bestEffort).toBe(true);
    expect(hold.targetKey).toBe('ollama-local');
    hold.release();
  });

  it('surfaces an Ollama daemon load failure clearly and unpins', async () => {
    const pool = new BackendPool(makeConfig(1));
    await loadPrimary(pool);
    const holdP = pool.acquireForDelegation('A', 'ollama-local');
    holdP.catch(() => {});

    harness.pending[1].reject(new Error('daemon stalled'));
    await expect(holdP).rejects.toThrow(
      'Ollama daemon failed to load delegation target "ollama-local": daemon stalled',
    );
    await pool.release('A'); // primary unpinned again
  });
});

/**
 * A borrowed runtime is a llama-server owned by ANOTHER Forge window. Releasing
 * it must detach this client only: killing the process would pull VRAM out from
 * under the owner, and failing to clean up the lease leaves the owner unable to
 * unload forever (the two halves of HIGH-1/HIGH-2).
 */
describe('BackendPool borrowed-runtime release', () => {
  beforeEach(resetHarness);

  interface SharedProbe {
    detach: ReturnType<typeof vi.fn>;
    stop: ReturnType<typeof vi.fn>;
    released: string[];
  }

  function withBorrowedSlot(pool: BackendPool, detachImpl?: () => Promise<void>): SharedProbe {
    const probe: SharedProbe = {
      detach: vi.fn(detachImpl ?? (() => Promise.resolve())),
      stop: vi.fn(() => Promise.resolve()),
      released: [],
    };
    const internals = pool as unknown as {
      sharedSlots: Map<string, unknown>;
      sharedRegistry: { releaseLease: (key: string, id: string) => void };
    };
    internals.sharedSlots.set('A', {
      backend: { detach: probe.detach, stop: probe.stop },
      key: 'runtime-key',
      leaseId: 'lease-1',
    });
    internals.sharedRegistry.releaseLease = (_key, id) => probe.released.push(id);
    return probe;
  }

  it('detaches instead of stopping, so the owner process survives', async () => {
    const pool = new BackendPool(makeConfig(1));
    const probe = withBorrowedSlot(pool);

    await pool.release('A');

    expect(probe.detach).toHaveBeenCalledTimes(1);
    expect(probe.stop).not.toHaveBeenCalled();
    expect(probe.released).toEqual(['lease-1']);
    expect(pool.isLoaded('A')).toBe(false);
    expect(pool.loadedModelNames()).toEqual([]);
  });

  it('still releases the lease and the slot when detach fails', async () => {
    const pool = new BackendPool(makeConfig(1));
    const probe = withBorrowedSlot(pool, () => Promise.reject(new Error('endpoint vanished')));

    // The failure surfaces — it is not swallowed — but cleanup happened anyway.
    await expect(pool.release('A')).rejects.toThrow('endpoint vanished');

    expect(probe.released).toEqual(['lease-1']);
    expect(pool.isLoaded('A')).toBe(false);
  });

  it('counts a borrowed runtime as ready, not merely loaded', () => {
    const pool = new BackendPool(makeConfig(1));
    const internals = pool as unknown as { sharedSlots: Map<string, unknown> };
    internals.sharedSlots.set('A', {
      backend: { isReady: () => true, detach: vi.fn(), stop: vi.fn() },
      key: 'runtime-key',
      leaseId: 'lease-1',
    });

    // Before the fix this window reported loaded=true / ready=false and the
    // status bar and prompt gate disagreed about the same backend.
    expect(pool.isLoaded('A')).toBe(true);
    expect(pool.isAnyReady()).toBe(true);
  });

  it('does not consume a port slot: borrowing never touches freePorts', async () => {
    const pool = new BackendPool(makeConfig(1));
    withBorrowedSlot(pool);
    expect(freePortsOf(pool)).toEqual([8080]);
    await pool.release('A');
    expect(freePortsOf(pool)).toEqual([8080]);
  });
});

/**
 * freePorts is built once, in the constructor. If a hot reload could change the
 * settings it was built from, capacity policy would read a slot layout the pool
 * does not actually have — so those settings are pinned until a window reload.
 */
describe('BackendPool structural config reload', () => {
  beforeEach(resetHarness);

  it('applies non-structural changes immediately and silently', () => {
    const pool = new BackendPool(makeConfig(2));
    const next = { ...makeConfig(2), active_model: 'B' } as ForgeConfig;

    pool.applyForgeConfig(next);

    expect(warnings).toEqual([]);
    expect(configOf(pool).active_model).toBe('B');
  });

  it('pins max_simultaneous_models and warns instead of diverging', () => {
    const pool = new BackendPool(makeConfig(2)); // freePorts [8080, 8081]

    pool.applyForgeConfig(makeConfig(4));

    // Both the physical ports AND the value policy reads stay at the old layout.
    expect(freePortsOf(pool)).toEqual([8080, 8081]);
    expect(configOf(pool).max_simultaneous_models).toBe(2);
    expect(warnings[0]).toContain('max_simultaneous_models');
    expect(warnings[0]).toContain('reload');
  });

  it('pins llama_server.port', () => {
    const pool = new BackendPool(makeConfig(1));
    const moved = makeConfig(1);
    moved.llama_server = { ...moved.llama_server, port: 9000 };

    pool.applyForgeConfig(moved);

    expect(freePortsOf(pool)).toEqual([8080]);
    expect(configOf(pool).llama_server.port).toBe(8080);
    expect(warnings[0]).toContain('llama_server.port');
  });
});

describe('residency reporting for the sidebar dot', () => {
  beforeEach(resetHarness);

  it('separates resident-but-starting from ready', async () => {
    const pool = new BackendPool(makeConfig(1));

    expect(pool.isLoaded('A')).toBe(false);
    expect(pool.isModelReady('A')).toBe(false);

    const acquireA = pool.acquire('A');
    await flush();
    // Slot taken, llama-server still reading weights: the gap the dot exists for.
    expect(pool.isLoaded('A')).toBe(true);
    expect(pool.isModelReady('A')).toBe(false);

    harness.pending[0].resolve();
    await acquireA;
    expect(pool.isModelReady('A')).toBe(true);
  });

  it('changes signature when readiness flips without residency moving', async () => {
    const pool = new BackendPool(makeConfig(1));

    const acquireA = pool.acquire('A');
    await flush();
    const starting = pool.residencySignature();

    harness.pending[0].resolve();
    await acquireA;

    // Same single resident model both times — only readiness moved.
    expect(pool.loadedModelNames()).toEqual(['A']);
    expect(pool.residencySignature()).not.toBe(starting);
  });

  it('is stable when nothing moves, so the sidebar skips the repost', async () => {
    const pool = new BackendPool(makeConfig(1));
    const acquireA = pool.acquire('A');
    harness.pending[0].resolve();
    await acquireA;

    expect(pool.residencySignature()).toBe(pool.residencySignature());
  });

  it('drops the evicted model from the signature', async () => {
    const pool = new BackendPool(makeConfig(1)); // one port: B evicts A
    const acquireA = pool.acquire('A');
    harness.pending[0].resolve();
    await acquireA;
    const withA = pool.residencySignature();

    const acquireB = pool.acquire('B');
    await flush();
    harness.pending[1]?.resolve();
    await acquireB;

    expect(pool.residencySignature()).not.toBe(withA);
    expect(pool.isLoaded('A')).toBe(false);
  });
});

/**
 * The half of docs/plans/LAPTOP_MODEL_STARTER_PLAN.md that lives in the pool:
 * a remote lease is one entry in the SAME turn-pin counter a sidebar turn uses,
 * and a release drops the lease before it stops the server. Both halves matter:
 * the pin is what makes `makeRoom`, `freeVramForExternal` and the LRU eviction
 * leave a laptop's model alone, and dropping the lease on release is what
 * keeps a desktop `/unloadModel` from leaving a pin with nothing behind it — a
 * pin like that would report the model busy for the rest of the window's life.
 */
describe('BackendPool remote pins and leases', () => {
  beforeEach(resetHarness);

  it('pinModel makes a model busy, and its unpin (called twice) clears it', async () => {
    const pool = new BackendPool(makeConfig(1));
    const acquireA = pool.acquire('A');
    harness.pending[0].resolve();
    await acquireA;
    expect(pool.isBusy('A')).toBe(false);

    const unpin = pool.pinModel('A');
    expect(pool.isBusy('A')).toBe(true);
    unpin();
    unpin(); // idempotent: a double unpin must not go below the holder's count
    expect(pool.isBusy('A')).toBe(false);
  });

  it('a pinned model is never the LRU eviction candidate', async () => {
    const pool = new BackendPool(makeConfig(1)); // one port: the next load must evict
    const acquireA = pool.acquire('A');
    harness.pending[0].resolve();
    await acquireA;
    const unpin = pool.pinModel('A');

    await expect(pool.acquire('B')).rejects.toThrow(/no free slot and no eviction candidate/);
    expect(pool.loadedModelNames()).toEqual(['A']);
    expect(harness.events.filter((event) => event.startsWith('stop:'))).toEqual([]);
    unpin();
  });

  it('release drops the remote lease before it stops the server', async () => {
    const releaser: RemoteLeaseReleaser = {
      releaseLeasesFor: (model) => {
        harness.events.push(`lease:${model}`);
      },
      releaseAllLeases: () => {
        harness.events.push('lease:all');
      },
    };
    const pool = new BackendPool(makeConfig(1), undefined, undefined, releaser);
    const acquireA = pool.acquire('A');
    harness.pending[0].resolve();
    await acquireA;

    await pool.release('A');
    expect(harness.events).toEqual(['hotSwap:8080', 'lease:A', 'stop:8080']);
  });

  it('stopAll drops every lease before stopping any server', async () => {
    const releaser: RemoteLeaseReleaser = {
      releaseLeasesFor: (model) => {
        harness.events.push(`lease:${model}`);
      },
      releaseAllLeases: () => {
        harness.events.push('lease:all');
      },
    };
    const pool = new BackendPool(makeConfig(1), undefined, undefined, releaser);
    const acquireA = pool.acquire('A');
    harness.pending[0].resolve();
    await acquireA;
    harness.events.length = 0;

    await pool.stopAll();
    expect(harness.events).toEqual(['lease:all', 'stop:8080']);
  });

  it('a desktop release drops a real lease and its pin in one call', async () => {
    const leases = new ModelStarterLeases(() => 600_000);
    const pool = new BackendPool(makeConfig(1), undefined, undefined, leases);
    const acquireA = pool.acquire('A');
    harness.pending[0].resolve();
    await acquireA;

    const unpin = vi.fn(pool.pinModel('A'));
    leases.grant({ client: 'laptop-1', model: 'A', port: 8080, kind: 'llama.cpp', release: unpin });
    expect(pool.isBusy('A')).toBe(true);
    expect(leases.hasLease('A')).toBe(true);

    await pool.release('A');
    expect(leases.hasLease('A')).toBe(false);
    expect(unpin).toHaveBeenCalledOnce();
    expect(pool.isBusy('A')).toBe(false);
    expect(pool.loadedModelNames()).toEqual([]);
    // Releasing a model nobody leased is a no-op, which is what makes the hook
    // safe to call from every release path.
    await pool.release('B');
    expect(unpin).toHaveBeenCalledOnce();
  });

  it('stopAll releases every lease, so /unloadall is the owner winning', async () => {
    const leases = new ModelStarterLeases(() => 600_000);
    const pool = new BackendPool(makeConfig(2), undefined, undefined, leases);
    const acquireA = pool.acquire('A');
    harness.pending[0].resolve();
    await acquireA;
    leases.grant({
      client: 'laptop-1',
      model: 'A',
      port: 8080,
      kind: 'llama.cpp',
      release: pool.pinModel('A'),
    });
    expect(leases.size).toBe(1);

    await pool.stopAll();
    expect(leases.size).toBe(0);
    expect(pool.isBusy('A')).toBe(false);
  });
});

describe('BackendPool shared runtime and models it does not spawn llama-server for', () => {
  beforeEach(resetHarness);

  /** Rooted in a temp folder: `publish` writes owner records to disk. Every
   *  folder is removed again — the repo's temp guard fails a test that leaks one. */
  const tempRoots: string[] = [];
  afterEach(() => {
    for (const dir of tempRoots.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
  });
  const tempRegistry = (): SharedRuntimeRegistry => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-pool-registry-'));
    tempRoots.push(root);
    return new SharedRuntimeRegistry(root);
  };

  it('acquires an openai-compatible model while shared_runtime is on', async () => {
    // The llama-updates post-check of 2026-11-17: restartModel() released the
    // Strata chat model and re-acquired it. The shared-runtime borrow asked for
    // that model's llama-server identity, which is composed from llama.cpp argv,
    // and a Strata entry carries no gguf_path — so the acquire threw with
    // "missing gguf_path for llama.cpp" before it could adopt the server that
    // was already answering, and the updater rolled the binary back.
    const cfg = makeConfig(1);
    cfg.shared_runtime = { enabled: true };
    cfg.models.push({
      name: 'strata-multi',
      provider: 'openai-compatible',
      endpoint: 'http://127.0.0.1:8091',
    });
    const pool = new BackendPool(cfg, tempRegistry());

    const acquire = pool.acquire('strata-multi');
    await flush(); // the borrow is awaited, so the boot starts one microtask later
    harness.pending[0].resolve();
    await expect(acquire).resolves.toBeDefined();
    expect(pool.loadedModelNames()).toEqual(['strata-multi']);
  });

  it('reads an unknown external engine as loaded for memory, but not confirmed until seen', () => {
    // isLoaded counts an unknown external as loaded (memory planning); isConfirmedLoaded,
    // the Monitor picker's answer, does not until markInUse or a probe confirms it.
    const cfg = makeConfig(1);
    cfg.models.push({
      name: 'strata-x',
      provider: 'openai-compatible',
      endpoint: 'http://127.0.0.1:8095/v1',
      stats: 'strata',
      unload_path: '/v1/unload',
    });
    const servers = new ExternalModelServers(
      () => cfg,
      async () => 'token',
      fetch,
    );
    const pool = new BackendPool(cfg, tempRegistry(), servers);

    expect(pool.isLoaded('strata-x')).toBe(true);
    expect(pool.isConfirmedLoaded('strata-x')).toBe(false);

    servers.markInUse('strata-x');
    expect(pool.isConfirmedLoaded('strata-x')).toBe(true);
  });

  it('still publishes the llama-server it spawns while shared_runtime is on', async () => {
    const cfg = makeConfig(1);
    cfg.shared_runtime = { enabled: true };
    const registry = tempRegistry();
    const pool = new BackendPool(cfg, registry);

    const acquire = pool.acquire('A');
    await flush(); // the borrow is awaited, so the boot starts one microtask later
    harness.pending[0].resolve();
    await acquire;

    const key = sharedRuntimeKey(resolveSpawnModel(cfg, 'A'), cfg.llama_server);
    expect(registry.find(key)?.model).toBe('A');
  });
});

describe('the model-server-ready listener the pool owns', () => {
  beforeEach(resetHarness);

  it('announces a server this pool brought up, to the one listener the window set', async () => {
    const pool = new BackendPool(makeConfig(2)); // freePorts [8080, 8081]
    const seen: string[] = [];
    pool.setModelServerReadyListener?.((modelName) => seen.push(modelName));

    const acquireA = pool.acquire('A');
    harness.pending[0].resolve();
    await acquireA;
    expect(seen).toEqual(['A']);

    // Clearing it, as the window's dispose hook does, ends the announcements —
    // and a second server still starts and serves, it simply says nothing.
    pool.setModelServerReadyListener?.(undefined);
    const acquireB = pool.acquire('B');
    harness.pending[1].resolve();
    await acquireB;
    expect(pool.loadedModelNames()).toEqual(['A', 'B']);
    expect(seen).toEqual(['A']);
  });

  it('swallows a listener that throws, so a failed panel never fails a start', async () => {
    const pool = new BackendPool(makeConfig(1));
    pool.setModelServerReadyListener?.(() => {
      throw new Error('webview refused to open');
    });
    const acquireA = pool.acquire('A');
    harness.pending[0].resolve();
    await expect(acquireA).resolves.toBeDefined();
    expect(pool.isLoaded('A')).toBe(true);
  });
});

describe('BackendPool.showConsole', () => {
  beforeEach(resetHarness);

  /** Boot a model through the fake DirectBackend, which parks every hotSwap on a
   *  deferred: resolve the one this acquire just created, then await it. */
  async function boot(pool: BackendPool, name: string): Promise<void> {
    const acquired = pool.acquire(name);
    harness.pending[harness.pending.length - 1].resolve();
    await acquired;
  }

  it('answers false when there is no slot at all - the case that used to be silent', () => {
    const pool = new BackendPool(makeConfig(1));

    expect(pool.showConsole()).toBe(false);
    expect(harness.consoleShown).toEqual([]);
  });

  it('reveals the named model slot, not the last acquired one', async () => {
    const pool = new BackendPool(makeConfig(2)); // freePorts [8080, 8081]
    await boot(pool, 'A');
    await boot(pool, 'B'); // the most recently acquired model
    harness.consoleShown.length = 0;

    expect(pool.showConsole('A')).toBe(true);
    expect(harness.consoleShown).toEqual([8080]);

    // With no name asked, the most recently acquired model is the fair answer.
    expect(pool.showConsole()).toBe(true);
    expect(harness.consoleShown).toEqual([8080, 8081]);
  });

  it('reaches the same slot through a profiled or aliased name', async () => {
    const pool = new BackendPool(makeConfig(1));
    // A migration-shim alias, read live by `poolKey`: `a-alias` is model `A`.
    configOf(pool).aliases = { 'a-alias': 'A' };
    await boot(pool, 'A');
    harness.consoleShown.length = 0;

    expect(pool.showConsole('A@fast')).toBe(true);
    expect(pool.showConsole('a-alias')).toBe(true);
    expect(harness.consoleShown).toEqual([8080, 8080]);
  });

  it('answers false for a model this window never spawns a slot for', async () => {
    const pool = new BackendPool(makeConfig(1));
    await boot(pool, 'A');
    harness.consoleShown.length = 0;

    // Ollama (and a Strata server) owns no port slot: the caller has to hear
    // that, so it can reveal the followed log or say what is missing.
    expect(pool.showConsole('ollama-local')).toBe(false);
    expect(harness.consoleShown).toEqual([]);
  });
});

describe('BackendPool.isConfirmedLoaded', () => {
  beforeEach(resetHarness);

  it('is true for a direct backend spawn, as isLoaded is', async () => {
    const pool = new BackendPool(makeConfig(1));
    const acquireA = pool.acquire('A');
    await flush();
    expect(pool.isConfirmedLoaded('A')).toBe(true);
    harness.pending[0].resolve();
    await acquireA;
  });

  it('is false while nothing is loaded', () => {
    const pool = new BackendPool(makeConfig(1));
    expect(pool.isConfirmedLoaded('A')).toBe(false);
    expect(pool.isLoaded('A')).toBe(false);
  });
});
