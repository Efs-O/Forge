/**
 * How the sidebar's `AgentLoop` is configured.
 *
 * Split out of `sidebarWiring.ts`. The loop itself owns the turn; this file
 * owns the callbacks that hand its per-round events to collaborators built
 * after it — the budget publisher, the send pipeline's session logs, and the
 * mid-turn compaction path — through the late-bound `refs` box.
 */

import { AgentLoop } from './AgentLoop';
import { makeAgentLoopTurnDependencies } from './turn/turnServicesAssembly';
import { findConversation } from './conversation/sessionTypes';
import { TranscriptSaveCoalescer } from './conversation/transcriptSaveCoalescer';
import { logDetachedRejection } from '../util/detachedPromise';
import { compactMidTurn } from './compaction/midTurnCompaction';
import { runMidTurnCompaction } from './compaction/CompactionService';
import { requireRef, type WiredRefs } from './sidebarWiringRefs';
import type { SidebarHost, SidebarParts } from './sidebarWiring';
import type { MidTurnTellServices } from './turn/turnServices';
import type { TurnSpeedLedger } from '../sessions/turnSpeedTotals';

export function wireSidebarAgentLoop(options: {
  host: SidebarHost;
  parts: SidebarParts;
  refs: WiredRefs;
  midTurnTells: MidTurnTellServices;
  /** Each turn's server timings, recorded where every request already passes. */
  turnSpeeds: TurnSpeedLedger;
  fileChangeReminderEnabled: () => boolean;
}): AgentLoop {
  const { host, parts, refs, midTurnTells, turnSpeeds, fileChangeReminderEnabled } = options;
  // Streamed mutations save through here, one debounced save per chat (see the module).
  const transcriptSaves = new TranscriptSaveCoalescer((convId) =>
    logDetachedRejection(host.persistSession(convId), 'save chat state'),
  );
  const { pool, checkpoints, toolRegistry, failureTracker, events } = parts;
  return new AgentLoop({
    flushTranscriptSaves: () => transcriptSaves.flushAll(),
    pool,
    getConfig: host.getConfig,
    toolRegistry,
    checkpoints,
    codeLens: parts.codeLens,
    diffDecorations: parts.diffDecorations,
    failureTracker,
    fileChangeReminderEnabled,
    events,
    post: host.post,
    getView: host.getView,
    templateEngine: parts.templateEngine,
    forgeLoader: parts.forgeLoader,
    secrets: parts.secrets,
    workspaceRoot: parts.workspaceRoot,
    getConfigPath: parts.getConfigPath,
    turnDeps: makeAgentLoopTurnDependencies(parts.workspaceState, parts.cliSessions),
    // The session timer resolves conversation ids through this lookup.
    conversationLookup: (id) => findConversation(host.getSidebar(), id),
    // Lets a turn state, in its own context block, whether anyone is listening
    // from a phone. Routed through the notification service rather than the
    // remote controller: that class already owns "can I reach the user".
    remoteReach: (id) => parts.notifications.reach(id),
    midTurnTells,
    // Keeps the ctx bar and HalluMeter bridge live per round, not frozen until the turn ends.
    onContextChanged: (convId) => requireRef(refs.budget, 'budget').onTurnContextChanged(convId),
    compactMidTurn: (conv, request, signal) =>
      compactMidTurn(
        {
          getConfig: host.getConfig,
          snapshot: (c) => requireRef(refs.budget, 'budget').snapshot(c),
          compact: (conversationId, decisionTokens, abortSignal) =>
            runMidTurnCompaction(
              requireRef(refs.compactionDeps, 'compactionDeps'),
              conversationId,
              decisionTokens,
              abortSignal,
            ),
        },
        conv,
        request,
        signal,
      ),
    // Flushed per round too: a mesh run is one turn that can last an hour, and
    // a log written only at turn end showed nothing of it while it ran. The body
    // save is coalesced; the session log and the webview sync stay immediate.
    onTranscriptChanged: (convId) => {
      transcriptSaves.schedule(convId);
      host.postSessionSync();
      requireRef(refs.send, 'send').sessionLogs.flushSessionLog(convId, true);
    },
    onToolsOffered: (conversationId, names, fingerprint) =>
      requireRef(refs.send, 'send').sessionLogs.logToolsOffered(conversationId, names, fingerprint),
    onTextToolCalls: (conversationId, names, unlisted) =>
      requireRef(refs.send, 'send').sessionLogs.logTextToolCalls(conversationId, names, unlisted),
    onRequestStats: (conversationId, capture) => {
      // Every request of a turn already passes here, so this is where the turn's
      // speed is built — not in the transport, which cannot see requests.
      turnSpeeds.record(conversationId, capture);
      requireRef(refs.send, 'send').sessionLogs.logRequestStats(conversationId, capture);
    },
  });
}
