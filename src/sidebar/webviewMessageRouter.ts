/**
 * Routes one webview message to the host action it names.
 *
 * Split out of `SidebarProvider`, which now only supplies the actions. Keeping
 * the switch here means the provider is not also the transport: every case is a
 * one-line hand-off, and the discriminated union in `messageBridge` stays the
 * single description of what the webview can ask for.
 */

import type {
  ForgeSlashCommandId,
  HostToWebview,
  HistoryPanelSize,
  SessionSearchQueryMsg,
  WebviewDiagnosticMsg,
  WebviewToHost,
} from './messageBridge';
import type { AttachmentData, LoadOlderRowsMsg } from './messageBridge';
import type { StructuredAnswer } from '../util/questionAnswers';
import {
  buildApprovalRequestMessage,
  type ToolApprovalRequestEvent,
} from './approval/ToolApprovalService';
import { buildQuestionMessage } from './sidebarPayloads';
import type { UserQuestionRequestEvent } from './UserQuestionService';

export interface WebviewActions {
  post: (msg: HostToWebview) => void;
  postModels: () => void;
  postSessionSync: () => void;
  postActivityView: () => string | undefined;
  postTokenBudget: () => void;
  postWorkspaceInfo: () => void;
  isBackendReady: () => boolean;
  /** Every chat this window can reach, with its own Clanker state — a reloaded
   *  webview has no flags, and Clanker is armed one chat at a time.
   */
  getClankerStates: () => Array<{ conversationId: string; enabled: boolean }>;
  getRemoteStatus: () => { transports: string[]; paired: boolean };
  pendingQuestions: () => UserQuestionRequestEvent[];
  pendingApproval: () => ToolApprovalRequestEvent | undefined;
  send: (
    text: string,
    attachments?: AttachmentData[],
    conversationId?: string,
    tellId?: string,
    createdAt?: number,
    ownerAuthored?: true,
  ) => void;
  /** False when the tell had already reached the running turn. */
  cancelTell: (conversationId: string, tellId: string) => boolean;
  /** False when the tell had already reached the running turn. */
  sendQueuedNow: (conversationId: string, tellId?: string) => boolean;
  cancel: () => void;
  /** Dictation (SIDEBAR_VOICE_INPUT_PLAN.md): start/stop the visible conversation's recording. */
  voiceStart: (conversationId: string) => void;
  voiceStop: (conversationId: string) => void;
  switchModel: (name: string | null) => Promise<void>;
  undo: () => Promise<string[]>;
  keep: () => Promise<void>;
  reviewCheckpoint: () => Promise<void>;
  newConversation: () => void;
  switchConversation: (id: string) => void;
  closeConversation: (id: string) => void;
  restoreConversation: (id: string) => void;
  deleteConversation: (id: string) => void;
  renameConversation: (id: string, title: string) => void;
  resetApprovals: (conversationId: string) => void;
  runSlashCommand: (
    id: ForgeSlashCommandId,
    agent?: { agentKind?: string; sessionId?: string; approvalAction?: 'reset' | 'invalid' },
  ) => void;
  openFile: (path: string, line?: number, beside?: boolean) => Promise<void>;
  openAttachment: (relativePath: string) => Promise<void>;
  resolveConfirmation: (
    id: string,
    decision: import('./approval/approvalMessages').ApprovalDecision,
    source: import('./approval/approvalMessages').ApprovalAnswerSource,
  ) => void;
  answerQuestion: (id: string, answer: StructuredAnswer) => void;
  skipQuestion: (id: string) => void;
  recordWebviewDiagnostic: (message: WebviewDiagnosticMsg) => void;
  queuedConversationIds: (ids: string[]) => void;
  draftBearingConversationIds: (ids: string[]) => void;
  setConversationKeepOpen: (id: string, keepOpen: boolean) => void;
  /** The sessions panel's Jobs section opened, carrying its panel generation. */
  jobsPanelOpened: (panelId: number) => void;
  jobsPanelClosed: (panelId: number) => void;
  /** A job row was clicked; the host navigates and answers with `jobOpened`. */
  openJob: (panelId: number, id: string) => void;
  /**
   * The search box changed on a chat tab: the host walks the saved transcripts
   * and publishes what it reaches. The message is validated inside the bridge,
   * keeping this switch a one-line hand-off like every other case.
   */
  sessionSearchQuery: (query: SessionSearchQueryMsg) => void;
  /**
   * The panel closed. `jobsPanelClosed` is the panel's close, not the Jobs
   * tab's, so it releases the content-search scan as well as the store push —
   * otherwise a scan started a moment before the close would keep reading
   * hundreds of archived chats for a panel nobody is looking at.
   */
  sessionSearchClosed: (panelId: number) => void;
  /** The panel was dragged, keyed or reset: remember the size, or forget it. */
  historyPanelSize: (size: HistoryPanelSize | null) => void;
  /** An empty chat is on screen: play the day's opening if it is due. */
  openingReady: () => void;
  /** The panel asks for one page of rows older than the tail it holds. */
  loadOlderRows: (msg: LoadOlderRowsMsg) => void;
  /**
   * The screen size the webview reported on its mount: the browser tools size
   * the viewport from it and report it. Absent on older webviews, which the
   * router simply does not pass on.
   */
  setBrowserScreen: (screen: { width: number; height: number }) => void;
}

