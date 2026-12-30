import type { IBackendPool } from '../../src/backend/poolTypes';

/** A typed `IBackendPool` with nothing loaded and one slot per model. Every
 *  method a test does not care about throws or answers empty, so a test that
 *  reaches one of them fails loudly instead of reading a silent default. */
export function fakeBackendPool(): IBackendPool {
  return {
    canDelegate: () => ({ safe: true }),
    acquireForDelegation: async () => {
      throw new Error('not used by this fake');
    },
    parallelCapacity: () => 1,
    modelBaseUrl: () => null,
    isModelReady: () => false,
    backendProcesses: () => [],
    residencySignature: () => '',
    acquire: async () => {
      throw new Error('not used by this fake');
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
}
