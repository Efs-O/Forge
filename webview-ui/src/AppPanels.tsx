import React from 'react';
import type { JobPanelMeta } from '../../src/sidebar/messageBridge';
import type { State } from './reducer';
import { selectClankerActive, selectCheckpointPending, selectCheckpointStats } from './reducer';
import { StreamingStatus } from './components/StreamingStatus';
import { CheckpointBar } from './components/CheckpointBar';
import { InputRow } from './components/InputRow';
import { SLASH_COMMANDS } from './slashCommands';
import {
  reportDraftBearingConversationIds,
  setConversationKeepOpen,
} from './sessionRetentionMessages';
import { ChatHeader, ChatHeaderControls } from './components/ChatHeader';
import type { TokenBudgetProps } from './components/TokenBudget';
import { HistoryList } from './components/HistoryList';
import { ConfirmationDialog } from './components/ConfirmationDialog';
import { QuestionDialog } from './components/QuestionDialog';
import { selectVisibleQuestion, useAgentDialogs, type QuestionDraft } from './useAgentDialogs';
import { useNextSuggestion } from './components/useNextSuggestion';
import { Header, type WorkspaceInfo } from './components/Header';
import { TranscriptPanes } from './components/TranscriptPanes';
import { WorkspaceUrisProvider } from './workspaceRootUri';

interface SessionPanelProps {
  state: State;
  queuedIds: ReadonlySet<string>;
  waitingIds: ReadonlySet<string>;
  historyExpanded: boolean;
  jobs: JobPanelMeta[];
  jobsLoaded: boolean;
  panelId: number;
  collapseHistory: () => void;
  onRestore: NonNullable<React.ComponentProps<typeof HistoryList>['onRestore']>;
  onDelete: NonNullable<React.ComponentProps<typeof HistoryList>['onDelete']>;
  onRename: NonNullable<React.ComponentProps<typeof HistoryList>['onRename']>;
  onResetApprovals: NonNullable<React.ComponentProps<typeof HistoryList>['onResetApprovals']>;
  onClose: NonNullable<React.ComponentProps<typeof HistoryList>['onClose']>;
  onSwitchOpen: NonNullable<React.ComponentProps<typeof HistoryList>['onSwitchOpen']>;
  onOpenJob: (id: string) => void;
}

function SessionPanel({
  state,
  queuedIds,
  waitingIds,
  historyExpanded,
  jobs,
  jobsLoaded,
  panelId,
  collapseHistory,
  onRestore,
  onDelete,
  onRename,
  onResetApprovals,
  onClose,
  onSwitchOpen,
  onOpenJob,
}: SessionPanelProps): React.ReactElement {
  const activeTab = state.tabs.find((tab) => tab.id === state.activeConversationId);
  return (
    <aside id="chats-panel" aria-label="Forge sessions">
      {!state.sessionHydrated && (
        <span id="chats-loading" role="status">
          Loading…
        </span>
      )}
      {state.sessionHydrated && (
        <>
          <ChatHeader
            key={state.activeConversationId}
            title={activeTab?.title ?? 'Chat'}
            workFolder={activeTab?.workFolder}
            onRename={
              state.activeConversationId
                ? (title) => onRename(state.activeConversationId, title)
                : undefined
            }
          />
          <HistoryList
            items={state.history}
            archived={state.archived}
            openItems={[...state.tabs].sort((a, b) => b.updatedAt - a.updatedAt)}
            activeId={state.activeConversationId}
            streamingIds={state.streamingIds}
            queuedIds={queuedIds}
            waitingIds={waitingIds}
            expanded={historyExpanded}
            onDismiss={collapseHistory}
            onRestore={onRestore}
            onDelete={onDelete}
            onRename={onRename}
            onResetApprovals={onResetApprovals}
            onClose={onClose}
            onSetKeepOpen={setConversationKeepOpen}
            onSwitchOpen={onSwitchOpen}
            jobs={jobs}
            jobsLoaded={jobsLoaded}
            panelId={panelId}
            onOpenJob={onOpenJob}
          />
        </>
      )}
    </aside>
  );
}

interface ComposerDockProps {
  state: State;
  streaming: boolean;
  activeModelIsLocal: boolean;
  uiBusy: boolean;
  openConversationIds: ReadonlySet<string>;
  visibleQuestion: ReturnType<typeof selectVisibleQuestion>;
  dialogs: ReturnType<typeof useAgentDialogs>;
  nextPrompt: ReturnType<typeof useNextSuggestion>;
  prefillText: string | null;
  handleComposerSend: React.ComponentProps<typeof InputRow>['onSend'];
  handleCancel: React.ComponentProps<typeof InputRow>['onCancel'];
  handleRunSlashCommand: React.ComponentProps<typeof InputRow>['onRunSlashCommand'];
  handlePrefillConsumed: React.ComponentProps<typeof InputRow>['onPrefillConsumed'];
  handleModelChange: React.ComponentProps<typeof InputRow>['onModelChange'];
  /** The context budget for the composer's lane; undefined renders no bar. */
  budget?: TokenBudgetProps | undefined;
}

