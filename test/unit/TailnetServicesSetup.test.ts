import * as vscode from 'vscode';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ForgeConfig } from '../../src/config/types';
import { wireTailnetServices } from '../../src/vscode/tailnetServicesSetup';
import { testConfig } from '../support/configFixture';

const state = vi.hoisted(() => ({ createTailnetListener: vi.fn() }));

vi.mock('vscode', () => ({}));
vi.mock('../../src/vscode/remoteWindowKind', () => ({ thisWindowHostedElsewhere: () => false }));
vi.mock('../../src/backend/TailnetListener', () => ({
  createTailnetListener: state.createTailnetListener,
}));
vi.mock('../../src/util/logger', () => ({
  getLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}));

function config(starterEnabled: boolean, relayEnabled: boolean): ForgeConfig {
  return testConfig({
    model_starter: { enabled: starterEnabled, port: 8798, shared_ports: [], lease_ttl_s: 60 },
    cloud_relay: { enabled: relayEnabled, port: 8797, max_body_mb: 16, models: [] },
  });
}

describe('tailnet service flags', () => {
  beforeEach(() => {
    state.createTailnetListener.mockReset().mockImplementation(() => ({
      dispose: vi.fn(),
      boundAddress: () => null,
    }));
  });

  it('starts model starter and cloud relay only after their flags are enabled by reload', () => {
    const configRef = { current: config(false, false) };
    const context = { subscriptions: [] } as unknown as vscode.ExtensionContext;
    const leases = {
      releaseAllLeases: vi.fn(),
      startWatching: vi.fn(),
      stopWatching: vi.fn(),
      hasLease: vi.fn(() => false),
      dispose: vi.fn(),
    };
    const wiring = wireTailnetServices(
      context,
      () => configRef.current,
      {} as never,
      {} as never,
      leases as never,
    );

    expect(state.createTailnetListener).not.toHaveBeenCalled();
    configRef.current = config(true, false);
    wiring.applyConfig();
    expect(state.createTailnetListener).toHaveBeenCalledTimes(1);
    expect(state.createTailnetListener.mock.calls[0]?.[0].label).toBe('ModelStarter');

    configRef.current = config(true, true);
    wiring.applyConfig();
    expect(state.createTailnetListener).toHaveBeenCalledTimes(2);
    expect(state.createTailnetListener.mock.calls[1]?.[0].label).toBe('CloudRelay');
  });
});
