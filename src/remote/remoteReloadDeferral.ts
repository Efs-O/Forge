import type { ForgeConfig } from '../config/types';
import type { RemoteBinding } from './types';
import { abortableSleep } from '../util/abortableSleep';

/**
 * The config-reload path that must not cancel a running phone turn.
 *
 * Split out of `RemoteRuntime.ts` for the same reason `remoteRuntimeInPlaceUpdate.ts`
 * exists: it reads only what it is handed, so it leaves the runtime without
 * changing behaviour, and `RemoteRuntime` sits at the ESLint `max-lines` stop.
 */

/** How long a deferred config reload waits before asking again whether the remote
 *  turns it is waiting on have ended. Long enough to be cheap to poll, short
 *  enough that the transports come back well under a second after the turn does. */
export const REMOTE_RELOAD_DEFER_POLL_MS = 500;

/** The chats this window's phone transports serve that the host is still working
 *  on: a turn streaming, or a request chain between rounds.
 *
 *  A chat bound to a channel this window does not run is not counted — there is
 *  no transport here to restart, and its turn is not this window's to wait for. */
export function remoteTurnsInFlight(deps: {
  bindings: () => readonly RemoteBinding[];
  streamingConversationIds: readonly string[];
  requestChains: readonly { conversationId: string }[];
  activeChannels: readonly string[];
}): string[] {
  const busy = new Set(deps.streamingConversationIds);
  for (const chain of deps.requestChains) busy.add(chain.conversationId);
  if (busy.size === 0) return [];
  const active = new Set(deps.activeChannels);
  const chats = new Set<string>();
  for (const binding of deps.bindings()) {
    if (active.has(binding.channel) && busy.has(binding.conversationId)) {
      chats.add(binding.conversationId);
    }
  }
  return [...chats];
}

/**
 * Put off a transport restart until every remote turn ends.
 *
 * The owner's phone is mid-answer: stopping now throws away a turn that was
 * already working, and the request comes back as "interrupted by a config
 * reload" with the work lost. `dispose()` and a newer ask both end the wait
 * early and for the right reason:
 *
 * - `superseded` on abort: this window is going away, and `dispose()`'s own
 *   serialized stop takes the transports down whatever this turn does.
 * - `superseded` when a newer config has been asked for: that request is
 *   already queued behind this one on the same lifecycle chain, and it will do
 *   the restart with its own config — which is the config to apply. Turning
 *   `remote.enabled` off, or replacing a provider's token, is exactly such a
 *   request, so it is never held behind a turn it was meant to interrupt.
 *
 * A stop that must be immediate — `remote.enabled: false`, `hostedElsewhere`,
 * `dispose()` — does not wait here at all: none of them is "the same transports
 * with new settings", so the caller decides that before reaching this function.
 */
export async function waitForRemoteTurnsToEnd(deps: {
  /** The chats still being worked on, read fresh on every pass. */
  inFlight: () => string[];
  /** The config this reload was asked to apply. */
  config: ForgeConfig;
  /** The latest config asked for; may be newer than `config`. The caller must
   *  record the ask when it arrives, not when its queued work runs: this wait
   *  holds that chain, so a later request would otherwise stay invisible. */
  latestRequested: () => ForgeConfig | undefined;
  signal: AbortSignal;
  pollMs?: number;
}): Promise<'idle' | 'superseded'> {
  for (;;) {
    if (deps.signal.aborted) return 'superseded';
    if (deps.latestRequested() !== deps.config) return 'superseded';
    if (deps.inFlight().length === 0) return 'idle';
    await abortableSleep(deps.pollMs ?? REMOTE_RELOAD_DEFER_POLL_MS, deps.signal);
  }
}
