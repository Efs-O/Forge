import * as os from 'os';
import * as path from 'path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ControlServer } from '../../src/backend/ControlServer';
import type { IBackendPool } from '../../src/backend/BackendPool';
import { testConfig } from '../support/configFixture';
import { createControlStatsBuilder, controlStatsSchema } from '../../src/backend/controlStats';
import { findFreeLoopbackPort } from '../support/listenLoopback';

const pool: IBackendPool = {
  canDelegate: () => ({ safe: true }),
  acquireForDelegation: async () => {
    throw new Error('not used by stats');
  },
  parallelCapacity: () => 1,
  modelBaseUrl: () => null,
  isModelReady: () => false,
  backendProcesses: () => [],
  residencySignature: () => '',
  acquire: async () => {
    throw new Error('not used');
  },
  release: async () => {},
  stopAll: async () => {},
  refreshExternalResidency: async () => {},
  applyForgeConfig: () => {},
  showConsole: () => false,
  isAnyReady: () => false,
  loadedModelNames: () => [],
  isBusy: () => false,
  loadedModelsExcept: () => [],
  runningExternalNames: async () => [],
  isLoaded: () => false,
  isConfirmedLoaded: () => false,
};

describe('ControlServer GET /stats', () => {
  let server: ControlServer | undefined;

  afterEach(() => {
    server?.dispose();
    server = undefined;
  });

  it('returns 200 with a body that parses with the stats schema', async () => {
    const stats = createControlStatsBuilder({
      sessionsDir: path.join(os.tmpdir(), `forge-control-server-stats-${process.pid}`),
      now: Date.now,
      contextLimitFor: () => null,
      forgeVersion: 'test-version',
    });
    const port = await findFreeLoopbackPort();
    server = new ControlServer(
      pool,
      testConfig({
        models: [],
        llama_server: {},
        control_server: { enabled: true, port },
      }),
      { stats, probe: async () => true },
    );
    server.start();

    // Pick a free, Fetch-safe port, so nothing else can hold or answer it.
    await vi.waitFor(() => expect(server?.status().port).toBeGreaterThan(0));
    const base = `http://127.0.0.1:${server.status().port}`;
    const response = await fetch(`${base}/stats`, {
      headers: { authorization: `Bearer ${server.token}` },
    });
    expect(response.status).toBe(200);
    expect(controlStatsSchema.parse(await response.json())).toMatchObject({
      forge_version: 'test-version',
      today: { turns: 0, requests: 0 },
    });
  });
});
