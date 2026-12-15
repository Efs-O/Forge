import * as vscode from 'vscode';
import type { ForgeConfig } from '../config/types';
import type { IBackendPool } from '../backend/BackendPool';
import type { ControlStats } from '../backend/controlStats';
import { createMonitorPollers, type MonitorPollers } from './monitorPollers';
import { buildMonitorHtml } from './monitorHtml';
import type { MonitorHostToPanel, MonitorLayoutState } from './monitorTypes';
import { monitorPanelToHostSchema } from './monitorMessagesSchema';
import { parseWebviewMessage } from '../util/webviewMessageBoundary';

/** The plan's globalState keys (2026-12-15-monitor-fixes-and-nan.md § F3): the
 *  layout outlives closing the panel and a window reload. */
const LAYOUT_CARD_ORDER_KEY = 'monitor.cardOrder';
const LAYOUT_HIDDEN_CARDS_KEY = 'monitor.hiddenCards';
const LAYOUT_GPU_KEY = 'monitor.gpu';

export interface MonitorPanelOptions {
  extensionUri: vscode.Uri;
  pool: IBackendPool;
  getConfig: () => ForgeConfig;
  getStats: () => ControlStats;
  getSecret: (name: string) => Promise<string | undefined>;
}

export class MonitorPanel implements vscode.Disposable {
  static current: MonitorPanel | undefined;
  private readonly panel: vscode.WebviewPanel;
  private readonly pollers: MonitorPollers;
  private disposed = false;

  private constructor(
    options: MonitorPanelOptions,
    background: boolean,
    private readonly context: vscode.ExtensionContext,
  ) {
    this.panel = vscode.window.createWebviewPanel(
      'forge.monitor',
      'Forge: Monitor',
      // An auto-opened panel must not steal the keyboard from the editor, so it
      // opens in the background; an opened-by-hand panel takes focus as before.
      background
        ? { viewColumn: vscode.ViewColumn.Active, preserveFocus: true }
        : vscode.ViewColumn.Active,
      {
        enableScripts: true,
        retainContextWhenHidden: false,
        localResourceRoots: [vscode.Uri.joinPath(options.extensionUri, 'dist', 'webview')],
      },
    );
    this.panel.webview.html = buildMonitorHtml(options.extensionUri, this.panel.webview);
    this.pollers = createMonitorPollers({
      ...options,
      post: (metrics) => this.post({ type: 'monitorMetrics', metrics }),
    });
    this.panel.webview.onDidReceiveMessage((raw: unknown) => {
      const message = parseWebviewMessage('monitor', raw, monitorPanelToHostSchema);
      if (message === undefined) return;
      if (message.type === 'ready') {
        // F3: a fresh page has none of the layout — the host hands the stored
        // layout back on ready, then starts the pollers as before.
        this.post({ type: 'monitorLayout', layout: this.storedLayout() });
        if (this.panel.visible) this.pollers.start();
      } else if (message.type === 'monitorClear') {
        this.pollers.clear();
      } else if (message.type === 'monitorLayout') {
        this.storeLayout(message.layout);
      }
    });
    this.panel.onDidChangeViewState(({ webviewPanel }) => {
      if (webviewPanel.visible) this.pollers.start();
      else this.pollers.stop();
    });
    this.panel.onDidDispose(() => this.dispose());
  }

  static createOrShow(
    context: vscode.ExtensionContext,
    options: MonitorPanelOptions,
    show?: { background?: boolean },
  ): MonitorPanel {
    if (MonitorPanel.current) {
      // A background open never brings an existing panel forward: the owner may
      // have moved it away or hidden it on purpose.
      if (!show?.background) MonitorPanel.current.panel.reveal();
      return MonitorPanel.current;
    }
    const instance = new MonitorPanel(options, show?.background === true, context);
    MonitorPanel.current = instance;
    context.subscriptions.push(instance);
    return instance;
  }

  /**
   * Where the Monitor sits, when one is open: its column (unset before the
   * first layout), and whether it is on screen. Read-only, for surfaces that
   * must not open on top of it — a hidden Monitor costs nothing, a covered one
   * stops polling and drops its context.
   */
  static placement(): { viewColumn: vscode.ViewColumn | undefined; visible: boolean } | undefined {
    const current = MonitorPanel.current;
    if (!current) return undefined;
    return { viewColumn: current.panel.viewColumn, visible: current.panel.visible };
  }

  private post(message: MonitorHostToPanel): void {
    void this.panel.webview.postMessage(message);
  }

  /** The layout as stored (F3): what a fresh page gets on `ready`. */
  private storedLayout(): MonitorLayoutState {
    const state = this.context.globalState;
    return {
      cardOrder: state.get<string[]>(LAYOUT_CARD_ORDER_KEY) ?? null,
      hiddenCards: state.get<string[]>(LAYOUT_HIDDEN_CARDS_KEY) ?? null,
      gpu: state.get<string>(LAYOUT_GPU_KEY) ?? null,
    };
  }

  /** Write the page's layout back (F3). A null key clears it, as Reset layout does. */
  private storeLayout(layout: MonitorLayoutState): void {
    void this.context.globalState.update(LAYOUT_CARD_ORDER_KEY, layout.cardOrder ?? undefined);
    void this.context.globalState.update(LAYOUT_HIDDEN_CARDS_KEY, layout.hiddenCards ?? undefined);
    void this.context.globalState.update(LAYOUT_GPU_KEY, layout.gpu ?? undefined);
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.pollers.dispose();
    if (MonitorPanel.current === this) MonitorPanel.current = undefined;
    this.panel.dispose();
  }
}
