/**
 * When the FORGE opening plays: in the first empty chat the user sees on a
 * local day, once for all windows. The webview draws it (`EmptyState`) and asks
 * while an empty chat is on screen; this side answers. Nothing is remembered
 * between question and answer, so a window left open since yesterday, or since
 * before another window played it, still gets the right one.
 */
import * as vscode from 'vscode';
import { logDetachedRejection } from '../util/detachedPromise';
import type { HostToWebview } from './messageBridge';

export const OPENING_DAY_KEY = 'forge.opening.lastShownDay';

/** The user's own calendar day, not the UTC one: it must turn over at local midnight. */
function localDay(now: Date): string {
  const month = String(now.getMonth() + 1).padStart(2, '0');
  const day = String(now.getDate()).padStart(2, '0');
  return `${now.getFullYear()}-${month}-${day}`;
}

export interface ForgeOpeningDeps {
  /** Without a store it never plays: with nowhere to record it, it would play on every reload. */
  state: vscode.Memento | undefined;
  view(): vscode.WebviewView | undefined;
  /** The webview draws a chat as empty for a moment before its messages arrive. */
  activeChatIsEmpty(): boolean;
  post(message: HostToWebview): void;
}

export class ForgeOpening implements vscode.Disposable {
  private readonly focusWatch: vscode.Disposable;

  constructor(private readonly deps: ForgeOpeningDeps) {
    this.focusWatch = vscode.window.onDidChangeWindowState(() => this.seen());
  }

  /** The sidebar or the window may have come into view: let an empty chat ask again. */
  seen(): void {
    if (this.canPlay()) this.deps.post({ type: 'opening', step: 'ask' });
  }

  /** The webview has an empty chat on screen. Playing it and recording the day are one step. */
  ready(): void {
    if (!this.canPlay()) return;
    logDetachedRejection(
      Promise.resolve(this.deps.state?.update(OPENING_DAY_KEY, localDay(new Date()))),
      'sidebar: record the opening',
    );
    this.deps.post({ type: 'opening', step: 'play' });
  }

  dispose(): void {
    this.focusWatch.dispose();
  }

  private canPlay(): boolean {
    const { state } = this.deps;
    return (
      state !== undefined &&
      state.get<unknown>(OPENING_DAY_KEY) !== localDay(new Date()) &&
      this.deps.view()?.visible === true &&
      vscode.window.state.focused &&
      this.deps.activeChatIsEmpty()
    );
  }
}