function handleWebviewReady(actions: WebviewActions, msg: WebviewToHost): void {
  actions.postModels();
  const activityViewNotice = actions.postActivityView();
  actions.postSessionSync();
  if (activityViewNotice) actions.post({ type: 'notice', message: activityViewNotice });
  // Without this the bar reads 0 until the next turn completes, and the
  // context warning cannot fire on the first turn after a window reload.
  actions.postTokenBudget();
  // Which root the tools will aim at, before the first turn rather than after.
  actions.postWorkspaceInfo();
  if (actions.isBackendReady()) actions.post({ type: 'ready' });
  // Every open chat's own state, off included: a reloaded webview starts with no
  // flags, and posting only the armed ones would leave a chat that was armed
  // before the reload showing armed after it, with nothing to clear it.
  for (const state of actions.getClankerStates()) {
    actions.post({ type: 'clankerChanged', ...state });
  }
  // The chip is host state the webview cannot derive. Without this a reload
  // shows no chip until the next transport or pairing change, which on a
  // stable setup is never.
  actions.post({ type: 'remoteStatus', ...actions.getRemoteStatus() });
  // A reloaded webview starts empty while the agent still waits on these;
  // without the re-post the turn hangs on a card nobody can see.
  for (const question of actions.pendingQuestions()) {
    actions.post(buildQuestionMessage(question));
  }
  const approval = actions.pendingApproval();
  if (approval) actions.post(buildApprovalRequestMessage(approval));
  // Only when the webview reported one: an older webview sends none, and the
  // browser tools then keep answering "screen size unknown" until one does.
  if (msg.type === 'webviewReady' && msg.screen !== undefined) {
    actions.setBrowserScreen(msg.screen);
  }
}

function routeLifecycleAndPanelMessage(actions: WebviewActions, msg: WebviewToHost): boolean {
  switch (msg.type) {
    case 'webviewReady':
      handleWebviewReady(actions, msg);
      return true;
    case 'queuedConversationIds':
      actions.queuedConversationIds(msg.ids);
      return true;
    case 'draftBearingConversationIds':
      actions.draftBearingConversationIds(msg.ids);
      return true;
    case 'setConversationKeepOpen':
      actions.setConversationKeepOpen(msg.id, msg.keepOpen);
      return true;
    case 'webviewDiagnostic':
      actions.recordWebviewDiagnostic(msg);
      return true;
    case 'jobsPanelOpened':
      actions.jobsPanelOpened(msg.panelId);
      return true;
    case 'jobsPanelClosed':
      actions.jobsPanelClosed(msg.panelId);
      actions.sessionSearchClosed(msg.panelId);
      return true;
    case 'sessionSearchQuery':
      actions.sessionSearchQuery(msg);
      return true;
    case 'openJob':
      // The bridge reports its own failures to the panel that clicked, so a
      // deleted job or a refused discuss leaves the panel open with the reason.
      actions.openJob(msg.panelId, msg.id);
      return true;
    case 'historyPanelSize':
      // One message per resize, not one per pointer move: the webview sends at
      // the end of a drag, on a grip key press, or on a reset.
      actions.historyPanelSize(msg.size);
      return true;
    case 'openingReady':
      actions.openingReady();
      return true;
    case 'loadOlderRows':
      actions.loadOlderRows(msg);
      return true;
    default:
      return false;
  }
}

