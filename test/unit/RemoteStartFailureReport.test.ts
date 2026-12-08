import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { progressNotices } from '../support/vscode';
import { FileLeaseHeldError } from '../../src/util/FileLease';
import { getLogger } from '../../src/util/logger';
import { reportRemoteStartFailure } from '../../src/vscode/remoteRuntimeSetup';

const root = path.resolve(__dirname, '..', '..');

afterEach(() => vi.restoreAllMocks());

/** How many times `needle` appears in `text`; the trailing `(` of a call keeps
 *  an import line out of the count. */
function count(text: string, needle: string): number {
  return text.split(needle).length - 1;
}

describe('reportRemoteStartFailure', () => {
  it('a refused lease is a notice that closes itself, never a red error', async () => {
    vi.useFakeTimers();
    try {
      const errors = vi.spyOn(vscode.window, 'showErrorMessage').mockResolvedValue(undefined);
      const info = vi.spyOn(getLogger(), 'info').mockImplementation(() => undefined);
      const mark = progressNotices.length;
      reportRemoteStartFailure(
        new FileLeaseHeldError('Forge lease "telegram" is already owned by another window.'),
        'start',
      );
      expect(errors).not.toHaveBeenCalled();
      expect(info.mock.calls[0]?.[0]).toBe(
        '[remote] Telegram is connected in another Forge window',
      );
      const opened = progressNotices.slice(mark);
      expect(opened).toHaveLength(1);
      expect(opened[0]?.options.title).toBe('Telegram stays connected in the other Forge window.');
      // It closes itself: nothing here holds the notice, so a second start or
      // reload cannot pile a second one on top of the first.
      await vi.advanceTimersByTimeAsync(10_000);
      expect(opened[0]?.pending).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it("anything else is still the red error it has always been, with today's text", () => {
    const errors = vi.spyOn(vscode.window, 'showErrorMessage').mockResolvedValue(undefined);
    const mark = progressNotices.length;
    reportRemoteStartFailure(new Error('no token'), 'reload');
    expect(errors).toHaveBeenCalledWith('Forge remote failed to reload: no token');
    expect(progressNotices.slice(mark)).toHaveLength(0);
  });

  it('the start verb reaches the same text', () => {
    const errors = vi.spyOn(vscode.window, 'showErrorMessage').mockResolvedValue(undefined);
    reportRemoteStartFailure(new Error('network down'), 'start');
    expect(errors).toHaveBeenCalledWith('Forge remote failed to start: network down');
  });
});

/**
 * Both report sites have to go through the one function, or a site left on the
 * old popup keeps raising the red error for a second window and no test says
 * so. The placement is pinned on purpose: the reload call stays in
 * `extensionActivation.ts`.
 */
describe('the remote start report sites', () => {
  const setupSource = fs.readFileSync(
    path.join(root, 'src', 'vscode', 'remoteRuntimeSetup.ts'),
    'utf8',
  );
  const activationSource = fs.readFileSync(
    path.join(root, 'src', 'vscode', 'extensionActivation.ts'),
    'utf8',
  );

  it('extensionActivation.ts holds no popup of its own and exactly one call', () => {
    expect(count(activationSource, 'Forge remote failed to')).toBe(0);
    expect(count(activationSource, 'reportRemoteStartFailure(')).toBe(1);
  });

  it('remoteRuntimeSetup.ts holds the popup text once, and its definition plus the start call', () => {
    expect(count(setupSource, 'Forge remote failed to')).toBe(1);
    expect(count(setupSource, 'reportRemoteStartFailure(')).toBe(2);
  });
});
