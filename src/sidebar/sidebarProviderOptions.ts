/**
 * Construction options for `SidebarProvider`, in their own module so the
 * provider and its wiring file share one type without importing each other.
 */
import type * as vscode from 'vscode';
import type { IBackendPool } from '../backend/BackendPool';
import type { ForgeConfig } from '../config/types';
import type { ModelLogFollowers } from '../backend/showModelLog';
import type { KeepUndoCodeLensProvider } from './KeepUndoCodeLens';
import type { DiffDecorations } from './DiffDecorations';
import type { SharedWhisperRunnerService } from '../voice/SharedWhisperRunner';
import type { TemplateEngine } from '../llm/TemplateEngine';
import type { ForgeInstructionsLoader } from '../llm/ForgeInstructionsLoader';
import type { CliSessionRegistry } from '../cliAgents/CliSessionRegistry';
import type { ChatAttachmentStore } from './ChatAttachmentStore';
import type { HistoryArchive } from './conversation/HistoryArchive';
import type { JobStore } from '../jobs/JobStore';
import type { CheckpointStack } from '../checkpoint/CheckpointStack';
import type { ToolRegistry } from '../tools/ToolRegistry';
import type { IndexManager } from '../search/IndexManager';
import type { UserQuestionService } from './UserQuestionService';
import type { UserNotificationService } from './UserNotificationService';
import type { SidebarProviderEvents } from './AgentLoop';

export interface SidebarProviderOptions {
  // ── Core required services ───────────────────────────────────────────────
  extensionUri: vscode.Uri;
  pool: IBackendPool;
  config: ForgeConfig;
  checkpoints: CheckpointStack;
  toolRegistry: ToolRegistry;
  indexManager: IndexManager;
  questions: UserQuestionService;
  notifications: UserNotificationService;
  workspaceState: vscode.Memento;
  codeLens: KeepUndoCodeLensProvider;
  diffDecorations: DiffDecorations;
  sharedWhisperRunner: SharedWhisperRunnerService;

  // ── Optional services & lifecycle hooks ──────────────────────────────────
  templateEngine?: TemplateEngine | undefined;
  events?: SidebarProviderEvents | undefined;
  forgeLoader?: ForgeInstructionsLoader | undefined;
  secrets?: vscode.SecretStorage | undefined;
  workspaceRoot?: string | undefined;
  getConfigPath?: (() => string) | undefined;
  cliSessions?: CliSessionRegistry | undefined;
  attachmentStore?: ChatAttachmentStore | undefined;
  historyArchive?: HistoryArchive | undefined;
  jobsStore?: JobStore | undefined;
  /** The store the history panel's saved size lives in; see `HistoryPanelSize.ts`. */
  globalState?: vscode.Memento | undefined;
  /** The registry following each configured `server_log` into its own output
   *  channel, handed to `/logs` through the slash handler. */
  modelLogFollowers?: ModelLogFollowers | undefined;
}
