import { afterEach, describe, expect, it, vi } from 'vitest';
vi.mock('vscode', async (importOriginal) => {
  const actual = await importOriginal<typeof import('vscode')>();
  return { ...actual, CodeActionKind: { QuickFix: 'quickfix' } };
});
import { backgroundExecutionManager } from '../../src/tools/BackgroundExecutionManager';
import { deactivate } from '../../src/extension';

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve: (value: T) => void = () => undefined;
  const promise = new Promise<T>((settle) => {
    resolve = settle;
  });
  return { promise, resolve };
}

describe('extension deactivation', () => {
  afterEach(() => vi.restoreAllMocks());

  it('awaits termination of background executions before returning', async () => {
    const pending = deferred<void>();
    const dispose = vi
      .spyOn(backgroundExecutionManager, 'dispose')
      .mockReturnValue(pending.promise);
    let finished = false;
    const shutdown = deactivate().then(() => {
      finished = true;
    });
    await Promise.resolve();
    expect(dispose).toHaveBeenCalledOnce();
    expect(finished).toBe(false);
    pending.resolve(undefined);
    await shutdown;
    expect(finished).toBe(true);
  });
});
