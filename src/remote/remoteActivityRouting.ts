import type { HostActivityEvent } from '../sidebar/HostActivity';
import type { RemoteController } from './RemoteController';

/**
 * Route host activity to workspace-wide chats when no conversation owns it,
 * otherwise to the conversation. Finished turns obey `/mirror`; failures do
 * not, since their source chat already reports turn failures.
 */
export function routeHostActivity(
  event: HostActivityEvent,
  controller: RemoteController,
  before?: Promise<void>,
): Promise<number> {
  if (event.conversationId === undefined) {
    return controller.broadcastHostNotification(event.text, event.ephemeral);
  }
  if (event.kind === 'prompt') {
    return controller.mirrorPrompt(event.conversationId, event.text);
  }
  if (event.kind === 'turn')
    return controller.mirrorTurn(event.conversationId, event.text, event.speedLine, before);
  if (event.kind === 'failure') {
    return controller.reportTurnFailure(event.conversationId, event.text);
  }
  return controller.enqueueHostNotification(event.conversationId, event.text);
}
