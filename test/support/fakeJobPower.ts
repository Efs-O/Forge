import type { JobPowerControl } from '../../src/system/PowerControl';

/** The four `PowerControl` methods the jobs code calls, as plain fakes. No real
 *  instance is behind it, so no test reaches schtasks or powercfg through it. A
 *  method the test did not stub rejects, so an unexpected call fails loudly. */
export function fakeJobPower(overrides: Partial<JobPowerControl> = {}): JobPowerControl {
  return {
    holdAwake: () => ({ dispose: () => undefined }),
    setScheduledWakes: async () => undefined,
    suspend: async () => {
      throw new Error('suspend not stubbed in this fake');
    },
    idleSinceResume: async () => {
      throw new Error('idleSinceResume not stubbed in this fake');
    },
    ...overrides,
  };
}
