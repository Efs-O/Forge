/**
 * Who hears about a question or an approval card once the sidebar exists.
 *
 * Split out of `sidebarWiring.ts`. The question service and the agent loop own
 * the prompts and their answers; this file registers the sinks that render them
 * in the webview, keep the session sync fresh, and log cards and refusals into
 * the turn transcript without answering them.
 */

import { buildQuestionMessage } from './sidebarPayloads';
import { GateEventLog } from './gateEventLog';
import type { AgentLoop } from './AgentLoop';
import type { SendPipeline } from './SendPipeline';
import type { SidebarHost, SidebarParts } from './sidebarWiring';

export function wireQuestionAndApprovalSinks(options: {
  host: SidebarHost;
  parts: SidebarParts;
  agentLoop: AgentLoop;
  send: SendPipeline;
}): void {
  const { host, parts, agentLoop, send } = options;
  // Register the sidebar before the first turn; presentsLocally checks the view.
  parts.questions.addSink({
    asked: (event) => {
      host.post(buildQuestionMessage(event));
      host.postSessionSync();
    },
    answered: (event) => {
      host.post({ type: 'questionResolved', id: event.id });
      host.postSessionSync();
    },
    presentsLocally: () => host.getView() !== undefined,
  });
  agentLoop.addApprovalSink({
    requested: () => host.postSessionSync(),
    resolved: () => host.postSessionSync(),
  });
  // Log cards and refusals into the turn transcript without answering them.
  agentLoop.addApprovalSink(
    new GateEventLog({
      write: (row) => send.sessionLogs.logGate(row.conversation_id ?? '', row),
      now: () => Date.now(),
    }),
  );
}
