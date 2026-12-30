/**
 * An Ollama daemon that will not come up is a model start failure: every retry
 * loop (retitle, summary delivery) would relaunch it per candidate. The class
 * is pinned here; a cancelled start stays a plain error, because a Stop is not
 * a broken daemon and the loops must not hold the queue for it.
 */
import { describe, it, expect, vi, afterEach } from 'vitest';

vi.mock('vscode', () => ({
  window: {
    createOutputChannel: () => ({
      appendLine: () => {},
      append: () => {},
      clear: () => {},
      show: () => {},
      dispose: () => {},
    }),
  },
  workspace: { getConfiguration: () => ({ get: () => undefined }) },
}));

vi.mock('../../src/backend/HealthCheck', () => ({
  probeHealthy: vi.fn(async () => false),
  waitForHealthy: vi.fn(async () => ({
    ok: false,
    reason: 'timeout',
    message: 'no answer from 127.0.0.1:11434 after 10s',
  })),
}));

import { ensureOllamaReady } from '../../src/backend/OllamaAdapter';
import { ModelServerStartError } from '../../src/backend/ModelServerStartError';

const ENDPOINT = 'http://127.0.0.1:11434';

afterEach(() => {
  vi.clearAllMocks();
});

describe('ensureOllamaReady start failures', () => {
  it('a daemon that never becomes reachable is a ModelServerStartError', async () => {
    // auto_start off: no candidate is spawned, so the final health wait decides.
    const failure = ensureOllamaReady(ENDPOINT, undefined, { auto_start: false });
    await expect(failure).rejects.toThrow(
      /Ollama daemon not reachable at http:\/\/127\.0\.0\.1:11434/,
    );
    await expect(failure).rejects.toBeInstanceOf(ModelServerStartError);
  });

  it('a cancelled start stays a plain error, not a start failure', async () => {
    const ctrl = new AbortController();
    ctrl.abort();
    const cancelled = ensureOllamaReady(ENDPOINT, ctrl.signal, { auto_start: false });
    await expect(cancelled).rejects.toThrow('Ollama start cancelled.');
    await expect(cancelled).rejects.not.toBeInstanceOf(ModelServerStartError);
  });
});
