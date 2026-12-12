/**
 * Fold provenance the one-time repair (`provenanceRepair.ts`) found on disk into the
 * chats this window has already loaded.
 *
 * The repair runs after the session load, so a stamped body is on disk while the
 * matching runtime still has no starter. That runtime is what every later save writes
 * from, so the next turn, tab switch or retention change would rewrite the body from
 * it and erase the stamp — and the repair's per-workspace flag would make the loss
 * permanent. Patching the runtime keeps the stamp and fixes the panel badge now,
 * without a reload.
 */

import { findConversation, type SidebarRuntime } from './sessionSchema';
import type { ProvenanceStamp } from './provenanceRepair';

/**
 * Apply `stamps` to the open and history chats in `sidebar`, in place. A chat that
 * already names its starter is left alone, so this is safe to call twice. Returns how
 * many chats were patched, so the caller knows whether the panel needs a refresh.
 */
export function stampLoadedProvenance(
  sidebar: SidebarRuntime,
  stamps: readonly ProvenanceStamp[],
): number {
  let patched = 0;
  for (const stamp of stamps) {
    const conversation = findConversation(sidebar, stamp.id);
    if (!conversation || conversation.origin_agent) continue;
    conversation.origin_agent = stamp.origin_agent;
    if (!conversation.title_source) conversation.title_source = stamp.title_source;
    patched += 1;
  }
  return patched;
}
