/** This window's bus address, id and workspace, as the composition root hands
 * them to the tool layer for peer discovery. Windows on the same workspace
 * share chat records and are not peers of each other.
 *
 * No module state: `src/extension.ts` owns the one live value in an
 * activation-scoped holder, `vscode/agentMessagingSetup.ts` fills it once the
 * bus is up, and `vscode/toolActivationSetup.ts` hands the tool layer a getter
 * for it. A chat that talks to a peer window therefore reads the address the
 * same activation published, and a test can say "no other windows here" by
 * handing back nothing.
 */
export interface SelfWindow {
  /** The agent-bus folder: `~/.forge/agent-bus` unless a profile says otherwise. */
  busRoot: string;
  windowId: string;
  workspaceRoot: string;
}
