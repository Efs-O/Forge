/**
 * The sidebar's listeners on the provider's turn events.
 *
 * Split out of `sidebarWiring.ts`, and wired last: both need AgentLoop's
 * events and the slash handler's listeners, so neither can be set up before
 * them. One owns what the webview sees while a turn runs and what closes its
 * progress; the other owns what the model is told afterwards.
 */

import { wireTurnMirror } from './turnMirrorWiring';
import { wireTurnEndNotes } from './turn/turnEndNotes';
import { isCliAgentModel } from '../jobs/cliAgentGate';
import { isContextExhaustionReason } from '../agent/truncationRecovery';
import type { AgentLoop, SidebarProviderEvents } from './AgentLoop';
import type { SlashCommandHandler } from './SlashCommandHandler';
import type { TurnSpeedLedger } from '../sessions/turnSpeedTotals';
import type { SidebarHost } from './sidebarWiring';

export function wireSidebarTurnEvents(options: {
  events: SidebarProviderEvents;
  host: SidebarHost;
  slashHandler: SlashCommandHandler;
  agentLoop: AgentLoop;
  turnSpeeds: TurnSpeedLedger;
}): void {
  const { events, host, slashHandler, agentLoop, turnSpeeds } = options;
  wireTurnMirror(events, {
    lookup: (id) => host.getSidebar().conversations.find((conv) => conv.id === id),
    emit: (event) => slashHandler.emitActivity(event),
    endProgress: (id, outcome) =>
      agentLoop.reportProgress({ conversationId: id, kind: 'end', outcome }),
    willAutoResume: (message) => {
      const auto = host.getConfig().auto_compact;
      return auto?.enabled === true && auto.resume !== false && isContextExhaustionReason(message);
    },
    turnSpeeds,
  });

  // What the model is told about a turn the user stopped. Only an open chat
  // gets the note: an archived or evicted one has no next request to read it,
  // and a CLI agent's transcript belongs to the CLI, not to Forge.
  wireTurnEndNotes(events, {
    lookup: (id) => host.getSidebar().conversations.find((conv) => conv.id === id),
    isCliModel: (name) => isCliAgentModel(host.getConfig(), name),
  });
}
