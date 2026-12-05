import { errorMessage } from '../../util/describeError';
import { getLogger } from '../../util/logger';
import type { AgentBoardEvent, AgentBoardStore } from './agentBoardStore';
import { logDetachedRejection } from '../../util/detachedPromise';

/**
 * Opens the agent board when an agent starts a thread on this window's
 * repository, so the owner watches a discussion arrive instead of hunting for
 * the command. Agents post through any Forge window (`forge.sh board post`
 * picks the board from its own cwd), so each window watches the shared store
 * for its own board rather than waiting for a post to reach it.
 *
 * Threads the owner starts are skipped: they start them from the open panel.
 * Threads already on the board when the watch starts are the baseline, so a
 * reload never reopens the panel for old discussions.
 */
export function agentStartedThreadIds(
  events: readonly AgentBoardEvent[],
  board: string,
): Set<string> {
  const ids = new Set<string>();
  for (const event of events) {
    if (event.kind === 'start' && event.board === board && event.from.kind !== 'owner')
      ids.add(event.threadId);
  }
  return ids;
}

export interface AgentBoardAutoOpenDeps {
  /** Undefined when the window has no workspace folder: nothing to watch. */
  store: Promise<AgentBoardStore> | undefined;
  /** `agent_bus.enabled` and `agent_bus.board_auto_open`, read on every tick. */
  enabled: () => boolean;
  open: () => void;
  intervalMs?: number;
}

export function watchAgentBoardForNewThreads(deps: AgentBoardAutoOpenDeps): { dispose(): void } {
  const { store } = deps;
  if (!store) return { dispose: () => undefined };
  let seen: Set<string> | undefined;
  let stopped = false;
  let warned = false;
  const tick = async (): Promise<void> => {
    try {
      const resolved = await store;
      if (stopped) return;
      // `readEvents` re-reads the log only when its size or mtime changed.
      const ids = agentStartedThreadIds(resolved.readEvents(), resolved.board);
      if (!seen) {
        seen = ids;
        return;
      }
      const fresh = [...ids].some((id) => !seen?.has(id));
      seen = ids;
      if (fresh && deps.enabled()) deps.open();
    } catch (error) {
      // Logged once: a broken log would otherwise repeat the same line every tick.
      if (warned) return;
      warned = true;
      getLogger().warn(
        `Forge: the agent board could not be watched for new threads: ${errorMessage(error)}`,
      );
    }
  };
  logDetachedRejection(tick(), 'agentMesh: check for auto-openable files');
  const timer = setInterval(
    () => logDetachedRejection(tick(), 'agentMesh: check for auto-openable files'),
    deps.intervalMs ?? 2_000,
  );
  return {
    dispose: () => {
      stopped = true;
      clearInterval(timer);
    },
  };
}
