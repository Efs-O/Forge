/** Expose this window's bus address, id, and workspace for peer discovery.
 * Windows on the same workspace share chat records and are not peers of each other.
 * Refresh on activation and clear on disposal.
 */
export interface SelfWindow {
  /** The agent-bus folder: `~/.forge/agent-bus` unless a profile says otherwise. */
  busRoot: string;
  windowId: string;
  workspaceRoot: string;
}

let current: SelfWindow | undefined;

export function setSelfWindow(self: SelfWindow): void {
  current = self;
}

/** Forget the address only if it is still the one `windowId` set: a reload that
 *  activated before the old activation disposed must not clear the new record. */
export function clearSelfWindow(windowId: string): void {
  if (current?.windowId === windowId) current = undefined;
}

/** Undefined until the bus is up in this window — which is also the honest answer
 *  for a workspace that has `agent_bus.enabled` off. */
export function getSelfWindow(): SelfWindow | undefined {
  return current;
}
