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
 * Defer transport restarts until remote turns finish, unless disposal or a
 * superseding request requires an immediate stop. The caller identifies later
 * requests with a counter, since config objects may be reused.
 */
export async function waitForRemoteTurnsToEnd(deps: {
  /** The chats still being worked on, read fresh on every pass. */
  inFlight: () => string[];
  /** True once any other ask has been made since this wait began. */
  superseded: () => boolean;
  signal: AbortSignal;
  pollMs?: number;
}): Promise<'idle' | 'superseded'> {
  for (;;) {
    if (deps.signal.aborted) return 'superseded';
    if (deps.superseded()) return 'superseded';
    if (deps.inFlight().length === 0) return 'idle';
    await abortableSleep(deps.pollMs ?? REMOTE_RELOAD_DEFER_POLL_MS, deps.signal);
  }
}
