import type { RemoteAuditLog } from './RemoteAuditLog';
import type { VoiceBridgeBundle } from './RemoteVoiceBridge';
import type { RemoteSpeechDelivery } from './RemoteSpeechDelivery';
import type { TelegramContactService } from './TelegramContactService';

/**
 * The optional services a `RemoteController` is handed, each absent when its
 * config flag is off.
 *
 * Separate from `RemoteControllerOptions` on purpose: options are rebuilt from
 * config on every reload (`updateOptions`), while these hold live state — a
 * voice bridge's per-chat draft buffers, the audit log's file handle, the
 * contact store's Telegram calls. Rebuilding them with the options would drop
 * mid-conversation drafts.
 */
export interface RemoteControllerServices {
  audit?: RemoteAuditLog | undefined;
  /** Absent when `voice.enabled` is false. */
  voice?: VoiceBridgeBundle | undefined;
  /** Absent when `voice.output.enabled` is false; replies stay text-only. */
  speech?: RemoteSpeechDelivery | undefined;
  contactService?: TelegramContactService | undefined;
}
