import { beforeEach, describe, expect, it, vi } from 'vitest';
import { queueToCodex } from '../../src/agentMesh/bus/codexDelivery';
import { terminateProcessTree } from '../../src/cliAgents/cliProcess';

/**
 * `codex queue` hands its message to the open Codex session and normally
 * returns fast, but it does that by talking to the same app-server daemon that
 * owns the threads, so a busy or wedged daemon can leave the call sitting there
 * for its whole 30-second bound. That is what the 2026-10-26 audit measured
 * (F5): a Stop whose abort arrived before the call started was never seen by
 * the abort listener (registered only after the executable lookup), the message
 * was delivered anyway, and `/agent/stop` stayed open past the caller's bound
 * while the turn waited for it.
 */
const spawned = vi.hoisted(() => vi.fn());
// Test hooks: `onRefresh` runs inside the PATH refresh, `onSpawn` runs inside
// the spawn call before its child is handed back, `exitNow` ends the child.
const hooks = vi.hoisted(() => ({
  onRefresh: undefined as (() => void) | undefined,
  onSpawn: undefined as (() => void) | undefined,
  exitNow: undefined as (() => void) | undefined,
}));

vi.mock('../../src/cliAgents/resolveCliExecutable', () => ({
  resolveCliExecutable: async () => 'codex',
}));

vi.mock('../../src/cliAgents/cliInvocation', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../src/cliAgents/cliInvocation')>();
  return {
    ...real,
    buildCliProcessInvocation: async () => {
      hooks.onRefresh?.();
      // A stub invocation: the spawn mock below never reads it.
      return { file: 'codex', args: [], windowsCmdWrapped: false, pathSource: 'startup' } as never;
    },
  };
});

vi.mock('../../src/cliAgents/cliProcess', () => ({
  spawnCliProcess: (options: { args: readonly string[] }) => {
    spawned(options);
    hooks.onSpawn?.();
    // A `codex queue` that never returns on its own: the process is up, the
    // daemon has the message, and nothing answers until it is terminated.
    return {
      pid: 4242,
      stdout: { resume: () => undefined },
      stderr: { on: () => undefined },
    } as never;
  },
  terminateProcessTree: vi.fn(async () => {
    hooks.exitNow?.();
  }),
  waitForCliProcessExit: () =>
    new Promise<{ code: number | null }>((resolve) => {
      hooks.exitNow = () => resolve({ code: null });
    }),
}));

const thread = '12345678-1234-1234-1234-123456789abc';

/** Races a queue call against a 2 s arm, so a call that never settles fails the test. */
function settle(promise: Promise<void>): Promise<string> {
  return Promise.race([
    promise.then(
      () => 'resolved',
      (error: unknown) => `rejected: ${String(error)}`,
    ),
    // kept: a deadline guard, not a sleep — the race resolves with the call as
    // soon as it settles, and the 2 s arm only speaks when it does not.
    new Promise<string>((resolve) => setTimeout(() => resolve('STILL WAITING'), 2_000)),
  ]);
}

beforeEach(() => {
  spawned.mockClear();
  vi.mocked(terminateProcessTree).mockClear();
});

describe('withdrawing a Codex queue call', () => {
  it('does not deliver when the caller had already given up', async () => {
    const controller = new AbortController();
    controller.abort(); // the Stop arrived while the executable was still being found
    const outcome = await settle(queueToCodex('codex', thread, 'a question', controller.signal));
    expect(outcome).toContain('withdrawn');
    // Withdrawing is not delivering: the message must not reach the session.
    expect(spawned).not.toHaveBeenCalled();
  });

  it('does not deliver when the abort lands during the PATH refresh', async () => {
    const controller = new AbortController();
    hooks.onRefresh = () => controller.abort();
    try {
      const outcome = await settle(queueToCodex('codex', thread, 'a question', controller.signal));
      expect(outcome).toContain('withdrawn');
    } finally {
      hooks.onRefresh = undefined;
    }
    // The refresh finished after the Stop: the message must not reach the session.
    expect(spawned).not.toHaveBeenCalled();
  });

  it('kills the queue process when the abort lands between the spawn and the listener', async () => {
    const controller = new AbortController();
    hooks.onSpawn = () => controller.abort();
    try {
      const outcome = await settle(queueToCodex('codex', thread, 'a question', controller.signal));
      // The child is torn down, so the call ends with its exit, not on the 30 s bound.
      expect(outcome).not.toBe('STILL WAITING');
    } finally {
      hooks.onSpawn = undefined;
    }
    expect(terminateProcessTree).toHaveBeenCalledTimes(1);
  });
});
