import * as http from 'http';
import * as net from 'net';
import type { AddressInfo } from 'net';
import { describe, it, expect, afterEach, vi } from 'vitest';
import { ControlServer, type ControlServerDeps } from '../../src/backend/ControlServer';
import { startPortReclaim } from '../../src/backend/controlPortReclaim';
import type { AgentRoutes } from '../../src/backend/agentRoutes';
import { buildControlChatProxy, ProxyError } from '../../src/llm/ControlChatProxy';
import type { IBackendPool } from '../../src/backend/BackendPool';
import type { BackendController } from '../../src/backend/BackendController';
import type { ForgeConfig } from '../../src/config/types';
import { testConfig } from '../support/configFixture';
import type { IControlServerRegistry } from '../../src/backend/ControlServerRegistry';
import { ExternalServerBusyError } from '../../src/backend/ExternalModelServers';
import { ExternalBusyError } from '../../src/backend/poolAcquisition';
import { findFreeLoopbackPort } from '../support/listenLoopback';

function fakeController(model: string): BackendController {
  return {
    start: async () => {},
    stop: async () => {},
    showConsole: () => {},
    isReady: () => true,
    baseUrl: () => 'http://127.0.0.1:8080',
    loadedModel: () => model,
    hotSwap: async () => {},
    applyForgeConfig: () => {},
  };
}

class FakePool implements IBackendPool {
  readonly loaded = new Map<string, BackendController>();
  /** When set, acquire waits this long — lets concurrent /ensure calls overlap. */
  // kept: a fake's simulated latency, and it has to be real time because the
  // calls it overlaps are real HTTP round trips.
  acquireDelayMs = 0;

  /** Set by a test to make `prepareExternal` fail, for the /ensure error paths. */
  prepareExternalError: Error | undefined;
  readonly prepareExternalCalls: string[] = [];
  async acquire(name: string): Promise<BackendController> {
    if (this.acquireDelayMs) await new Promise((r) => setTimeout(r, this.acquireDelayMs));
    if (!this.loaded.has(name)) this.loaded.set(name, fakeController(name));
    return this.loaded.get(name)!;
  }
  canDelegate(): { safe: boolean } {
    return { safe: true };
  }
  async acquireForDelegation(): Promise<never> {
    throw new Error('not used');
  }
  parallelCapacity(): number {
    return 1;
  }
  modelBaseUrl(): string | null {
    return null;
  }
  /** A managed engine (Strata): started by its own launcher, resident on a fixed
   *  endpoint — resident like `ExternalModelServers.isLoaded`, but never holding a
   *  llama.cpp slot, so `loadedModelNames()` must not list it. */
  readonly preparedExternal = new Map<string, BackendController>();
  prepareExternal: ((name: string) => Promise<void>) | undefined = async (
    name: string,
  ): Promise<void> => {
    if (this.prepareExternalError) throw this.prepareExternalError;
    this.prepareExternalCalls.push(name);
    if (!this.preparedExternal.has(name)) {
      this.preparedExternal.set(name, fakeController(name));
    }
  };
  /** Every release, with the `stopExternal` flag that `POST /unload {stop:true}` sets. */
  readonly releaseCalls: Array<{ name: string; stopExternal?: boolean }> = [];
  async release(name: string, stopExternal?: boolean): Promise<void> {
    this.releaseCalls.push({ name, stopExternal });
    this.loaded.delete(name);
    this.preparedExternal.delete(name);
  }
  async stopAll(): Promise<void> {
    this.loaded.clear();
  }
  async refreshExternalResidency(): Promise<void> {}
  applyForgeConfig(): void {}
  showConsole(): boolean {
    return false;
  }
  isAnyReady(): boolean {
    return this.loaded.size > 0;
  }
  loadedModelNames(): string[] {
    return [...this.loaded.keys()];
  }
  /** Models a sidebar turn is using, outside the control server's holds. */
  readonly busy = new Set<string>();
  isBusy(name: string): boolean {
    return this.busy.has(name);
  }
  loadedModelsExcept(name: string): string[] {
    return this.loadedModelNames().filter((loaded) => loaded !== name);
  }
  async runningExternalNames(): Promise<string[]> {
    return [];
  }
  isModelReady(name: string): boolean {
    return this.loaded.has(name) || this.preparedExternal.has(name);
  }
  backendProcesses(): readonly [] {
    return [];
  }
  residencySignature(): string {
    return [...this.loaded.keys()].sort().join(',');
  }
  isLoaded(name: string): boolean {
    return this.loaded.has(name) || this.preparedExternal.has(name);
  }
  /** A prepared external engine is confirmed resident, so it counts here too. */
  isConfirmedLoaded(name: string): boolean {
    return this.loaded.has(name) || this.preparedExternal.has(name);
  }
}

function makeConfig(port: number, maxModels = 1): ForgeConfig {
  return testConfig({
    models: [
      { name: 'A', provider: 'llama.cpp', gguf_path: '/a.gguf' },
      { name: 'B', provider: 'llama.cpp', gguf_path: '/b.gguf' },
      { name: 'grok', provider: 'openrouter', api_key_secret: 'forge.grok' },
    ],
    active_model: 'A',
    llama_server: {},
    max_simultaneous_models: maxModels,
    control_server: { enabled: true, port },
  });
}

/** Config with a short_name/category on one model and two prefix-ambiguous
 *  models for exercising step-8 fuzzy resolution on the control endpoints. */
function makeFuzzyConfig(port: number, maxModels = 4): ForgeConfig {
  return testConfig({
    models: [
      {
        name: 'gemma4-26b-a4b-it-iq3s',
        provider: 'llama.cpp',
        gguf_path: '/gemma.gguf',
        short_name: 'gemma4',
        category: 'coding',
      },
      { name: 'gemma4-12b', provider: 'llama.cpp', gguf_path: '/gemma12.gguf' },
      { name: 'B', provider: 'llama.cpp', gguf_path: '/b.gguf' },
    ],
    active_model: 'B',
    llama_server: {},
    max_simultaneous_models: maxModels,
    control_server: { enabled: true, port },
  });
}

function makeGroupedProviderConfig(port: number): ForgeConfig {
  return testConfig({
    models: [
      { name: 'local-ollama', group: 'ollama-local' },
      { name: 'cloud-grok', group: 'cloud-group', api_key_secret: 'forge.grok' },
    ],
    groups: {
      'ollama-local': { provider: 'ollama', endpoint: 'http://127.0.0.1:11434' },
      'cloud-group': { provider: 'openrouter' },
    },
    active_model: 'local-ollama',
    llama_server: {},
    control_server: { enabled: true, port },
  });
}

/** One model of every kind a caller must be able to tell apart: a managed engine
 *  with a `stop_command` (Strata), a managed engine without one, a true
 *  openai-compatible cloud entry, an Ollama `:cloud` name, a CLI agent, and
 *  another desktop's server (`remote_start`). */
function makeManagedConfig(port: number, maxModels = 2): ForgeConfig {
  return testConfig({
    models: [
      { name: 'A', provider: 'llama.cpp', gguf_path: '/a.gguf' },
      {
        name: 'strata',
        provider: 'openai-compatible',
        endpoint: 'http://127.0.0.1:8090',
        unload_path: '/unload',
        stop_command: ['stop-strata.bat'],
        gpus: [0],
      },
      {
        name: 'strata-nostop',
        provider: 'openai-compatible',
        endpoint: 'http://127.0.0.1:8091',
        unload_path: '/unload',
      },
      { name: 'cerebras', provider: 'openai-compatible', endpoint: 'https://api.cerebras.ai' },
      { name: 'ollama-cloud', provider: 'ollama', endpoint: 'http://127.0.0.1:11434' },
      { name: 'claude-code', provider: 'cli', cli: 'claude' },
      {
        name: 'desktop-maya',
        provider: 'openai-compatible',
        endpoint: 'http://100.64.0.1:8070',
        remote_start: { starter: 'http://100.64.0.1:8798', model: 'maya' },
      },
    ],
    active_model: 'A',
    llama_server: {},
    max_simultaneous_models: maxModels,
    control_server: { enabled: true, port },
  });
}

