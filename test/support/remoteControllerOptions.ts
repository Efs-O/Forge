import { createLatestRequestMemory } from '../../src/sessions/latestRequestStats';
import type {
  RemoteControllerOptions,
  RemoteControllerOptionsDeps,
} from '../../src/remote/remoteControllerOptions';

/**
 * Baseline `RemoteControllerOptions` for unit tests, supplying schema defaults
 * for required fields so each test only specifies the fields under test.
 */
export function testRemoteControllerOptions(
  overrides: Partial<RemoteControllerOptions> = {},
): RemoteControllerOptions {
  return {
    workspaceId: 'workspace',
    queueLimit: 5,
    maxMessageChars: 12_000,
    rateLimitPerMinute: 30,
    modelEntries: [],
    attachmentsEnabled: false,
    acceptPdfAttachments: false,
    workspaceAliases: {},
    unlockBacklogMax: 5,
    ...overrides,
  };
}

/**
 * Baseline `RemoteControllerOptionsDeps` for unit tests calling
 * `buildRemoteControllerOptions`.
 */
export function testRemoteControllerOptionsDeps(
  overrides: Partial<RemoteControllerOptionsDeps> = {},
): RemoteControllerOptionsDeps {
  return {
    workspaceId: 'workspace',
    onError: () => undefined,
    voiceOutputEnabled: () => false,
    latestRequests: createLatestRequestMemory(),
    setVoiceOutput: async () => undefined,
    hasConfigPath: false,
    switchWorkspace: async () => async () => undefined,
    ...overrides,
  };
}