function ComposerDock({
  state,
  streaming,
  activeModelIsLocal,
  uiBusy,
  openConversationIds,
  visibleQuestion,
  dialogs,
  nextPrompt,
  prefillText,
  handleComposerSend,
  handleCancel,
  handleRunSlashCommand,
  handlePrefillConsumed,
  handleModelChange,
  budget,
}: ComposerDockProps): React.ReactElement {
  return (
    <>
      <StreamingStatus
        streaming={streaming}
        local={activeModelIsLocal}
        clanker={selectClankerActive(state)}
        waiting={Boolean(visibleQuestion || dialogs.confirmRequest)}
      />
      <CheckpointBar
        visible={selectCheckpointPending(state)}
        stats={selectCheckpointStats(state)}
      />
      <div id="composer-area">
        <div className="composer-slot" hidden={Boolean(visibleQuestion || dialogs.confirmRequest)}>
          <InputRow
            onSend={handleComposerSend}
            onCancel={handleCancel}
            streaming={streaming}
            backendReady={state.backendReady}
            slashCommands={SLASH_COMMANDS}
            onRunSlashCommand={handleRunSlashCommand}
            prefillText={prefillText}
            onPrefillConsumed={handlePrefillConsumed}
            clankerMode={selectClankerActive(state)}
            models={state.models}
            activeModel={state.activeModel}
            onModelChange={handleModelChange}
            modelPickerDisabled={uiBusy}
            remote={state.remote}
            activeConversationId={state.activeConversationId}
            retentionReady={state.sessionHydrated}
            openConversationIds={openConversationIds}
            onDraftBearingConversationIds={reportDraftBearingConversationIds}
            voiceEnabled={state.voiceEnabled}
            voiceMode={state.voiceMode}
            voiceState={state.voiceStateById.get(state.activeConversationId)}
            budget={budget}
            {...nextPrompt}
          />
        </div>
        {dialogs.confirmRequest ? (
          <ConfirmationDialog
            toolName={dialogs.confirmRequest.toolName}
            detail={dialogs.confirmRequest.detail}
            cardReason={dialogs.confirmRequest.cardReason}
            isDangerous={dialogs.confirmRequest.isDangerous}
            allowForChat={dialogs.confirmRequest.allowForChat}
            alwaysInProject={dialogs.confirmRequest.alwaysInProject}
            onApprove={dialogs.approveConfirm}
            onAllowForChat={dialogs.allowConfirmForChat}
            onAlwaysInProject={dialogs.alwaysConfirmInProject}
            onDeny={dialogs.denyConfirm}
          />
        ) : visibleQuestion ? (
          <QuestionDialog
            key={visibleQuestion.id}
            question={visibleQuestion}
            draft={requiredQuestionDraft(dialogs.drafts, visibleQuestion.id)}
            autoFocus={visibleQuestion.focusOnOpen}
            onDraftChange={(draft) => dialogs.updateQuestionDraft(visibleQuestion.id, draft)}
            onAnswer={(answer) => dialogs.answerQuestion(visibleQuestion.id, answer)}
            onSkip={() => dialogs.skipQuestion(visibleQuestion.id)}
          />
        ) : null}
      </div>
    </>
  );
}

function requiredQuestionDraft(
  drafts: ReadonlyMap<string, QuestionDraft>,
  id: string,
): QuestionDraft {
  const draft = drafts.get(id);
  if (draft === undefined) throw new Error(`Missing draft for question ${id}`);
  return draft;
}