// Default test deps: probe always passes instantly, no eviction grace. Individual
// tests override what they exercise (slow/failing probe, grace window).
const testDeps = (over: ControlServerDeps = {}): ControlServerDeps => ({
  probe: async () => true,
  readinessIntervalMs: 5,
  readinessTimeoutMs: 500,
  evictionGraceMs: 0,
  ...over,
});

let currentToken = '';

async function waitReady(server: ControlServer): Promise<string> {
  // real socket: the listener has to answer /healthz before its token is worth
  // reading, so wait for that answer with a stated deadline instead of counting
  // 20 ms attempts.
  await vi.waitFor(
    async () =>
      expect((await fetch(`http://127.0.0.1:${server.status().port}/healthz`)).ok).toBe(true),
    { timeout: 5_000 },
  );
  const base = `http://127.0.0.1:${server.status().port}`;
  currentToken = server.token;
  return base;
}

const post = (base: string, model: string, route = 'ensure'): Promise<Response> =>
  fetch(`${base}/${route}`, {
    method: 'POST',
    headers: { authorization: `Bearer ${currentToken}`, 'content-type': 'application/json' },
    body: JSON.stringify({ model }),
  });

/** POST with an arbitrary body — what exercises `/unload {stop: true}` and the
 *  validation around it, where `{ model }` alone would prove nothing. */
const postJson = (
  base: string,
  route: string,
  payload: Record<string, unknown>,
): Promise<Response> =>
  fetch(`${base}/${route}`, {
    method: 'POST',
    headers: { authorization: `Bearer ${currentToken}`, 'content-type': 'application/json' },
    body: JSON.stringify(payload),
  });

const get = (base: string, path: string): Promise<Response> =>
  fetch(`${base}/${path}`, { headers: { authorization: `Bearer ${currentToken}` } });

/** A listener squatting on a fresh loopback port, so the control server's
 *  first bind of that port loses with EADDRINUSE. `release` frees it again. */
async function occupyPort(): Promise<{ port: number; release: () => Promise<void> }> {
  const blocker = http.createServer();
  await new Promise<void>((resolve) => blocker.listen(0, '127.0.0.1', resolve));
  return {
    port: (blocker.address() as AddressInfo).port,
    release: () => new Promise<void>((resolve) => blocker.close(() => resolve())),
  };
}

/** True while something on this TCP port accepts a connection. */
const acceptsConnection = (port: number): Promise<boolean> =>
  new Promise((resolve) => {
    const socket = net.connect(port, '127.0.0.1');
    socket.once('connect', () => {
      socket.destroy();
      resolve(true);
    });
    socket.once('error', () => resolve(false));
  });

/** True while an HTTP listener at this URL answers GET /healthz. */
const answersHealthz = (url: string): Promise<boolean> =>
  new Promise((resolve) => {
    const request = http.get(`${url}/healthz`, (response) => {
      response.resume();
      response.once('end', () => resolve(true));
    });
    request.once('error', () => resolve(false));
  });

