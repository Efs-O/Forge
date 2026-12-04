import type { HostActivity, HostApprovalsAndQuestions } from '../sidebar/hostFacadeRoles';
import type { RemoteAuth } from './RemoteAuth';
import type { RemoteRequestStore } from './RemoteRequestStore';
import type { RemoteChannel } from './types';
import type { CommandCleanupScheduler } from './CommandCleanupScheduler';

/**
 * The chat round-trip a remote gate bridge needs. Both bridges — approvals and
 * questions — are the same shape: a durable gate the owner answers over
 * Telegram, rendered through the channel and bounded by the same message limit.
 * `RemoteController` builds one object and hands it to both, which is the whole
 * reason the two constructors are identical rather than two lists of eight.
 */
export interface RemoteBridgeDeps {
  channel: RemoteChannel;
  store: RemoteRequestStore;
  auth: RemoteAuth;
  host: HostApprovalsAndQuestions & HostActivity;
  signal: AbortSignal;
  maxMessageChars: number;
  onError?: ((message: string) => void) | undefined;
  /** Deletes a routine receipt after the command-reply delay; absent in rigs = kept. */
  cleanup?: CommandCleanupScheduler | undefined;
}
