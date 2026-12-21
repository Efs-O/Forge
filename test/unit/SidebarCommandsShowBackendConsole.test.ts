/**
 * `forge.showBackendConsole` is not only the palette entry: the status bar's
 * `starting` and `error` states set it as their click command
 * (`src/vscode/BackendStatusBar.ts`), and the server they are complaining about
 * is not the asking chat's model. So the command resolves the chat's own model
 * through `showModelLog`, and when that model has no log it still falls back to
 * the console of whichever server the pool last touched — otherwise a chat on a
 * cloud model loses the only way to read the errored server. Driven through the
 * real command registration, so the wiring is covered and not just the resolver.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const registered = vi.hoisted(() => new Map<string, (...args: unknown[]) => unknown>());
const shownMessages = vi.hoisted(() => vi.fn());
const createOrShow = vi.hoisted(() => vi.fn());

vi.mock('../../src/monitor/MonitorPanel', () => ({ MonitorPanel: { createOrShow } }));
vi.mock('../../src/sidebar/modelManager/ModelManagerPanel', () => ({
  ModelManagerPanel: { createOrShow: vi.fn() },
}));
// The shared stub registers commands into its own map with no way to read a
// handler back out, and these tests are about running that handler.
vi.mock('vscode', async (importOriginal) => {
  const actual = await importOriginal<typeof import('vscode')>();
  return {
    ...actual,
    window: { ...actual.window, showInformationMessage: shownMessages },
    commands: {
      ...actual.commands,
      registerCommand: (name: string, handler: (...args: unknown[]) => unknown) => {
        registered.set(name, handler);
        return { dispose: () => undefined };
      },
    },
  };
});

import { registerSidebarCommands } from '../../src/vscode/sidebarCommands';
import { testConfig } from '../support/configFixture';

const STRATA_LOG = '/logs/strata-server.log';

const context = {
  extensionUri: { fsPath: 'extension' },
  subscriptions: [] as Array<{ dispose(): void }>,
} as never;

const config = testConfig({
  active_model: 'cloud',
  models: [
    {
      name: 'strata',
      display_name: 'Strata Coder',
      provider: 'openai-compatible',
      endpoint: 'http://127.0.0.1:8092/v1',
      server_log: STRATA_LOG,
    },
    {
      name: 'cloud',
      display_name: 'Cloud Big',
      provider: 'openai',
      endpoint: 'https://api.cloud.example/v1',
    },
    { name: 'direct', provider: 'llama.cpp', gguf_path: '/models/direct.gguf' },
  ],
});

/** Wire the command for a chat on `activeModel`. `consoleFor` decides which
 *  name (including the argument-less last resort) has a console, so a test can
 *  tell the named lookup from the fallback. `followed` is what the follower
 *  registry holds. */
function wire(options: {
  activeModel: string;
  consoleFor: (name: string | undefined) => boolean;
  followed?: string[];
}): { run: () => void; asked: Array<string | undefined> } {
  const asked: Array<string | undefined> = [];
  registerSidebarCommands(context, {
    pool: {
      showConsole: (name?: string) => {
        asked.push(name);
        return options.consoleFor(name);
      },
    } as never,
    sidebar: {
      activeConversation: () => ({ id: 'chat-1', active_model: options.activeModel }),
      modelLogFollowers: { show: (path: string) => (options.followed ?? []).includes(path) },
    } as never,
    getConfig: () => config,
    getConfigPath: () => 'config.yaml',
    getStats: () => ({}) as never,
    getFreshStats: () => ({}) as never,
    getSecret: async () => undefined,
  });
  return {
    run: () => {
      registered.get('forge.showBackendConsole')?.();
    },
    asked,
  };
}

beforeEach(() => {
  registered.clear();
  shownMessages.mockClear();
});

describe('forge.showBackendConsole', () => {
  it("reveals the asking chat's model's followed server log, and asks the pool for nothing", () => {
    const { run, asked } = wire({
      activeModel: 'strata',
      consoleFor: () => true,
      followed: [STRATA_LOG],
    });

    run();

    expect(asked).toEqual([]);
    expect(shownMessages).not.toHaveBeenCalled();
  });

  it("asks the pool for the chat's own model, not whichever slot it last touched", () => {
    const { run, asked } = wire({ activeModel: 'direct', consoleFor: (name) => name === 'direct' });

    run();

    expect(asked).toEqual(['direct']);
    expect(shownMessages).not.toHaveBeenCalled();
  });

  it('a chat on a cloud model still reaches the console of the server that failed', () => {
    // The status bar case: the chat is on a hosted model, so the named lookup
    // finds nothing, and the errored llama-server is only reachable through the
    // argument-less fallback.
    const { run, asked } = wire({
      activeModel: 'cloud',
      consoleFor: (name) => name === undefined,
    });

    run();

    expect(asked).toEqual(['cloud', undefined]);
    expect(shownMessages).not.toHaveBeenCalled();
  });

  it('with no console anywhere in the window, the reason naming the model is shown', () => {
    const { run, asked } = wire({ activeModel: 'cloud', consoleFor: () => false });

    run();

    expect(asked).toEqual(['cloud', undefined]);
    expect(shownMessages).toHaveBeenCalledTimes(1);
    expect(String(shownMessages.mock.calls[0][0])).toContain('Cloud Big');
  });
});