describe('ControlServer', () => {
  let server: ControlServer | undefined;
  afterEach(() => {
    server?.dispose();
    server = undefined;
  });

  it('publishes discovery after listening and removes only its PID on disposal', async () => {
    const port = await findFreeLoopbackPort();
    let base = '';
    const registry: IControlServerRegistry = {
      publish: vi.fn(),
      removeIfOwned: vi.fn(),
    };
    server = new ControlServer(
      new FakePool(),
      makeConfig(port),
      testDeps({ registry, version: '0.12.27' }),
    );
    server.start();
    base = await waitReady(server!);

    expect(registry.publish).toHaveBeenCalledWith(
      expect.objectContaining({ url: base, pid: process.pid, version: '0.12.27' }),
    );
    server.dispose();
    expect(registry.removeIfOwned).toHaveBeenCalledWith(process.pid);
    server = undefined;
  });

  it('publishes the agent endpoint when routes are enabled after the server is already listening', async () => {
    const port = await findFreeLoopbackPort();
    server = new ControlServer(new FakePool(), makeConfig(port), testDeps());
    server.start();
    await waitReady(server);

    const onListening = vi.fn();
    const routes = {
      setEnabled: vi.fn(),
      onListening,
      dispose: vi.fn(),
    } as unknown as AgentRoutes;
    const config = makeConfig(port);
    server.applyForgeConfig({
      ...config,
      agent_bus: {
        enabled: true,
        claude_cli: 'claude',
        codex_cli: 'codex',
        copilot_cli: 'copilot',
        copilot_model: 'default',
        antigravity_cli: 'agy',
        antigravity_ide_store: 'antigravity',
      },
    });
    server.setAgentRoutes(routes);

    expect(onListening).toHaveBeenCalledOnce();
    expect(onListening).toHaveBeenCalledWith(`http://127.0.0.1:${port}`);
  });

  it('gives a second Forge window an agent endpoint when the configured port is busy', async () => {
    const blocker = http.createServer();
    await new Promise<void>((resolve) => blocker.listen(0, '127.0.0.1', resolve));
    try {
      const port = (blocker.address() as AddressInfo).port;
      const config = makeConfig(port);
      config.agent_bus = {
        enabled: true,
        claude_cli: '',
        codex_cli: '',
        copilot_cli: '',
        copilot_model: '',
        antigravity_cli: '',
        antigravity_ide_store: 'antigravity',
      };
      const onListening = vi.fn();
      const registry: IControlServerRegistry = { publish: vi.fn(), removeIfOwned: vi.fn() };
      const routes = {
        setEnabled: vi.fn(),
        onListening,
        dispose: vi.fn(),
      } as unknown as AgentRoutes;
      server = new ControlServer(
        new FakePool(),
        config,
        testDeps({ agentRoutes: routes, registry }),
      );
      server.start();
      await vi.waitFor(() => expect(onListening).toHaveBeenCalledOnce());

      const url = onListening.mock.calls[0]?.[0] as string;
      expect(server.status().port).not.toBe(port);
      const ok = await new Promise<boolean>((resolve, reject) => {
        const request = http.get(`${url}/healthz`, (response) => {
          response.resume();
          response.once('end', () => {
            const status = response.statusCode ?? 0;
            resolve(status >= 200 && status < 300);
          });
        });
        request.once('error', reject);
      });
      expect(ok).toBe(true);
      expect(registry.publish).not.toHaveBeenCalled();
    } finally {
      await new Promise<void>((resolve) => blocker.close(() => resolve()));
    }
  });

  it('takes the configured port back once it frees up, with no agent bus', async () => {
    const blocker = await occupyPort();
    const port = blocker.port;
    try {
      const registry: IControlServerRegistry = { publish: vi.fn(), removeIfOwned: vi.fn() };
      const control = new ControlServer(
        new FakePool(),
        makeConfig(port),
        testDeps({ registry, reclaimIntervalMs: 20 }),
      );
      server = control;
      control.start();
      // The losing bind is reported asynchronously, so the listener is gone once
      // the error lands: with the agent bus off there is no fallback at all.
      await vi.waitFor(() => expect(control.status().listening).toBe(false));

      await blocker.release();
      await vi.waitFor(() =>
        expect(registry.publish).toHaveBeenCalledWith(
          expect.objectContaining({
            url: `http://127.0.0.1:${port}`,
            pid: process.pid,
            token: control.token,
          }),
        ),
      );
      expect(control.status().listening).toBe(true);
      expect(control.status().port).toBe(port);
      expect(await answersHealthz(`http://127.0.0.1:${port}`)).toBe(true);
    } finally {
      await blocker.release();
    }
  });

  it('moves from the fallback port to the configured port and republishes', async () => {
    const blocker = await occupyPort();
    const port = blocker.port;
    try {
      const config = makeConfig(port);
      config.agent_bus = {
        enabled: true,
        claude_cli: '',
        codex_cli: '',
        copilot_cli: '',
        copilot_model: '',
        antigravity_cli: '',
        antigravity_ide_store: 'antigravity',
      };
      const onListening = vi.fn();
      const registry: IControlServerRegistry = { publish: vi.fn(), removeIfOwned: vi.fn() };
      const routes = {
        setEnabled: vi.fn(),
        onListening,
        dispose: vi.fn(),
      } as unknown as AgentRoutes;
      const control = new ControlServer(
        new FakePool(),
        config,
        testDeps({ agentRoutes: routes, registry, reclaimIntervalMs: 20 }),
      );
      server = control;
      control.start();
      await vi.waitFor(() => expect(onListening).toHaveBeenCalledOnce());
      const fallbackUrl = onListening.mock.calls[0]?.[0] as string;
      expect(fallbackUrl).not.toBe(`http://127.0.0.1:${port}`);
      expect(control.status().port).not.toBe(port);

      await blocker.release();
      await vi.waitFor(() => expect(onListening).toHaveBeenCalledWith(`http://127.0.0.1:${port}`));
      expect(onListening).toHaveBeenCalledTimes(2);
      expect(control.status().port).toBe(port);
      expect(registry.publish).toHaveBeenCalledTimes(1);
      expect(registry.publish).toHaveBeenCalledWith(
        expect.objectContaining({ url: `http://127.0.0.1:${port}`, pid: process.pid }),
      );
      // The fallback listener is closed, so its port no longer answers.
      expect(await answersHealthz(fallbackUrl)).toBe(false);
      expect(await answersHealthz(`http://127.0.0.1:${port}`)).toBe(true);
    } finally {
      await blocker.release();
    }
  });

  it('never shares the configured port with the window that holds it', async () => {
    const blocker = await occupyPort();
    const port = blocker.port;
    try {
      const registry: IControlServerRegistry = { publish: vi.fn(), removeIfOwned: vi.fn() };
      const control = new ControlServer(
        new FakePool(),
        makeConfig(port),
        testDeps({ registry, reclaimIntervalMs: 20 }),
      );
      server = control;
      control.start();
      await vi.waitFor(() => expect(control.status().listening).toBe(false));
      // real socket: the assertion is that nothing published after several
      // retry ticks, and an absence has no event to await — this window is it.
      await new Promise((r) => setTimeout(r, 150));
      expect(registry.publish).not.toHaveBeenCalled();
      expect(control.status().listening).toBe(false);
      expect(await acceptsConnection(port)).toBe(true);
    } finally {
      await blocker.release();
    }
  });

  it('a second window stays on its fallback port while the first owns the configured port', async () => {
    const blocker = await occupyPort();
    const port = blocker.port;
    try {
      const config = makeConfig(port);
      config.agent_bus = {
        enabled: true,
        claude_cli: '',
        codex_cli: '',
        copilot_cli: '',
        copilot_model: '',
        antigravity_cli: '',
        antigravity_ide_store: 'antigravity',
      };
      const onListening = vi.fn();
      const routes = {
        setEnabled: vi.fn(),
        onListening,
        dispose: vi.fn(),
      } as unknown as AgentRoutes;
      const control = new ControlServer(
        new FakePool(),
        config,
        testDeps({ agentRoutes: routes, reclaimIntervalMs: 20 }),
      );
      server = control;
      control.start();
      await vi.waitFor(() => expect(onListening).toHaveBeenCalledOnce());
      // real socket: the assertion is that the second window retried without
      // taking the port, and an absence has no event to await — this window is
      // the bound.
      await new Promise((r) => setTimeout(r, 150));
      expect(onListening).toHaveBeenCalledTimes(1);
      const url = onListening.mock.calls[0]?.[0] as string;
      expect(url).not.toBe(`http://127.0.0.1:${port}`);
      expect(await answersHealthz(url)).toBe(true);
    } finally {
      await blocker.release();
    }
  });

  it('dispose stops the retry', async () => {
    const blocker = await occupyPort();
    const port = blocker.port;
    try {
      const registry: IControlServerRegistry = { publish: vi.fn(), removeIfOwned: vi.fn() };
      const control = new ControlServer(
        new FakePool(),
        makeConfig(port),
        testDeps({ registry, reclaimIntervalMs: 20 }),
      );
      server = control;
      control.start();
      await vi.waitFor(() => expect(control.status().listening).toBe(false));

      control.dispose();
      await blocker.release();
      // real socket: dispose has to kill the reclaim loop, and the proof is that
      // nothing publishes after the port frees — this window is the bound.
      await new Promise((r) => setTimeout(r, 150));
      expect(registry.publish).not.toHaveBeenCalled();
      expect(await answersHealthz(`http://127.0.0.1:${port}`)).toBe(false);
    } finally {
      await blocker.release();
    }
  });

  it('a bind that lands after dispose is closed', async () => {
    const blocker = await occupyPort();
    const port = blocker.port;
    await blocker.release();
    const onBound = vi.fn();
    const stop = startPortReclaim({
      port,
      intervalMs: 5,
      // Stopping inside createServer leaves this tick's bind in flight, so the
      // listener only arrives after the caller has already stopped.
      createServer: () => {
        stop();
        return http.createServer();
      },
      onBound,
    });
    // real socket: a bind that lands after stop() has to be closed, and the
    // proof is that no late onBound arrives — this window is the bound.
    await new Promise((r) => setTimeout(r, 50));
    expect(onBound).not.toHaveBeenCalled();
    expect(await acceptsConnection(port)).toBe(false);
    stop();
  });

  it('ensures a model, ref-counts holders, and guards capacity against in-use eviction', async () => {
    const port = await findFreeLoopbackPort();
    let base = '';
    const pool = new FakePool();
    server = new ControlServer(pool, makeConfig(port), testDeps());
    server.start();
    base = await waitReady(server!);

    // /ensure A → loads it; baseUrl normalized to include /v1.
    const a = await (await post(base, 'A')).json();
    expect(a.baseUrl).toBe('http://127.0.0.1:8080/v1');
    expect(a.model).toBe('A');
    expect(pool.loadedModelNames()).toEqual(['A']);

    // capacity is 1 and A is held → /ensure B must 409 (never evict in-use A).
    const busy = await post(base, 'B');
    expect(busy.status).toBe(409);
    expect(pool.loadedModelNames()).toEqual(['A']);

    // release A (now idle) → /ensure B now fits and swaps in.
    expect((await (await post(base, 'A', 'release')).json()).released).toBe(true);
    const bOk = await post(base, 'B');
    expect(bOk.status).toBe(200);
    expect(pool.loadedModelNames()).toEqual(['B']);
  });

  it('never stops a model a sidebar turn is using to make room (U04-01)', async () => {
    const port = await findFreeLoopbackPort();
    let base = '';
    const pool = new FakePool();
    server = new ControlServer(pool, makeConfig(port), testDeps());
    server.start();
    base = await waitReady(server!);

    // A is resident with no control-server hold, but a sidebar turn pins it.
    await pool.acquire('A');
    pool.busy.add('A');
    const busy = await post(base, 'B');
    expect(busy.status).toBe(409);
    expect(pool.loadedModelNames()).toEqual(['A']);

    pool.busy.delete('A');
    expect((await post(base, 'B')).status).toBe(200);
    expect(pool.loadedModelNames()).toEqual(['B']);
  });

  it('strips @profile / expands aliases on /ensure and keys holds by base (F6)', async () => {
    const port = await findFreeLoopbackPort();
    let base = '';
    const pool = new FakePool();
    const cfg = makeConfig(port);
    cfg.profiles = { main: {}, worker: {} };
    cfg.aliases = { 'A-legacy': 'A@worker' };
    server = new ControlServer(pool, cfg, testDeps());
    server.start();
    base = await waitReady(server!);

    // @profile resolves to base A for loading.
    const r = await (await post(base, 'A@main')).json();
    expect(r.model).toBe('A');
    expect(pool.loadedModelNames()).toEqual(['A']);

    // Alias holds key by base too — two holders on A, none on "A@main"/"A-legacy".
    await post(base, 'A-legacy');
    // releasing the base once leaves one hold (409 on unload), proving base keying.
    const unload = await post(base, 'A@worker', 'unload');
    expect(unload.status).toBe(409);
  });

  it('/models lists profiles and derived capabilities per base (F6)', async () => {
    const port = await findFreeLoopbackPort();
    let base = '';
    const cfg = makeConfig(port);
    cfg.profiles = { main: {}, worker: {} };
    cfg.models[0].mmproj_path = '/a-mmproj.gguf'; // A → vision
    server = new ControlServer(new FakePool(), cfg, testDeps());
    server.start();
    base = await waitReady(server!);

    const { models } = await (await get(base, 'models')).json();
    const a = models.find((m: { name: string }) => m.name === 'A');
    expect(a.profiles.sort()).toEqual(['main', 'worker']);
    expect(a.capabilities).toContain('vision');
  });

  it('404s an unknown model and an unknown route', async () => {
    const port = await findFreeLoopbackPort();
    let base = '';
    server = new ControlServer(new FakePool(), makeConfig(port), testDeps());
    server.start();
    base = await waitReady(server!);

    expect((await post(base, 'Z')).status).toBe(404);
    expect((await fetch(`${base}/nope`)).status).toBe(404);
  });

  it('/ensure blocks until the readiness probe passes (cold load)', async () => {
    const port = await findFreeLoopbackPort();
    let base = '';
    let serving = false;
    server = new ControlServer(
      new FakePool(),
      makeConfig(port),
      testDeps({
        probe: async () => serving,
        readinessTimeoutMs: 2000,
      }),
    );
    server.start();
    base = await waitReady(server!);

    const inflight = post(base, 'A');
    // real socket: the request has to reach the listener and stay pending while
    // the backend is not serving; the window is the bound for "not settled".
    await new Promise((r) => setTimeout(r, 50));
    let settled = false;
    void inflight.then(() => {
      settled = true;
    });
    await new Promise((r) => setImmediate(r));
    expect(settled).toBe(false);

    serving = true;
    const res = await inflight;
    expect(res.status).toBe(200);
  });

  it('/ensure returns 502 when the backend never becomes ready', async () => {
    const port = await findFreeLoopbackPort();
    let base = '';
    server = new ControlServer(
      new FakePool(),
      makeConfig(port),
      testDeps({
        probe: async () => false,
        readinessTimeoutMs: 60,
      }),
    );
    server.start();
    base = await waitReady(server!);

    const res = await post(base, 'A');
    expect(res.status).toBe(502);
    expect((await res.json()).error).toMatch(/loaded but not ready/);
  });

  it('serializes concurrent /ensure + /release; holds never goes negative', async () => {
    const port = await findFreeLoopbackPort();
    let base = '';
    const pool = new FakePool();
    pool.acquireDelayMs = 10; // force the ensure calls to overlap
    server = new ControlServer(pool, makeConfig(port, 4), testDeps());
    server.start();
    base = await waitReady(server!);

    // 4 concurrent same-model ensures interleaved with releases.
    const ensures = Array.from({ length: 4 }, () => post(base, 'A'));
    const releases = Array.from({ length: 4 }, () => post(base, 'A', 'release'));
    const results = await Promise.all([...ensures, ...releases]);

    for (const r of results) expect([200, 409].includes(r.status)).toBe(true);
    // After the dust settles, drain remaining holds; release must never report
    // a hold that was never granted beyond the count of successful ensures.
    const holds = server.status().models.find((m) => m.name === 'A')!.holds;
    expect(holds).toBeGreaterThanOrEqual(0);
    expect(holds).toBeLessThanOrEqual(4);
  });

  it('does not evict a model acquired within the eviction grace window', async () => {
    const port = await findFreeLoopbackPort();
    let base = '';
    const pool = new FakePool();
    server = new ControlServer(pool, makeConfig(port, 1), testDeps({ evictionGraceMs: 10_000 }));
    server.start();
    base = await waitReady(server!);

    // Acquire A then immediately release it → holds 0 but lastAcquiredAt is fresh.
    expect((await post(base, 'A')).status).toBe(200);
    expect((await (await post(base, 'A', 'release')).json()).released).toBe(true);

    // /ensure B at capacity must NOT evict the just-acquired A (grace window).
    const busy = await post(base, 'B');
    expect(busy.status).toBe(409);
    expect((await busy.json()).error).toMatch(/recently active/);
    expect(pool.loadedModelNames()).toEqual(['A']);
  });

  it('422s a cloud-provider model with the reason, without evicting a loaded local model', async () => {
    const port = await findFreeLoopbackPort();
    let base = '';
    const pool = new FakePool();
    server = new ControlServer(pool, makeConfig(port, 1), testDeps());
    server.start();
    base = await waitReady(server!);

    // Load A, release the hold → A is idle and would be evictable.
    expect((await post(base, 'A')).status).toBe(200);
    expect((await (await post(base, 'A', 'release')).json()).released).toBe(true);

    // Dispatching the cloud model must fail with the reason — and must NOT have
    // evicted idle A as collateral.
    const res = await post(base, 'grok');
    expect(res.status).toBe(422);
    expect((await res.json()).error).toMatch(/cloud-provider model.*cannot serve/s);
    expect(pool.loadedModelNames()).toEqual(['A']);
  });

  it('422s a CLI agent on /ensure with the reason, loading nothing', async () => {
    const port = await findFreeLoopbackPort();
    let base = '';
    const pool = new FakePool();
    const cfg = makeConfig(port, 1);
    cfg.models.push({ name: 'claude-code', provider: 'cli', cli: 'claude' });
    server = new ControlServer(pool, cfg, testDeps());
    server.start();
    base = await waitReady(server!);

    // Before this, a `provider: cli` entry fell through to the llama.cpp loader
    // and answered 502 "llama_server.binary is not configured".
    const res = await post(base, 'claude-code');
    expect(res.status).toBe(422);
    expect((await res.json()).error).toBe(
      '"claude-code" is a CLI agent (provider: cli). It runs only inside a Forge chat, ' +
        'so the control server cannot load or serve it; GET /models marks it "servable": false.',
    );
    expect(pool.loadedModelNames()).toEqual([]);
  });

  it('GET /models golden shape: every pre-existing field survives, new fields are additive-only', async () => {
    const port = await findFreeLoopbackPort();
    let base = '';
    server = new ControlServer(new FakePool(), makeFuzzyConfig(port), testDeps());
    server.start();
    base = await waitReady(server!);

    const catalog = await (await get(base, 'models')).json();
    expect(catalog.contractVersion).toBe(1);
    expect(typeof catalog.catalogVersion).toBe('string');
    const { models } = catalog;
    const byName = Object.fromEntries(models.map((m: { name: string }) => [m.name, m]));

    // Every pre-existing field is still present (relay-consumed subset, per
    // CONFIG_OVERHAUL_PLAN §2.6/§4 step 8: name, backend, provider, loaded,
    // holds, servable, profiles, route, action, availability + id/baseModel/
    // capabilities/reason as applicable).
    const PRE_EXISTING_FIELDS = [
      'id',
      'baseModel',
      'name',
      'backend',
      'provider',
      'loaded',
      'holds',
      'servable',
      'profiles',
      'capabilities',
      'route',
      'action',
      'availability',
    ];
    for (const field of PRE_EXISTING_FIELDS) {
      expect(byName['gemma4-26b-a4b-it-iq3s']).toHaveProperty(field);
      expect(byName.B).toHaveProperty(field);
    }

    // New optional fields appear only where configured — never invented, never
    // renaming/removing an existing field.
    expect(byName['gemma4-26b-a4b-it-iq3s'].short_name).toBe('gemma4');
    expect(byName['gemma4-26b-a4b-it-iq3s'].category).toBe('coding');
    expect(byName.B.short_name).toBeUndefined();
    expect(byName.B.category).toBeUndefined();
    expect(byName.B.group).toBeUndefined();
    expect(byName.B.groups).toBeUndefined();
    expect('short_name' in byName.B).toBe(false);
    expect('category' in byName.B).toBe(false);

    // The managed/local/gpus/turn_held fields added for the bench skill are
    // additive: `gpus` appears only where configured, and `contractVersion`
    // stays 1 because nothing was renamed or removed.
    for (const field of ['managed', 'local', 'turn_held']) {
      expect(byName['gemma4-26b-a4b-it-iq3s']).toHaveProperty(field);
      expect(byName.B).toHaveProperty(field);
    }
    expect('gpus' in byName.B).toBe(false);
  });

  it('/ensure and /unload accept a fuzzy short_name and resolve to the base model', async () => {
    const port = await findFreeLoopbackPort();
    let base = '';
    const pool = new FakePool();
    server = new ControlServer(pool, makeFuzzyConfig(port), testDeps());
    server.start();
    base = await waitReady(server!);

    // "gemma4" is an exact short_name — resolves unambiguously even though
    // another configured model ("gemma4-12b") shares the prefix.
    const r = await (await post(base, 'gemma4')).json();
    expect(r.model).toBe('gemma4-26b-a4b-it-iq3s');
    expect(pool.loadedModelNames()).toEqual(['gemma4-26b-a4b-it-iq3s']);

    expect((await (await post(base, 'gemma4', 'release')).json()).released).toBe(true);
    const unload = await post(base, 'gemma4', 'unload');
    expect(unload.status).toBe(200);
    expect((await unload.json()).unloaded).toBe(true);
  });

  it('/ensure, /release, and /unload 400 with candidates on an ambiguous fuzzy name', async () => {
    const port = await findFreeLoopbackPort();
    let base = '';
    server = new ControlServer(new FakePool(), makeFuzzyConfig(port), testDeps());
    server.start();
    base = await waitReady(server!);

    for (const route of ['ensure', 'release', 'unload'] as const) {
      const res = await post(base, 'gemma4-', route);
      expect(res.status).toBe(400);
      const body = await res.json();
      expect(body.error).toMatch(/Ambiguous model/);
      expect(body.candidates).toEqual(['gemma4-12b', 'gemma4-26b-a4b-it-iq3s']);
    }
  });

  it('publishes a versioned execution and availability contract on GET /models', async () => {
    const port = await findFreeLoopbackPort();
    let base = '';
    server = new ControlServer(new FakePool(), makeConfig(port), testDeps());
    server.start();
    base = await waitReady(server!);

    const catalog = await (await get(base, 'models')).json();
    expect(catalog.contractVersion).toBe(1);
    expect(catalog.catalogVersion).toMatch(/^[a-f0-9]{16}$/);
    const { models } = catalog;
    const byName = Object.fromEntries(models.map((m: { name: string }) => [m.name, m]));
    expect(byName.A).toMatchObject({
      id: 'A',
      baseModel: 'A',
      route: 'ensure',
      action: 'ensure',
      availability: 'loadable',
      servable: true,
    });
    expect(byName.grok).toMatchObject({
      id: 'grok',
      baseModel: 'grok',
      route: 'chat',
      action: 'configure',
      availability: 'unavailable',
      reason: 'chat_proxy_unavailable',
      servable: false,
    });
  });

  it('resolves group-inherited providers before publishing model routing metadata', async () => {
    const port = await findFreeLoopbackPort();
    let base = '';
    server = new ControlServer(new FakePool(), makeGroupedProviderConfig(port), testDeps());
    server.start();
    base = await waitReady(server!);

    const catalog = await (await get(base, 'models')).json();
    const byName = Object.fromEntries(catalog.models.map((m: { name: string }) => [m.name, m]));
    expect(byName['local-ollama']).toMatchObject({
      backend: 'ollama',
      provider: 'ollama',
      route: 'ensure',
      action: 'ensure',
      servable: true,
    });
    expect(byName['cloud-grok']).toMatchObject({
      backend: 'openrouter',
      provider: 'OpenRouter',
      route: 'chat',
      action: 'configure',
      servable: false,
    });

    // /ensure and /unload read the same merged provider (U04-02).
    expect((await post(base, 'cloud-grok')).status).toBe(422);
    expect((await post(base, 'cloud-grok', 'unload')).status).toBe(422);
  });

  it('marks CLI agents unservable — they are driven in-process, not over the control API', async () => {
    const port = await findFreeLoopbackPort();
    let base = '';
    const config = {
      models: [
        { name: 'A', provider: 'llama.cpp', gguf_path: '/a.gguf' },
        { name: 'codex', provider: 'cli', cli: 'codex' },
      ],
      active_model: 'A',
      llama_server: {},
      max_simultaneous_models: 1,
      control_server: { enabled: true, port },
    } as ForgeConfig;
    server = new ControlServer(new FakePool(), config, testDeps());
    server.start();
    base = await waitReady(server!);

    const catalog = await (await get(base, 'models')).json();
    const byName = Object.fromEntries(catalog.models.map((m: { name: string }) => [m.name, m]));
    expect(byName.codex).toMatchObject({
      backend: 'cli',
      servable: false,
      action: 'none',
      availability: 'unavailable',
      reason: 'cli_agent_in_process_only',
    });
  });

  it('changes catalog revision and reports capacity-busy models', async () => {
    const port = await findFreeLoopbackPort();
    let base = '';
    server = new ControlServer(new FakePool(), makeConfig(port), testDeps());
    server.start();
    base = await waitReady(server!);

    const initial = await (await get(base, 'models')).json();
    expect((await post(base, 'A')).status).toBe(200);
    const held = await (await get(base, 'models')).json();
    expect(held.catalogVersion).not.toBe(initial.catalogVersion);
    expect(held.models.find((m: { name: string }) => m.name === 'A')).toMatchObject({
      availability: 'ready',
      action: 'ensure',
      holds: 1,
    });
    expect(held.models.find((m: { name: string }) => m.name === 'B')).toMatchObject({
      availability: 'busy',
      action: 'wait',
      reason: 'capacity_full',
    });

    expect((await (await post(base, 'A', 'release')).json()).released).toBe(true);
    const released = await (await get(base, 'models')).json();
    expect(released.catalogVersion).not.toBe(held.catalogVersion);
    expect(released.models.find((m: { name: string }) => m.name === 'B')).toMatchObject({
      availability: 'loadable',
      action: 'ensure',
    });
  });

  it('reports loading while a backend acquisition is in flight', async () => {
    const port = await findFreeLoopbackPort();
    let base = '';
    const pool = new FakePool();
    pool.acquireDelayMs = 100;
    server = new ControlServer(pool, makeConfig(port), testDeps());
    server.start();
    base = await waitReady(server!);

    const pending = post(base, 'A');
    // real socket: the POST has to reach the listener before the catalog read
    // can see the load in flight, and there is no event for "received".
    await new Promise((resolve) => setTimeout(resolve, 20));
    const catalog = await (await get(base, 'models')).json();
    expect(catalog.models.find((m: { name: string }) => m.name === 'A')).toMatchObject({
      availability: 'loading',
      action: 'wait',
      reason: 'backend_loading',
    });
    expect((await pending).status).toBe(200);
  });

  it('reports cloud chat as ready when the in-host proxy is available', async () => {
    const port = await findFreeLoopbackPort();
    let base = '';
    const chatProxy = async () => ({ content: '', reasoning: '', finishReason: 'stop' });
    server = new ControlServer(new FakePool(), makeConfig(port), testDeps({ chatProxy }));
    server.start();
    base = await waitReady(server!);

    const catalog = await (await get(base, 'models')).json();
    expect(catalog.models.find((m: { name: string }) => m.name === 'grok')).toMatchObject({
      route: 'chat',
      availability: 'ready',
      action: 'dispatch',
    });
  });

  it('evicts ALL idle local models before loading a different one, even under capacity', async () => {
    const port = await findFreeLoopbackPort();
    let base = '';
    const pool = new FakePool();
    // capacity 4: slots are NOT the constraint — VRAM-policy eviction must
    // still unload idle A before spawning B (RELAY_SMOKE_FINDINGS.md F4; untracked
    // history, git show 9e66c367:docs/archive/validation/RELAY_SMOKE_FINDINGS.md).
    server = new ControlServer(pool, makeConfig(port, 4), testDeps());
    server.start();
    base = await waitReady(server!);

    expect((await post(base, 'A')).status).toBe(200);
    expect((await (await post(base, 'A', 'release')).json()).released).toBe(true);

    expect((await post(base, 'B')).status).toBe(200);
    expect(pool.loadedModelNames()).toEqual(['B']);

    // Re-ensuring the already-loaded model must NOT evict it.
    expect((await post(base, 'B')).status).toBe(200);
    expect(pool.loadedModelNames()).toEqual(['B']);
  });

  it('POST /unload tears down an idle model, refuses a held one, 422s cloud', async () => {
    const port = await findFreeLoopbackPort();
    let base = '';
    const pool = new FakePool();
    server = new ControlServer(pool, makeConfig(port, 4), testDeps());
    server.start();
    base = await waitReady(server!);

    // Held → 409, still loaded.
    expect((await post(base, 'A')).status).toBe(200);
    const held = await post(base, 'A', 'unload');
    expect(held.status).toBe(409);
    expect((await held.json()).error).toMatch(/active holds/);
    expect(pool.loadedModelNames()).toEqual(['A']);

    // Released → unload actually frees it (unlike /release, which is bookkeeping).
    expect((await (await post(base, 'A', 'release')).json()).released).toBe(true);
    expect(pool.loadedModelNames()).toEqual(['A']);
    const ok = await post(base, 'A', 'unload');
    expect(ok.status).toBe(200);
    expect((await ok.json()).unloaded).toBe(true);
    expect(pool.loadedModelNames()).toEqual([]);

    // Not loaded → 200 unloaded:false; cloud → 422; unknown → 404.
    expect((await (await post(base, 'A', 'unload')).json()).unloaded).toBe(false);
    expect((await post(base, 'grok', 'unload')).status).toBe(422);
    expect((await post(base, 'Z', 'unload')).status).toBe(404);
  });

  // ── managed engines (Strata): /ensure starts them, /unload can stop them ────
  // Yesterday a bench could not put the chat model back: /ensure answered 422 for
  // EVERY openai-compatible model, and /unload only POSTed the unload path, so
  // the launcher stayed up and reloaded the model it had just freed.

  /** A pool whose `release(model, stopExternal)` takes the fake endpoint down, the
   *  way `unloadAndStop` does for a real engine, with a `probeReachable` that
   *  answers what the endpoint is doing at the time of the call. */
  function stopHarness(upInitially = true) {
    const pool = new FakePool();
    let up = upInitially;
    const probeReachable = vi.fn<(url: string) => Promise<boolean>>(
      async (): Promise<boolean> => up,
    );
    pool.release = async (name: string, stopExternal?: boolean): Promise<void> => {
      pool.releaseCalls.push({ name, stopExternal });
      pool.loaded.delete(name);
      pool.preparedExternal.delete(name);
      if (stopExternal) up = false;
    };
    return { pool, probeReachable };
  }

  /** Load a managed engine and clear the control hold, so /unload can run. */
  async function loadAndRelease(base: string, model: string): Promise<void> {
    expect((await post(base, model)).status).toBe(200);
    expect((await (await post(base, model, 'release')).json()).released).toBe(true);
  }

  it('POST /ensure starts a managed engine through prepareExternal', async () => {
    const port = await findFreeLoopbackPort();
    const pool = new FakePool();
    server = new ControlServer(pool, makeManagedConfig(port), testDeps());
    server.start();
    const base = await waitReady(server!);

    const res = await post(base, 'strata');
    expect(res.status).toBe(200);
    expect(pool.prepareExternalCalls).toEqual(['strata']);
    expect(await res.json()).toEqual({
      baseUrl: 'http://127.0.0.1:8090/v1',
      model: 'strata',
      backend: 'managed-external',
    });
    // Resident, but no llama.cpp slot was claimed — and a hold WAS taken, so the
    // next /unload refuses until /release runs, like any other model.
    expect(pool.loadedModelNames()).toEqual([]);
    const held = await post(base, 'strata', 'unload');
    expect(held.status).toBe(409);
    expect((await held.json()).error).toMatch(/active holds/);
  });

  it('POST /ensure says the pool cannot start external engines, when it cannot', async () => {
    const port = await findFreeLoopbackPort();
    const pool = new FakePool();
    pool.prepareExternal = undefined;
    server = new ControlServer(pool, makeManagedConfig(port), testDeps());
    server.start();
    const base = await waitReady(server!);

    const res = await post(base, 'strata');
    expect(res.status).toBe(422);
    expect((await res.json()).error).toBe(
      '"strata" is a managed engine, but this pool cannot start external engines',
    );
  });

  it('POST /ensure still 422s a true openai-compatible entry, with the same text', async () => {
    const port = await findFreeLoopbackPort();
    const pool = new FakePool();
    server = new ControlServer(pool, makeManagedConfig(port), testDeps());
    server.start();
    const base = await waitReady(server!);

    // No `unload_path` means nothing Forge starts — this must keep byte-for-byte
    // the answer it gave before managed engines were recognised.
    const res = await post(base, 'cerebras');
    expect(res.status).toBe(422);
    expect((await res.json()).error).toBe(
      `"cerebras" is a OpenAI-compatible cloud-provider model — ` +
        `the control server cannot serve it. Its API key lives in VS Code SecretStorage, so it is ` +
        `only callable from inside the Forge extension (sidebar). External callers must use the ` +
        `provider's API directly. GET /models marks such entries "servable": false.`,
    );
    expect(pool.prepareExternalCalls).toEqual([]);
  });

  it('POST /ensure answers 409 when a managed engine is in use, 502 for anything else', async () => {
    const port = await findFreeLoopbackPort();
    const pool = new FakePool();
    server = new ControlServer(pool, makeManagedConfig(port), testDeps());
    server.start();
    const base = await waitReady(server!);

    for (const error of [
      new ExternalServerBusyError(
        'Could not unload "strata": HTTP 409 — a request is still running on it',
      ),
      new ExternalBusyError('Cannot load "strata" beside A: a turn is running on it.', ['A']),
    ]) {
      pool.prepareExternalError = error;
      const res = await post(base, 'strata');
      expect(res.status).toBe(409);
      expect((await res.json()).error).toBe(error.message);
    }

    pool.prepareExternalError = new Error('start command failed');
    const failed = await post(base, 'strata');
    expect(failed.status).toBe(502);
    expect((await failed.json()).error).toBe('failed to start "strata": start command failed');
  });

  it('POST /unload {stop:true} stops a managed engine and says the port closed', async () => {
    const port = await findFreeLoopbackPort();
    const { pool, probeReachable } = stopHarness();
    server = new ControlServer(pool, makeManagedConfig(port), testDeps({ probeReachable }));
    server.start();
    const base = await waitReady(server!);
    await loadAndRelease(base, 'strata');

    const res = await postJson(base, 'unload', { model: 'strata', stop: true });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ unloaded: true, stopped: true });
    expect(pool.releaseCalls).toEqual([{ name: 'strata', stopExternal: true }]);
    // Once before the release (was it up at all?), once after to read the verdict.
    expect(probeReachable.mock.calls.map((c) => c[0])).toEqual([
      'http://127.0.0.1:8090',
      'http://127.0.0.1:8090',
    ]);
  });

  it('POST /unload {stop:true} reports no stop_command, and probes nothing', async () => {
    const port = await findFreeLoopbackPort();
    const { pool, probeReachable } = stopHarness();
    server = new ControlServer(pool, makeManagedConfig(port), testDeps({ probeReachable }));
    server.start();
    const base = await waitReady(server!);
    await loadAndRelease(base, 'strata-nostop');

    const res = await postJson(base, 'unload', { model: 'strata-nostop', stop: true });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      unloaded: true,
      stopped: false,
      reason: 'no stop_command',
    });
    // The launcher has no way to be stopped, so the port is never asked about.
    expect(probeReachable).not.toHaveBeenCalled();
  });

  it('POST /unload {stop:true} reports already down when nothing held the port', async () => {
    const port = await findFreeLoopbackPort();
    const { pool, probeReachable } = stopHarness(false);
    server = new ControlServer(pool, makeManagedConfig(port), testDeps({ probeReachable }));
    server.start();
    const base = await waitReady(server!);
    await loadAndRelease(base, 'strata');

    const res = await postJson(base, 'unload', { model: 'strata', stop: true });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ unloaded: true, stopped: false, reason: 'already down' });
  });

  it('POST /unload {stop:true} reports still answering when the port stayed open', async () => {
    const port = await findFreeLoopbackPort();
    const pool = new FakePool();
    const probeReachable = vi.fn(async () => true);
    server = new ControlServer(pool, makeManagedConfig(port), testDeps({ probeReachable }));
    server.start();
    const base = await waitReady(server!);
    await loadAndRelease(base, 'strata');

    const res = await postJson(base, 'unload', { model: 'strata', stop: true });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      unloaded: true,
      stopped: false,
      reason: 'still answering after stop_command',
    });
  });

  it('POST /unload without stop is unchanged: { unloaded } only, no probing', async () => {
    const port = await findFreeLoopbackPort();
    const { pool, probeReachable } = stopHarness();
    server = new ControlServer(pool, makeManagedConfig(port), testDeps({ probeReachable }));
    server.start();
    const base = await waitReady(server!);
    await loadAndRelease(base, 'strata');

    const res = await post(base, 'strata', 'unload');
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ unloaded: true });
    expect(pool.releaseCalls[pool.releaseCalls.length - 1]?.stopExternal).toBeFalsy();
    expect(probeReachable).not.toHaveBeenCalled();
  });

  it('POST /unload {stop:true} refuses a model that is not a managed engine', async () => {
    const port = await findFreeLoopbackPort();
    server = new ControlServer(new FakePool(), makeManagedConfig(port), testDeps());
    server.start();
    const base = await waitReady(server!);

    for (const model of ['A', 'cerebras', 'claude-code']) {
      const res = await postJson(base, 'unload', { model, stop: true });
      expect(res.status).toBe(400);
      expect((await res.json()).error).toBe(
        `"${model}" is not a managed engine; stop applies only to engines Forge starts`,
      );
    }
  });

  it('POST /unload 400s a stop that is not a boolean', async () => {
    const port = await findFreeLoopbackPort();
    server = new ControlServer(new FakePool(), makeManagedConfig(port), testDeps());
    server.start();
    const base = await waitReady(server!);

    for (const stop of ['yes', 1, { on: true }, null]) {
      const res = await postJson(base, 'unload', { model: 'strata', stop });
      expect(res.status).toBe(400);
      expect((await res.json()).error).toBe('stop must be a boolean');
    }
  });

  it('POST /unload refuses a model a chat turn is using, before releasing anything', async () => {
    const port = await findFreeLoopbackPort();
    const pool = new FakePool();
    pool.busy.add('A');
    server = new ControlServer(pool, makeManagedConfig(port), testDeps());
    server.start();
    const base = await waitReady(server!);

    const res = await post(base, 'A', 'unload');
    expect(res.status).toBe(409);
    expect((await res.json()).error).toBe('"A" is in use by a chat turn — wait for it to end');
    expect(pool.releaseCalls).toEqual([]);
  });

  it('POST /unload turns a failed release into 409 when something holds it, else 500', async () => {
    const port = await findFreeLoopbackPort();
    const pool = new FakePool();
    let releaseError: Error | undefined;
    let holdTakenDuringRelease = false;
    pool.release = async (name: string): Promise<void> => {
      if (holdTakenDuringRelease) pool.busy.add(name);
      if (releaseError) throw releaseError;
    };
    server = new ControlServer(pool, makeManagedConfig(port), testDeps());
    server.start();
    const base = await waitReady(server!);
    await loadAndRelease(base, 'strata');

    // The server itself answered 409 to the unload POST: a refusal to explain.
    releaseError = new ExternalServerBusyError(
      'Could not unload "strata": HTTP 409 — a request is still running on it',
    );
    const busy = await post(base, 'strata', 'unload');
    expect(busy.status).toBe(409);
    expect((await busy.json()).error).toBe(releaseError.message);

    // A turn took the model while the release was running: still a refusal.
    holdTakenDuringRelease = true;
    releaseError = new Error('an active delegation hold is using it');
    const raced = await post(base, 'strata', 'unload');
    expect(raced.status).toBe(409);
    expect((await raced.json()).error).toBe('an active delegation hold is using it');

    // Nothing holds it, so this is a real failure, not a busy answer.
    pool.busy.delete('strata');
    holdTakenDuringRelease = false;
    const broken = await post(base, 'strata', 'unload');
    expect(broken.status).toBe(500);
    expect((await broken.json()).error).toBe('an active delegation hold is using it');
  });

  it('GET /models reports managed, local, gpus and turn_held per entry', async () => {
    const port = await findFreeLoopbackPort();
    const pool = new FakePool();
    pool.busy.add('strata');
    server = new ControlServer(pool, makeManagedConfig(port), testDeps());
    server.start();
    const base = await waitReady(server!);

    const catalog = await (await get(base, 'models')).json();
    expect(catalog.contractVersion).toBe(1);
    const byName = Object.fromEntries(catalog.models.map((m: { name: string }) => [m.name, m]));
    // A managed engine is servable through /ensure now, so the catalog must stop
    // calling it a chat-only cloud model.
    expect(byName.strata).toMatchObject({
      managed: true,
      local: true,
      gpus: [0],
      turn_held: true,
      servable: true,
      route: 'ensure',
      action: 'ensure',
    });
    expect(byName['strata-nostop']).toMatchObject({ managed: true, local: true, turn_held: false });
    expect('gpus' in byName['strata-nostop']).toBe(false);
    expect(byName.A).toMatchObject({ managed: false, local: true, turn_held: false });
    expect(byName.cerebras).toMatchObject({
      managed: false,
      local: false,
      servable: false,
      route: 'chat',
    });
    expect(byName['ollama-cloud']).toMatchObject({ managed: false, local: false });
    expect(byName['claude-code']).toMatchObject({ managed: false, local: false });
    // Another desktop's server is not this machine's model.
    expect(byName['desktop-maya']).toMatchObject({ managed: false, local: false });
  });

  it('GET /models?fresh=1 probes every managed engine and adds reachable', async () => {
    const port = await findFreeLoopbackPort();
    const probeReachable = vi.fn(async (url: string) => url.endsWith('8091'));
    server = new ControlServer(
      new FakePool(),
      makeManagedConfig(port),
      testDeps({ probeReachable }),
    );
    server.start();
    const base = await waitReady(server!);

    const plain = await (await get(base, 'models')).json();
    expect(probeReachable).not.toHaveBeenCalled();
    const fresh = await (await get(base, 'models?fresh=1')).json();
    const byName = Object.fromEntries(fresh.models.map((m: { name: string }) => [m.name, m]));
    expect(byName.strata.reachable).toBe(false);
    expect(byName['strata-nostop'].reachable).toBe(true);
    expect('reachable' in byName.A).toBe(false);
    expect('reachable' in byName.cerebras).toBe(false);
    // Only the two managed endpoints, exactly as configured.
    expect(probeReachable.mock.calls.map((c) => c[0]).sort()).toEqual([
      'http://127.0.0.1:8090',
      'http://127.0.0.1:8091',
    ]);
    // `reachable` is part of what a caller acts on, so the revision moved.
    expect(fresh.catalogVersion).not.toBe(plain.catalogVersion);
  });

  it('exposes per-model holds on GET /models', async () => {
    const port = await findFreeLoopbackPort();
    let base = '';
    server = new ControlServer(new FakePool(), makeConfig(port), testDeps());
    server.start();
    base = await waitReady(server!);

    await post(base, 'A');
    const { models } = await (await get(base, 'models')).json();
    const a = models.find((m: { name: string }) => m.name === 'A');
    expect(a.holds).toBe(1);
    expect(a.loaded).toBe(true);
  });

  const chat = (base: string, body: unknown): Promise<Response> =>
    fetch(`${base}/chat`, {
      method: 'POST',
      headers: { authorization: `Bearer ${currentToken}`, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });

  it('POST /chat 501s when no chatProxy is wired', async () => {
    const port = await findFreeLoopbackPort();
    let base = '';
    server = new ControlServer(new FakePool(), makeConfig(port), testDeps());
    server.start();
    base = await waitReady(server!);

    const res = await chat(base, { model: 'grok', messages: [{ role: 'user', content: 'hi' }] });
    expect(res.status).toBe(501);
  });

  it('POST /chat validates model and messages, then delegates to the proxy', async () => {
    const port = await findFreeLoopbackPort();
    let base = '';
    const chatProxy = async (req: { model: string; messages: unknown[] }) => ({
      content: `echo:${req.model}:${req.messages.length}`,
      reasoning: '',
      finishReason: 'stop',
    });
    server = new ControlServer(new FakePool(), makeConfig(port), testDeps({ chatProxy }));
    server.start();
    base = await waitReady(server!);

    expect((await chat(base, { messages: [{ role: 'user', content: 'x' }] })).status).toBe(400);
    expect((await chat(base, { model: 'grok' })).status).toBe(400);
    expect((await chat(base, { model: 'grok', messages: [] })).status).toBe(400);

    const ok = await chat(base, { model: 'grok', messages: [{ role: 'user', content: 'x' }] });
    expect(ok.status).toBe(200);
    const body = await ok.json();
    expect(body).toMatchObject({
      model: 'grok',
      choices: [
        { index: 0, message: { role: 'assistant', content: 'echo:grok:1' }, finish_reason: 'stop' },
      ],
    });
  });

  it('POST /chat forwards tools and returns buffered tool_calls in OpenAI shape', async () => {
    const port = await findFreeLoopbackPort();
    let base = '';
    const toolCalls = [
      { id: 'c1', type: 'function' as const, function: { name: 'read_file', arguments: '{}' } },
    ];
    const chatProxy = async (req: { tools?: unknown }) => ({
      content: '',
      reasoning: '',
      finishReason: 'tool_calls',
      // echo back whether tools were forwarded by populating tool_calls only then.
      ...(req.tools ? { toolCalls } : {}),
    });
    server = new ControlServer(new FakePool(), makeConfig(port), testDeps({ chatProxy }));
    server.start();
    base = await waitReady(server!);

    const tools = [
      { type: 'function', function: { name: 'read_file', description: 'd', parameters: {} } },
    ];
    const res = await chat(base, {
      model: 'grok',
      messages: [{ role: 'user', content: 'x' }],
      tools,
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.choices[0].message.tool_calls).toEqual(toolCalls);
    expect(body.choices[0].finish_reason).toBe('tool_calls');

    // a malformed tools array is rejected, never blobbed.
    const bad = await chat(base, {
      model: 'grok',
      messages: [{ role: 'user', content: 'x' }],
      tools: ['not-a-tool'],
    });
    expect(bad.status).toBe(400);
  });

  it('POST /chat maps a ProxyError status faithfully', async () => {
    const port = await findFreeLoopbackPort();
    let base = '';
    const chatProxy = async () => {
      throw new ProxyError(422, 'use /ensure for local models');
    };
    server = new ControlServer(new FakePool(), makeConfig(port), testDeps({ chatProxy }));
    server.start();
    base = await waitReady(server!);

    const res = await chat(base, { model: 'A', messages: [{ role: 'user', content: 'x' }] });
    expect(res.status).toBe(422);
    expect((await res.json()).error).toContain('/ensure');
  });

  it('POST /chat 422s a CLI agent with the reason, through the real proxy', async () => {
    const port = await findFreeLoopbackPort();
    let base = '';
    const cfg = makeConfig(port, 1);
    cfg.models.push({ name: 'claude-code', provider: 'cli', cli: 'claude' });
    server = new ControlServer(
      new FakePool(),
      cfg,
      testDeps({ chatProxy: buildControlChatProxy(() => cfg, undefined) }),
    );
    server.start();
    base = await waitReady(server!);

    const res = await chat(base, {
      model: 'claude-code',
      messages: [{ role: 'user', content: 'hi' }],
    });
    expect(res.status).toBe(422);
    expect((await res.json()).error).toBe(
      '"claude-code" is a CLI agent (provider: cli). It runs only inside a Forge chat, ' +
        'so /chat cannot serve it.',
    );
  });
});
