/**
 * The sidebar panel's view wiring, split from SidebarProvider for its line
 * limit: the options, html and listeners a resolved webview view gets, over a
 * narrow context of the provider's state and seams.
 */
import type * as vscode from 'vscode';
import type { HostToWebview, WebviewToHost } from './messageBridge';
import type { WebviewQueueState } from './evictionGate';
import type { ConversationTabs } from './conversation/ConversationTabs';
import type { ResidencyPoller } from './ResidencyPoller';
import type { HiddenChatAlerts } from './hiddenChatAlerts';
import type { ForgeOpening } from './forgeOpening';
import type { JobsPanelBridge } from './jobPanelUpdates';
import { buildWebviewHtml, webviewResourceRoots } from './WebviewBuilder';
import { parseWebviewMessage } from '../util/webviewMessageBoundary';
import { webviewToHostSchema } from './webviewMessageSchema';
import { watchActivityViewConfiguration } from './activityViewSetting';

/** What the view wiring reads from the provider: its seams and the panel's lifecycle callbacks. */
export interface SidebarViewWireContext {
  readonly extensionUri: vscode.Uri;
  /** The attachment folder the webview may read, if one is set. */
  readonly attachmentRoot: string | undefined;
  readonly queue: WebviewQueueState;
  readonly tabs: ConversationTabs;
  readonly residency: ResidencyPoller;
  readonly hiddenChatAlerts: HiddenChatAlerts;
  readonly opening: ForgeOpening;
  readonly jobsBridge: () => JobsPanelBridge | undefined;
  readonly handleMessage: (msg: WebviewToHost) => void;
  readonly post: (msg: HostToWebview) => void;
  readonly setView: (view: vscode.WebviewView | undefined) => void;
  readonly getView: () => vscode.WebviewView | undefined;
  /** Runs when the panel's own view is disposed, while it is still the current view. */
  readonly onViewDisposed: (() => void) | undefined;
}

/** Wires a resolved view's options, html and listeners; called once per panel resolve. */
export function wireSidebarView(
  webviewView: vscode.WebviewView,
  deps: SidebarViewWireContext,
): void {
  deps.setView(webviewView);
  deps.queue.viewResolved();
  deps.tabs.refreshRetention();
  webviewView.webview.options = {
    enableScripts: true,
    localResourceRoots: webviewResourceRoots(deps.extensionUri, deps.attachmentRoot),
  };
  webviewView.webview.html = buildWebviewHtml(deps.extensionUri, webviewView.webview);
  webviewView.webview.onDidReceiveMessage((raw: unknown) => {
    const message = parseWebviewMessage('sidebar', raw, webviewToHostSchema);
    if (message === undefined) return;
    deps.handleMessage(message);
  });
  watchActivityViewConfiguration(webviewView, (message) => deps.post(message));
  webviewView.onDidChangeVisibility(() => {
    deps.residency.sync(deps.getView()?.visible ?? false);
    deps.hiddenChatAlerts.seen();
    deps.opening.seen();
  });
  webviewView.onDidDispose(() => {
    if (deps.getView() === webviewView) {
      deps.setView(undefined);
      deps.onViewDisposed?.();
      deps.queue.viewDisposed();
      deps.tabs.refreshRetention();
      // The Jobs panel's view is gone: its store listener, watchers and pending publish go too.
      deps.jobsBridge()?.dispose();
    }
    deps.residency.stop();
  });
  deps.residency.sync(deps.getView()?.visible ?? false);
}
