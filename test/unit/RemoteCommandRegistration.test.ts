import * as vscode from 'vscode';
import * as fs from 'fs';
import * as path from 'path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { registerRemoteCommands } from '../../src/vscode/remoteCommands';
import { registerControlServerCommands } from '../../src/vscode/controlCommands';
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
    const context = {
      subscriptions: [],
      secrets: { store: vi.fn() },
    } as unknown as vscode.ExtensionContext;

    registerRemoteCommands(context, ensureRemoteRuntime, () => ({}) as never, 'config.yaml');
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

  it('eagerly registers every contributed remote and control-server command with optional services off', () => {
    const packageJson = JSON.parse(fs.readFileSync(path.resolve('package.json'), 'utf8')) as {
      contributes: { commands: { command: string }[] };
    };
    const remoteCommands = packageJson.contributes.commands
      .map(({ command }) => command)
      .filter((command) => command.startsWith('forge.remote.'));
    const context = {
      subscriptions: [],
      secrets: { store: vi.fn() },
    } as unknown as vscode.ExtensionContext;
    const controlServer = {
      status: () => ({ models: [], listening: false, port: 8799 }),
    } as never;

    registerRemoteCommands(
      context,
      async () => {
        throw new Error('remote runtime must stay lazy');
      },
      () => ({}) as never,
      'config.yaml',
    );
    registerControlServerCommands(context, controlServer);

    expect(remoteCommands.length).toBeGreaterThan(0);
    for (const command of [
      ...remoteCommands,
      'forge.controlServerStatus',
      'forge.ensureModel',
      'forge.releaseModel',
    ]) {
      expect(state.handlers.has(command), command).toBe(true);
    }
    expect(state.handlers.has('forge.remote.configure')).toBe(true);
    expect(state.handlers.has('forge.remote.pairTelegram')).toBe(true);
  });
});
