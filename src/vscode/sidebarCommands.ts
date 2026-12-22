import * as vscode from 'vscode';
import type { IBackendPool } from '../backend/BackendPool';
import { NO_LOG_FOLLOWERS, showModelLog } from '../backend/showModelLog';
import { conversationModelName, resolveConversationModel } from '../chat/conversationModel';
import type { ForgeConfig } from '../config/types';
import type { SidebarProvider } from '../sidebar/SidebarProvider';
import { ModelManagerPanel } from '../sidebar/modelManager/ModelManagerPanel';
import { MonitorPanel, type MonitorPanelOptions } from '../monitor/MonitorPanel';
import type { ControlStats } from '../backend/controlStats';
import { errorMessage } from '../util/describeError';
import { logDetachedRejection } from '../util/detachedPromise';
import { AgentBoardPanel, agentBoardStoreFor } from '../agentMesh/board/AgentBoardPanel';
import { watchAgentBoardForNewThreads } from '../agentMesh/board/agentBoardAutoOpen';
import { makeAskAgentRuntime } from '../agentMesh/links/askAgentRuntime';
import { windowWorkspaceRoot } from '../util/WorkspacePaths';

/** SidebarCommandStats — the control-stats reads and the active-turn model
 *  map that back the Monitor picker's per-model stats.
 *
 * @public Exported for the DepsBagSize guard, which counts exported bags.
 */
export interface SidebarCommandStatsDeps {
  getStats: () => ControlStats;
  getFreshStats: () => ControlStats;
  getActiveTurnModels?: (() => ReadonlyMap<string, string>) | undefined;
}

export interface SidebarCommandDeps extends SidebarCommandStatsDeps {
  pool: IBackendPool;
  sidebar: SidebarProvider;
  getConfig: () => ForgeConfig;
  getConfigPath: () => string;
  getSecret: (name: string) => Promise<string | undefined>;
}

/** Report `run()`'s outcome to the user either way — a failed Keep/Undo that
 *  only reached the log would leave the user believing their files changed. */
async function reportOutcome(run: () => Promise<string>): Promise<void> {
  try {
    void vscode.window.showInformationMessage(await run());
  } catch (err) {
    void vscode.window.showErrorMessage(`Forge: ${errorMessage(err)}`);
  }
}

/**
 * The sidebar-facing commands: revealing the view, the Model Manager panel,
 * the backend console, and the per-turn Keep/Undo pair. Split out of
 * `extension.ts` so activation stays a wiring file. See docs/OWNERS.md.
 */
export function registerSidebarCommands(
  context: vscode.ExtensionContext,
  deps: SidebarCommandDeps,
): void {
  const monitorOptions = (): MonitorPanelOptions => ({
    extensionUri: context.extensionUri,
    pool: deps.pool,
    getConfig: deps.getConfig,
    getStats: deps.getStats,
    getFreshStats: deps.getFreshStats,
    getSecret: deps.getSecret,
    getActiveTurnModels: deps.getActiveTurnModels,
  });

  const agentBoardOptions = () => ({
    extensionUri: context.extensionUri,
    workspaceRoot: windowWorkspaceRoot(),
    getConfig: deps.getConfig,
    getFacade: () => deps.sidebar.getHostFacade(),
    sidebar: deps.sidebar,
    // Lets a board post addressed to a CLI agent session wake it, live or headless.
    askRuntime: makeAskAgentRuntime({ getConfig: deps.getConfig }),
  });

  context.subscriptions.push(
    vscode.commands.registerCommand('forge.openSidebar', () => {
      void vscode.commands.executeCommand('workbench.view.extension.forge-sidebar');
    }),

    vscode.commands.registerCommand('forge.modelManager', () => {
      const panel = ModelManagerPanel.createOrShow(
        context.extensionUri,
        deps.pool,
        deps.getConfig,
        deps.getConfigPath,
      );
      panel.refresh();
    }),

    vscode.commands.registerCommand('forge.agentBoard', () => {
      AgentBoardPanel.createOrShow(agentBoardOptions(), context).refresh();
    }),

    vscode.commands.registerCommand('forge.openMonitor', () => {
      MonitorPanel.createOrShow(context, monitorOptions());
    }),

    vscode.commands.registerCommand('forge.showBackendConsole', () => {
      // The same resolver `/logs` uses, for the chat the sidebar is showing: the
      // palette and the sidebar must not answer about different models.
      const conversation = deps.sidebar.activeConversation();
      const config = deps.getConfig();
      const outcome = showModelLog({
        entry: resolveConversationModel(config, conversation.id, (id) =>
          id === conversation.id ? conversation : undefined,
        ),
        modelName: conversationModelName(config, conversation),
        followers: deps.sidebar.modelLogFollowers ?? NO_LOG_FOLLOWERS,
        pool: deps.pool,
      });
      if (outcome.kind !== 'none') return;
      // The status bar's `starting` and `error` states also run this command, and
      // the server they are complaining about is not the asking chat's model: a
      // chat on a cloud model used to reach the errored llama-server's console
      // here. So when the chat's own model has no log, the last resort stays the
      // console of whichever server the pool last touched, and only a window with
      // no console at all gets the message.
      if (!deps.pool.showConsole()) void vscode.window.showInformationMessage(outcome.reason);
    }),

    vscode.commands.registerCommand('forge.undo', () =>
      reportOutcome(async () => {
        const restored = await deps.sidebar.undo();
        return `Forge: undid last turn, restored ${restored.length} file(s)`;
      }),
    ),

    vscode.commands.registerCommand('forge.keep', () =>
      reportOutcome(async () => {
        await deps.sidebar.keep();
        return 'Forge: changes kept';
      }),
    ),

    vscode.commands.registerCommand('forge.newChat', () => {
      logDetachedRejection(deps.sidebar.newConversation(), 'open a new chat');
    }),

    // Dictation toggle (SIDEBAR_VOICE_INPUT_PLAN.md, Claude LOW-3): ALWAYS toggles
    // for the visible conversation, whatever the mode. VS Code keybindings have no
    // key-up event, so HOLD cannot be bound to a key; tap can.
    vscode.commands.registerCommand('forge.toggleDictation', () => {
      deps.sidebar.toggleDictation();
    }),
  );

  // The Monitor shows itself once per window, the first time this window brings
  // a model server up or starts a chat turn on any model, cloud included — the
  // owner should see the panel exactly when there is something to read on it.
  // A CLI agent (Codex, Claude) has no readings, so it does not count. Closing
  // the panel is an answer, so it never comes back.
  let autoOpened = false;
  deps.pool.setModelServerReadyListener?.((modelName) => {
    const config = deps.getConfig();
    if (autoOpened || config.monitor?.auto_open === false) return;
    if (config.models.find((model) => model.name === modelName)?.provider === 'cli') return;
    autoOpened = true;
    MonitorPanel.createOrShow(context, monitorOptions(), { background: true });
  });
  context.subscriptions.push({
    dispose: () => deps.pool.setModelServerReadyListener?.(undefined),
  });

  // An agent starting a thread on this repository's board opens the board, so
  // the owner sees the discussion arrive without running the command.
  context.subscriptions.push(
    watchAgentBoardForNewThreads({
      store: agentBoardStoreFor(windowWorkspaceRoot()),
      enabled: () => {
        const bus = deps.getConfig().agent_bus;
        return bus?.enabled === true && bus.board_auto_open !== false;
      },
      open: () =>
        AgentBoardPanel.createOrShow(agentBoardOptions(), context, { background: true }).refresh(),
    }),
  );
}