interface AppViewProps {
  state: State;
  tokenUsed: number;
  tokenMax: number;
  compactAt: number | undefined;
  workspace: (WorkspaceInfo & { screenshotsUri?: string }) | undefined;
  queuedIds: ReadonlySet<string>;
  waitingIds: ReadonlySet<string>;
  historyExpanded: boolean;
  jobs: JobPanelMeta[];
  jobsLoaded: boolean;
  panelId: number;
  collapseHistory: () => void;
  handleRestoreFromPanel: NonNullable<React.ComponentProps<typeof HistoryList>['onRestore']>;
  handleDeleteConversation: NonNullable<React.ComponentProps<typeof HistoryList>['onDelete']>;
  handleRenameConversation: NonNullable<React.ComponentProps<typeof HistoryList>['onRename']>;
  handleResetApprovals: NonNullable<React.ComponentProps<typeof HistoryList>['onResetApprovals']>;
  handleCloseTab: NonNullable<React.ComponentProps<typeof HistoryList>['onClose']>;
  handleSwitchFromPanel: NonNullable<React.ComponentProps<typeof HistoryList>['onSwitchOpen']>;
  handleUnlinkAgent: React.ComponentProps<typeof ChatHeaderControls>['onUnlinkAgent'];
  handleNewConversation: React.ComponentProps<typeof ChatHeaderControls>['onNew'];
  handleOpenJob: (id: string) => void;
  queuedPrompts: React.ComponentProps<typeof TranscriptPanes>['queuedPrompts'];
  cancelQueuedPrompt: React.ComponentProps<typeof TranscriptPanes>['onCancelQueuedPrompt'];
  sendQueuedPromptNow: React.ComponentProps<typeof TranscriptPanes>['onSendQueuedPromptNow'];
  requestOlderRows: React.ComponentProps<typeof TranscriptPanes>['requestOlderRows'];
  resumedIds: React.ComponentProps<typeof TranscriptPanes>['resumedIds'];
  emptyState: React.ReactElement;
  streaming: boolean;
  activeModelIsLocal: boolean;
  uiBusy: boolean;
  openConversationIds: ReadonlySet<string>;
  visibleQuestion: ReturnType<typeof selectVisibleQuestion>;
  dialogs: ReturnType<typeof useAgentDialogs>;
  nextPrompt: ReturnType<typeof useNextSuggestion>;
  prefillText: string | null;
  handleComposerSend: React.ComponentProps<typeof InputRow>['onSend'];
  handleCancel: React.ComponentProps<typeof InputRow>['onCancel'];
  handleRunSlashCommand: React.ComponentProps<typeof InputRow>['onRunSlashCommand'];
  handlePrefillConsumed: React.ComponentProps<typeof InputRow>['onPrefillConsumed'];
  handleModelChange: React.ComponentProps<typeof InputRow>['onModelChange'];
  setHistoryExpanded: React.Dispatch<React.SetStateAction<boolean>>;
}

export function AppView(props: AppViewProps): React.ReactElement {
  const { state } = props;
  // The top-bar controls belong to the active tab, the same lookup SessionPanel
  // does for the title row. Nothing before the session is hydrated.
  const activeTab = state.tabs.find((tab) => tab.id === state.activeConversationId);
  return (
    <WorkspaceUrisProvider
      rootUri={props.workspace?.rootUri}
      screenshotsUri={props.workspace?.screenshotsUri}
    >
      <div id="forge-root">
        <Header
          workspace={props.workspace}
          controls={
            state.sessionHydrated ? (
              <ChatHeaderControls
                historyExpanded={props.historyExpanded}
                onToggleHistory={() => props.setHistoryExpanded((expanded) => !expanded)}
                onNew={props.handleNewConversation}
                agentLinks={activeTab?.agentLinks}
                onUnlinkAgent={props.handleUnlinkAgent}
                messagedChats={activeTab?.messagedChats}
                onOpenChat={props.handleSwitchFromPanel}
              />
            ) : undefined
          }
        />
        <div id="forge-chat-card">
          <SessionPanel
            state={state}
            queuedIds={props.queuedIds}
            waitingIds={props.waitingIds}
            historyExpanded={props.historyExpanded}
            jobs={props.jobs}
            jobsLoaded={props.jobsLoaded}
            panelId={props.panelId}
            collapseHistory={props.collapseHistory}
            onRestore={props.handleRestoreFromPanel}
            onDelete={props.handleDeleteConversation}
            onRename={props.handleRenameConversation}
            onResetApprovals={props.handleResetApprovals}
            onClose={props.handleCloseTab}
            onSwitchOpen={props.handleSwitchFromPanel}
            onOpenJob={props.handleOpenJob}
          />
          <TranscriptPanes
            state={state}
            queuedPrompts={props.queuedPrompts}
            onCancelQueuedPrompt={props.cancelQueuedPrompt}
            onSendQueuedPromptNow={props.sendQueuedPromptNow}
            requestOlderRows={props.requestOlderRows}
            resumedIds={props.resumedIds}
            emptyState={props.emptyState}
          />
          <ComposerDock
            state={state}
            streaming={props.streaming}
            activeModelIsLocal={props.activeModelIsLocal}
            uiBusy={props.uiBusy}
            openConversationIds={props.openConversationIds}
            visibleQuestion={props.visibleQuestion}
            dialogs={props.dialogs}
            nextPrompt={props.nextPrompt}
            prefillText={props.prefillText}
            handleComposerSend={props.handleComposerSend}
            handleCancel={props.handleCancel}
            handleRunSlashCommand={props.handleRunSlashCommand}
            handlePrefillConsumed={props.handlePrefillConsumed}
            handleModelChange={props.handleModelChange}
            budget={{
              tokenUsed: props.tokenUsed,
              tokenMax: props.tokenMax,
              compactAt: props.compactAt,
            }}
          />
        </div>
      </div>
    </WorkspaceUrisProvider>
  );
}