function routeTurnAndToolMessage(
  actions: WebviewActions,
  msg: WebviewToHost,
  reportError: (err: Error) => void,
): boolean {
  switch (msg.type) {
    case 'send':
      actions.send(msg.text, msg.attachments, msg.conversationId, msg.tellId, msg.createdAt, true);
      return true;
    case 'cancelTell':
      if (!actions.cancelTell(msg.conversationId, msg.tellId)) {
        actions.post({
          type: 'error',
          message: 'Forge: that message had already reached the running turn.',
        });
      }
      return true;
    case 'sendQueuedNow':
      if (!actions.sendQueuedNow(msg.conversationId, msg.tellId)) {
        actions.post({
          type: 'error',
          message: 'Forge: that message had already reached the running turn.',
        });
      }
      return true;
    case 'cancel':
      actions.cancel();
      return true;
    case 'voiceStart':
      actions.voiceStart(msg.conversationId);
      return true;
    case 'voiceStop':
      actions.voiceStop(msg.conversationId);
      return true;
    case 'switchModel':
      void actions.switchModel(msg.name).catch(reportError);
      return true;
    case 'undo':
      void actions
        .undo()
        .then((restored) =>
          actions.post({
            type: 'token',
            text: `\n\n> ↩ Undid last turn — restored ${restored.length} file(s).\n\n`,
          }),
        )
        .catch(reportError);
      return true;
    case 'keep':
      void actions.keep().catch(reportError);
      return true;
    case 'reviewCheckpoint':
      void actions.reviewCheckpoint().catch(reportError);
      return true;
    case 'confirmResponse':
      actions.resolveConfirmation(msg.id, msg.decision, 'webview');
      return true;
    case 'questionResponse':
      if (msg.kind === 'answer') actions.answerQuestion(msg.id, msg.answer);
      else actions.skipQuestion(msg.id);
      return true;
    case 'openFile':
      void actions
        .openFile(msg.path, msg.line, msg.beside)
        .catch((err: Error) =>
          actions.post({ type: 'error', message: `Could not open ${msg.path}: ${err.message}` }),
        );
      return true;
    case 'openAttachment':
      void actions
        .openAttachment(msg.relativePath)
        .catch((err: Error) =>
          actions.post({ type: 'error', message: `Could not open attachment: ${err.message}` }),
        );
      return true;
    default:
      return false;
  }
}

function routeConversationAndSlashMessage(actions: WebviewActions, msg: WebviewToHost): void {
  switch (msg.type) {
    case 'newChat':
    case 'newConversation':
      actions.newConversation();
      break;
    case 'switchConversation':
      actions.switchConversation(msg.id);
      break;
    case 'closeConversation':
      actions.closeConversation(msg.id);
      break;
    case 'restoreConversation':
      actions.restoreConversation(msg.id);
      break;
    case 'deleteConversation':
      actions.deleteConversation(msg.id);
      break;
    case 'renameConversation':
      actions.renameConversation(msg.id, msg.title);
      break;
    case 'resetApprovals':
      actions.resetApprovals(msg.conversationId);
      break;
    case 'runSlashCommand':
      actions.runSlashCommand(msg.commandId, msg);
      break;
  }
}

export function routeWebviewMessage(actions: WebviewActions, msg: WebviewToHost): void {
  const reportError = (err: Error): void => actions.post({ type: 'error', message: err.message });
  if (routeLifecycleAndPanelMessage(actions, msg)) return;
  if (routeTurnAndToolMessage(actions, msg, reportError)) return;
  routeConversationAndSlashMessage(actions, msg);
}
