/** Classify remote windows by whether another computer is using a host with
 * its own Forge window. WSL, containers, and Codespaces run locally for this
 * purpose; only `tunnel` and `ssh-remote` hand services to the host window.
 * Callers use this classifier instead of branching on `vscode.env.remoteName`.
 */

import * as vscode from 'vscode';

/** Remote kinds where a second computer is typing at another machine's own
 *  Forge window. `codespaces` is deliberately absent: that VM holds no second
 *  Forge window, so a codespace window must keep running its own services. */
const HOSTED_ELSEWHERE_KINDS: ReadonlySet<string> = new Set(['tunnel', 'ssh-remote']);

/** Pure, so a test can rule on every kind without pretending to be a window. */
export function remoteKindHostsElsewhere(remoteName: string | undefined): boolean {
  return remoteName !== undefined && HOSTED_ELSEWHERE_KINDS.has(remoteName);
}

/** Whether THIS window is hosted on another computer's behalf. */
export function thisWindowHostedElsewhere(): boolean {
  return remoteKindHostsElsewhere(vscode.env.remoteName);
}
