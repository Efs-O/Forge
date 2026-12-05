import type { ModelConfig } from '../../config/types';
import { sharedModelSlots } from '../../backend/strataStatus';
import { modelEngineOrigin } from '../../chat/conversationModel';
import type { HostToWebview } from '../messageBridge';
import { getLogger } from '../../util/logger';

/**
 * Start a turn-scoped hint without putting the Strata status read on its path.
 *
 * `engineOf` answers "which engine would this conversation's model use", so the
 * hint counts only chats that can share this engine's serving slots.
 */
export function startStrataBusyWarning(
  model: ModelConfig,
  conversationId: string,
  streamingConversationIds: ReadonlySet<string>,
  post: (message: HostToWebview) => void,
  signal?: AbortSignal,
  fetchImpl?: typeof fetch,
  engineOf?: (conversationId: string) => string | undefined,
): void {
  void sharedModelSlots(model, {
    ...(signal ? { signal } : {}),
    ...(fetchImpl ? { fetchImpl } : {}),
  })
    .then((slots) => {
      if (!slots) return;
      // Status counts generation in progress; chats between model requests (for
      // example, running a tool) are absent and can make this hint miss load.
      // Strata 0.1.52 has no session/slot field. If the status answer arrives
      // after this turn's own first request reached Strata, that request is
      // counted too, and the hint can fire one chat early.
      // Only a chat on this engine can add load to it: an id whose model
      // resolves to another endpoint, or to no engine at all (no lookup wired,
      // no model name, a name that does not resolve), is not counted. Two
      // chats on port 8091 once told a chat on the idle engine on 8092 that
      // it "is already serving 2 chat(s)".
      const engine = modelEngineOrigin(model);
      const otherStreaming =
        engine === undefined || !engineOf
          ? 0
          : [...streamingConversationIds].filter(
              (id) => id !== conversationId && engineOf(id) === engine,
            ).length;
      const busy = Math.max(slots.inFlight, otherStreaming);
      if (busy < slots.capacity) return;
      post({
        type: 'notice',
        severity: 'warning',
        conversationId,
        message: `Strata is already serving ${busy} chat(s), its limit at full speed is ${slots.capacity}. This chat will share the engine, and every running chat will slow down.`,
      });
    })
    .catch((err: unknown) => {
      getLogger().debug(
        `[StrataBusyWarning] warning check failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    });
}
