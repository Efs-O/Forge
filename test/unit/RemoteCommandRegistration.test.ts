import * as vscode from 'vscode';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { registerRemoteCommands } from '../../src/vscode/remoteCommands';
import type { RemoteRuntime } from '../../src/remote/RemoteRuntime';

const state = vi.hoisted(() => ({
  handlers: new Map<string, (...args: unknown[]) => unknown>(),
  executeCommand: vi.fn(),
  showQuickPick: vi.fn(),
  showInformationMessage: vi.fn(),
}));

vi.mock('vscode', () => ({
  commands: {
    registerCommand: (id: string, handler: (...args: unknown[]) => unknown) => {
      state.handlers.set(id, handler);
      return { dispose: vi.fn() };
    },
    executeCommand: state.executeCommand,
  },
  window: {
    showQuickPick: state.showQuickPick,
    showInformationMessage: state.showInformationMessage,
    showErrorMessage: vi.fn(),
  },
}));

describe('lazy remote command registration', () => {
  beforeEach(() => {
    state.handlers.clear();
    state.executeCommand.mockReset().mockImplementation(async (id: string) => {
      await state.handlers.get(id)?.();
    });
    state.showQuickPick.mockReset().mockResolvedValue({ command: 'forge.remote.pairTelegram' });
    state.showInformationMessage.mockReset();
  });

  it('registers configure and pairs Telegram with remote.enabled off', async () => {
    const beginPairing = vi.fn(() => '123456');
    const runtime = { activeTransports: () => [], beginPairing } as unknown as RemoteRuntime;
    const ensureRemoteRuntime = vi.fn(async () => runtime);
    const context = { subscriptions: [], secrets: { store: vi.fn() } } as unknown as vscode.ExtensionContext;

    registerRemoteCommands(context, ensureRemoteRuntime, () => ({} as never), 'config.yaml');
    await state.handlers.get('forge.remote.configure')?.();

    expect(state.handlers.has('forge.remote.configure')).toBe(true);
    expect(state.handlers.has('forge.remote.pairTelegram')).toBe(true);
    expect(ensureRemoteRuntime).toHaveBeenCalledTimes(2);
    expect(beginPairing).toHaveBeenCalledWith('telegram');
    expect(state.showInformationMessage).toHaveBeenCalledWith(
      'Forge: send /pair 123456 to your bot in a private Telegram chat within 5 minutes.',
      { modal: true },
    );
  });
});
