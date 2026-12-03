import type { RemoteBinding } from './types';

/** Select matching bindings and clone results so callers cannot mutate store state. */
export function bindingsForConversation(
  bindings: readonly RemoteBinding[],
  conversationId: string,
  channel?: RemoteBinding['channel'],
): RemoteBinding[] {
  return bindings
    .filter(
      (item) =>
        item.conversationId === conversationId &&
        (channel === undefined || item.channel === channel),
    )
    .map((item) => ({ ...item }));
}

/**
 * Every chat bound to a workspace, whatever conversation each is on.
 *
 * The conversation-keyed sibling cannot answer for window-scoped news:
 * unloading a model or restarting the backend is a property of the window, not
 * of whichever conversation happened to be in front, so addressing it by
 * conversation would silently skip a paired chat bound to a different one and
 * equally affected.
 */
export function bindingsForWorkspace(
  bindings: readonly RemoteBinding[],
  workspaceId: string,
  channel?: RemoteBinding['channel'],
): RemoteBinding[] {
  return bindings
    .filter(
      (item) =>
        item.workspaceId === workspaceId && (channel === undefined || item.channel === channel),
    )
    .map((item) => ({ ...item }));
}
