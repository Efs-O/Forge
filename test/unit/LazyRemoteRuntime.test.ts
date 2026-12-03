import { describe, expect, it, vi } from 'vitest';
import type { ForgeConfig } from '../../src/config/types';
import type { RemoteRuntime } from '../../src/remote/RemoteRuntime';
import { createLazyRemoteRuntime } from '../../src/vscode/remoteRuntimeSetup';

function config(enabled: boolean): ForgeConfig {
  return { remote: { enabled } } as ForgeConfig;
}

function runtime(): RemoteRuntime {
  return { applyConfig: vi.fn(async () => undefined) } as unknown as RemoteRuntime;
}

describe('lazy remote runtime flag', () => {
  it('does not create while remote is off, including an off reload', () => {
    const create = vi.fn(async () => runtime());
    const lazy = createLazyRemoteRuntime(create, vi.fn());

    lazy.onConfigReloaded(config(false), vi.fn());

    expect(create).not.toHaveBeenCalled();
  });

  it('creates and activates once when a reload enables remote', async () => {
    const active = runtime();
    const create = vi.fn(async () => active);
    const onActive = vi.fn();
    const lazy = createLazyRemoteRuntime(create, onActive);

    lazy.onConfigReloaded(config(true), vi.fn());
    await vi.waitFor(() => expect(onActive).toHaveBeenCalledTimes(1));

    expect(create).toHaveBeenCalledTimes(1);
    expect(onActive).toHaveBeenCalledWith(active);
  });

  it('reports a failed create, retries on the next enabled reload, and reports only repeated failure', async () => {
    const active = runtime();
    const create = vi
      .fn<() => Promise<RemoteRuntime>>()
      .mockRejectedValueOnce(new Error('first failure'))
      .mockRejectedValueOnce(new Error('second failure'))
      .mockResolvedValueOnce(active);
    const report = vi.fn();
    const lazy = createLazyRemoteRuntime(create, vi.fn());

    lazy.onConfigReloaded(config(true), report);
    await vi.waitFor(() => expect(report).toHaveBeenCalledTimes(1));
    expect(report).toHaveBeenCalledTimes(1);
    expect(report.mock.calls[0]?.[0].message).toBe('first failure');

    lazy.onConfigReloaded(config(true), report);
    await vi.waitFor(() => expect(report).toHaveBeenCalledTimes(2));
    expect(create).toHaveBeenCalledTimes(2);
    expect(report).toHaveBeenCalledTimes(2);
    expect(report.mock.calls[1]?.[0].message).toBe('second failure');

    lazy.onConfigReloaded(config(true), report);
    await vi.waitFor(() => expect(create).toHaveBeenCalledTimes(3));
    expect(create).toHaveBeenCalledTimes(3);
    expect(report).toHaveBeenCalledTimes(2);
  });

  it('applies config to an existing runtime on enabled and disabled reloads', async () => {
    const active = runtime();
    const create = vi.fn(async () => active);
    const lazy = createLazyRemoteRuntime(create, vi.fn());
    await lazy.ensure();

    const enabled = config(true);
    lazy.onConfigReloaded(enabled, vi.fn());
    const disabled = config(false);
    lazy.onConfigReloaded(disabled, vi.fn());
    await Promise.resolve();
    await Promise.resolve();

    expect(active.applyConfig).toHaveBeenNthCalledWith(1, enabled);
    expect(active.applyConfig).toHaveBeenNthCalledWith(2, disabled);
    expect(create).toHaveBeenCalledTimes(1);
  });

  it('shares one creation across ensure calls before it resolves', async () => {
    let resolve!: (value: RemoteRuntime) => void;
    const pending = new Promise<RemoteRuntime>((done) => {
      resolve = done;
    });
    const create = vi.fn(() => pending);
    const active = runtime();
    const onActive = vi.fn();
    const lazy = createLazyRemoteRuntime(create, onActive);

    const first = lazy.ensure();
    const second = lazy.ensure();
    expect(create).toHaveBeenCalledTimes(1);
    resolve(active);
    await expect(first).resolves.toBe(active);
    await expect(second).resolves.toBe(active);
    expect(onActive).toHaveBeenCalledTimes(1);
    expect(onActive).toHaveBeenCalledWith(active);
  });
});
