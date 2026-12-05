import * as vscode from 'vscode';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ForgeConfig } from '../../src/config/types';
import { wireControlServer } from '../../src/vscode/controlServerSetup';

const mocks = vi.hoisted(() => ({
  applyForgeConfig: vi.fn(),
  start: vi.fn(),
  setAgentRoutes: vi.fn(),
  setupAgentMessaging: vi.fn(),
  registerControlServerCommands: vi.fn(),
  buildControlChatProxy: vi.fn(() => ({ proxy: true })),
  registryPath: vi.fn(() => 'registry.json'),
  registryConstructor: vi.fn(),
}));

vi.mock('vscode', () => ({}));
vi.mock('../../src/backend/ControlServer', () => ({
  ControlServer: vi.fn(function ControlServerMock() {
    return {
      applyForgeConfig: mocks.applyForgeConfig,
      start: mocks.start,
      setAgentRoutes: mocks.setAgentRoutes,
    };
  }),
}));
vi.mock('../../src/backend/ControlServerRegistry', () => ({
  ControlServerRegistry: vi.fn(function (this: object) {
    mocks.registryConstructor();
  }),
  controlServerRegistryPath: mocks.registryPath,
}));
vi.mock('../../src/llm/ControlChatProxy', () => ({
  buildControlChatProxy: mocks.buildControlChatProxy,
}));
vi.mock('../../src/vscode/controlCommands', () => ({
  registerControlServerCommands: mocks.registerControlServerCommands,
}));
vi.mock('../../src/vscode/agentMessagingSetup', () => ({
  setupAgentMessaging: mocks.setupAgentMessaging,
}));

function config(controlEnabled: boolean, agentBusEnabled: boolean): ForgeConfig {
  return {
    control_server: { enabled: controlEnabled },
    agent_bus: { enabled: agentBusEnabled },
  } as ForgeConfig;
}

function wiring(configRef: { current: ForgeConfig }) {
  const context = {
    extension: { packageJSON: { version: 'test' } },
    secrets: {},
    subscriptions: [],
  } as unknown as vscode.ExtensionContext;
  const routes = { deliver: vi.fn() };
  mocks.setupAgentMessaging.mockReturnValue({ routes, recoverPendingReplies: vi.fn() });
  const result = wireControlServer({
    context,
    pool: {} as never,
    getConfig: () => configRef.current,
    workspaceRoot: 'workspace',
    getSidebarProvider: () => ({}) as never,
    getRemoteRuntime: () => undefined,
    selfWindow: {},
  });
  return { result, context, routes };
}

beforeEach(() => {
  mocks.applyForgeConfig.mockClear();
  mocks.start.mockClear();
  mocks.setAgentRoutes.mockClear();
  mocks.setupAgentMessaging.mockReset();
  mocks.registerControlServerCommands.mockClear();
  mocks.buildControlChatProxy.mockClear();
  mocks.registryPath.mockClear().mockReturnValue('registry.json');
  mocks.registryConstructor.mockClear();
});

describe('control server and agent bus flags', () => {
  it('starts each optional service once when its flag is enabled by reload', () => {
    const configRef = { current: config(false, false) };
    const { result, routes } = wiring(configRef);
    expect(mocks.start).not.toHaveBeenCalled();
    expect(mocks.setupAgentMessaging).not.toHaveBeenCalled();

    configRef.current = config(true, false);
    result.applyConfig();
    expect(mocks.start).toHaveBeenCalledTimes(1);
    expect(mocks.setupAgentMessaging).not.toHaveBeenCalled();

    configRef.current = config(true, true);
    result.applyConfig();
    expect(mocks.setupAgentMessaging).toHaveBeenCalledTimes(1);
    expect(mocks.setAgentRoutes).toHaveBeenCalledTimes(1);
    expect(mocks.setAgentRoutes).toHaveBeenCalledWith(routes);

    result.applyConfig();
    expect(mocks.setupAgentMessaging).toHaveBeenCalledTimes(1);
    expect(mocks.start).toHaveBeenCalledTimes(3);
  });

  it('sets up agent messaging with the control server disabled', () => {
    const configRef = { current: config(false, true) };
    const { result, routes } = wiring(configRef);

    expect(mocks.setupAgentMessaging).toHaveBeenCalledTimes(1);
    expect(mocks.setAgentRoutes).toHaveBeenCalledTimes(1);
    expect(mocks.setAgentRoutes).toHaveBeenCalledWith(routes);
    expect(mocks.start).not.toHaveBeenCalled();

    result.applyConfig();
    expect(mocks.setupAgentMessaging).toHaveBeenCalledTimes(1);
    expect(mocks.start).not.toHaveBeenCalled();
  });
});
