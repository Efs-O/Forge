import React, { useEffect, useMemo, useReducer, useCallback, useRef, useState } from 'react';
import { splitModelProfile } from '../../src/config/ConfigResolver';
import type { HostToWebview, JobPanelMeta } from '../../src/sidebar/messageBridge';
import { vscode } from './vscode';
import { AppView } from './AppPanels';
import { OLDER_ROWS_PAGE } from './transcriptTailMerge';
import {
  reducer,
  initialState,
  type Action,
  type State,
  selectMessages,
  selectStreaming,
  selectGenerating,
} from './reducer';
export type { AppMessage } from './reducer';
import type { WorkspaceInfo } from './components/Header';
import { useNextSuggestion } from './components/useNextSuggestion';
import { selectVisibleQuestion, useAgentDialogs } from './useAgentDialogs';
import { EmptyState } from './components/EmptyState';
import { useResumedTabs } from './useResumedTabs';
import { useComposerSend } from './composerSend';
import { webviewDiagnostics } from './WebviewDiagnostics';
import { useHostCommands } from './hostCommands';
import { usePendingPrompts } from './usePendingPrompts';
import { hostMessageToAction, hostUserPromptToAction } from './hostActions';
import { dispatchWithReveal, useStreamRevealEnvironment } from './streamReveal';
import { isTypedMessage } from './messageGuard';
export type { QueuedPrompt } from './usePendingPrompts';

type WorkspaceContextInfo = WorkspaceInfo & { screenshotsUri?: string };

interface HostMessageListenerOptions {
  dialogs: ReturnType<typeof useAgentDialogs>;
  dispatch: React.Dispatch<Action>;
  clearTellPrompts: ReturnType<typeof usePendingPrompts>['clearTellPrompts'];
  reconcileSessionSync: ReturnType<typeof usePendingPrompts>['reconcileSessionSync'];
  setWorkspace: React.Dispatch<React.SetStateAction<WorkspaceContextInfo | undefined>>;
  setWaitingIds: React.Dispatch<React.SetStateAction<ReadonlySet<string>>>;
  setTokenBudget: (used: number, max: number, compactAt: number | undefined) => void;
}

function useHostMessageListener(options: HostMessageListenerOptions): void {
  useEffect(() => {
    function handler(event: MessageEvent<HostToWebview>): void {
      if (!isTypedMessage(event.data)) return;
      processHostMessage(event.data, options);
    }
    window.addEventListener('message', handler);
    vscode.postMessage({
      type: 'webviewReady',
      // The screen size the browser tools report; the host keeps it until the
      // next mount replaces it.
      screen: { width: window.screen.availWidth, height: window.screen.availHeight },
    });
    return () => window.removeEventListener('message', handler);
  }, []);
}

function processHostMessage(msg: HostToWebview, options: HostMessageListenerOptions): void {
  webviewDiagnostics.recordHostMessage(msg);
  if (options.dialogs.handleHostMessage(msg)) return;
  if (msg.type === 'userPrompt') {
    const promptAction = hostUserPromptToAction(msg);
    if (!promptAction) return;
    if (msg.midTurn) {
      options.reconcileSessionSync({
        [msg.conversationId]: [
          {
            role: 'user',
            content: msg.text,
            midTurn: true,
            ...(msg.createdAt !== undefined ? { createdAt: msg.createdAt } : {}),
          },
        ],
      });
    } else {
      options.clearTellPrompts(msg.conversationId);
    }
    options.dispatch(promptAction);
    return;
  }
  const action = hostMessageToAction(msg);
  if (action) {
    options.dispatch(action);
    return;
  }
  switch (msg.type) {
    case 'workspaceInfo':
      options.setWorkspace({
        name: msg.name,
        path: msg.path,
        extraRoots: msg.extraRoots,
        stale: msg.stale,
        ...(msg.rootUri ? { rootUri: msg.rootUri } : {}),
        ...(msg.screenshotsUri ? { screenshotsUri: msg.screenshotsUri } : {}),
      });
      break;
    case 'sessionSync':
      options.setWaitingIds(new Set(msg.waitingIds));
      options.reconcileSessionSync(msg.messagesById);
      options.dispatch({
        type: 'SESSION_SYNC',
        activeId: msg.activeId,
        tabs: msg.tabs,
        history: msg.history,
        archived: msg.archived,
        messagesById: msg.messagesById,
        rowWindowById: msg.rowWindowById,
        attachmentsRoot: msg.attachmentsRoot,
      });
      break;
    case 'olderRows':
      options.dispatch({ type: 'OLDER_ROWS', reply: msg });
      break;
    case 'tokenBudget':
      options.setTokenBudget(msg.used, msg.max, msg.compactAt);
      break;
    case 'setInput':
      options.clearTellPrompts(msg.conversationId);
      break;
    case 'thread-stream-state-changed':
    case 'thread-read-state-changed':
    case 'historyRestore':
    case 'newChat':
      break;
  }
}

function useHistoryPanel(
  historyExpanded: boolean,
  setHistoryExpanded: React.Dispatch<React.SetStateAction<boolean>>,
  handleRestoreConversation: (id: string) => void,
  handleSwitchTab: (id: string) => void,
) {
  const refocusToggle = useRef(false);
  useEffect(() => {
    if (historyExpanded || !refocusToggle.current) return;
    refocusToggle.current = false;
    document.getElementById('history-toolbar-btn')?.focus();
  }, [historyExpanded]);
  const collapseHistory = useCallback(() => {
    refocusToggle.current = true;
    setHistoryExpanded(false);
  }, [setHistoryExpanded]);
  const handleRestoreFromPanel = useCallback(
    (id: string) => {
      handleRestoreConversation(id);
      collapseHistory();
    },
    [handleRestoreConversation, collapseHistory],
  );
  const handleSwitchFromPanel = useCallback(
    (id: string) => {
      handleSwitchTab(id);
      collapseHistory();
    },
    [handleSwitchTab, collapseHistory],
  );
  return { collapseHistory, handleRestoreFromPanel, handleSwitchFromPanel };
}

function useJobsPanel(
  historyExpanded: boolean,
  collapseHistory: () => void,
  setHistoryExpanded: React.Dispatch<React.SetStateAction<boolean>>,
  state: State,
) {
  const [jobs, setJobs] = useState<JobPanelMeta[]>([]);
  const [jobsLoaded, setJobsLoaded] = useState(false);
  const jobsPanelId = useRef(0);
  const jobsSeq = useRef(0);
  const [panelId, setPanelId] = useState(0);

  useEffect(() => {
    if (!historyExpanded) return;
    const nextPanelId = ++jobsSeq.current;
    jobsPanelId.current = nextPanelId;
    setJobs([]);
    setJobsLoaded(false);
    setPanelId(nextPanelId);
    vscode.postMessage({ type: 'jobsPanelOpened', panelId: nextPanelId });
    return () => {
      if (jobsPanelId.current !== nextPanelId) return;
      jobsPanelId.current = 0;
      setPanelId(0);
      vscode.postMessage({ type: 'jobsPanelClosed', panelId: nextPanelId });
    };
  }, [historyExpanded]);

  useEffect(() => {
    function handler(event: MessageEvent<HostToWebview>): void {
      const msg = event.data;
      if (!isTypedMessage(msg)) return;
      if (msg.type !== 'jobsSnapshot' && msg.type !== 'jobOpened') return;
      if (msg.panelId !== jobsPanelId.current) return;
      if (msg.type === 'jobsSnapshot') {
        setJobs(msg.jobs);
        setJobsLoaded(true);
      } else collapseHistory();
    }
    window.addEventListener('message', handler);
    return () => window.removeEventListener('message', handler);
  }, [collapseHistory]);

  useEffect(() => {
    if (
      state.history.length === 0 &&
      (state.archived?.length ?? 0) === 0 &&
      state.tabs.length === 0 &&
      jobsLoaded &&
      jobs.length === 0
    ) {
      setHistoryExpanded(false);
    }
  }, [state.archived?.length, state.history.length, state.tabs.length, jobs.length, jobsLoaded]);

  const handleOpenJob = useCallback((id: string) => {
    vscode.postMessage({ type: 'openJob', panelId: jobsPanelId.current, id });
  }, []);
  return { jobs, jobsLoaded, panelId, handleOpenJob };
}

function useAppSession() {
  const [state, rawDispatch] = useReducer(reducer, initialState);
  // Reveal smoothing (streamReveal.ts) runs before the reducer, so a batched
  // render sees the full state and the moved queue together. The ref holds the
  // pre-action state: conversation ids resolve and seeds read exactly what the
  // reducer will see.
  const revealStateRef = useRef(state);
  revealStateRef.current = state;
  const dispatch = useCallback(
    (action: Action) => dispatchWithReveal(revealStateRef, rawDispatch, action),
    [],
  );
  const openConversationIds = useMemo(() => new Set(state.tabs.map((tab) => tab.id)), [state.tabs]);
  const dialogs = useAgentDialogs(state.activeConversationId);
  const nextPrompt = useNextSuggestion(state, dispatch);
  const visibleQuestion = selectVisibleQuestion(
    dialogs.questions.values(),
    state.activeConversationId,
  );
  const [tokenUsed, setTokenUsed] = useState(0);
  const [tokenMax, setTokenMax] = useState(0);
  const [compactAt, setCompactAt] = useState<number | undefined>(undefined);
  const [workspace, setWorkspace] = useState<WorkspaceContextInfo | undefined>(undefined);
  const [prefillText, setPrefillText] = useState<string | null>(null);
  const [historyExpanded, setHistoryExpanded] = useState(false);
  const [waitingIds, setWaitingIds] = useState<ReadonlySet<string>>(() => new Set());
  const { resumedIds, clearResumed } = useResumedTabs(state);
  const {
    queuedPrompts,
    handleSend,
    cancelQueuedPrompt,
    sendQueuedPromptNow,
    clearTellPrompts,
    reconcileSessionSync,
  } = usePendingPrompts({
    dispatch,
    activeConversationId: state.activeConversationId,
    streamingIds: state.streamingIds,
    clearResumed,
  });
  useHostMessageListener({
    dialogs,
    dispatch,
    clearTellPrompts,
    reconcileSessionSync,
    setWorkspace,
    setWaitingIds,
    setTokenBudget: (used, max, nextCompactAt) => {
      setTokenUsed(used);
      setTokenMax(max);
      setCompactAt(nextCompactAt);
    },
  });
  const requestOlderRows = useCallback(
    (conversationId: string, beforeMsg: number, epoch: number) => {
      dispatch({ type: 'OLDER_ROWS_REQUESTED', conversationId });
      vscode.postMessage({
        type: 'loadOlderRows',
        conversationId,
        beforeMsg,
        count: OLDER_ROWS_PAGE,
        epoch,
      });
    },
    [dispatch],
  );
  return {
    state,
    dispatch,
    openConversationIds,
    dialogs,
    nextPrompt,
    visibleQuestion,
    tokenUsed,
    tokenMax,
    compactAt,
    workspace,
    prefillText,
    setPrefillText,
    historyExpanded,
    setHistoryExpanded,
    waitingIds,
    resumedIds,
    queuedPrompts,
    handleSend,
    cancelQueuedPrompt,
    sendQueuedPromptNow,
    requestOlderRows,
  };
}

function useAppActions(session: ReturnType<typeof useAppSession>) {
  const { state, dispatch, historyExpanded, setHistoryExpanded, handleSend, setPrefillText } =
    session;
  const {
    handleCancel,
    handleModelChange,
    handleNewConversation,
    handleSwitchTab,
    handleCloseTab,
    handleRestoreConversation,
    handleDeleteConversation,
    handleRenameConversation,
    handleRunSlashCommand,
    handleResetApprovals,
  } = useHostCommands(dispatch);

  const { collapseHistory, handleRestoreFromPanel, handleSwitchFromPanel } = useHistoryPanel(
    historyExpanded,
    setHistoryExpanded,
    handleRestoreConversation,
    handleSwitchTab,
  );
  const { jobs, jobsLoaded, panelId, handleOpenJob } = useJobsPanel(
    historyExpanded,
    collapseHistory,
    setHistoryExpanded,
    state,
  );
  // What the send button does with the text, including the command it refuses
  // instead of spending a turn on it (`composerSend.ts`).
  const handleComposerSend = useComposerSend({
    dispatch,
    handleSend,
    restoreDraft: setPrefillText,
  });
  const handleUnlinkAgent = useCallback(
    (agentKind: import('../../src/agentMesh/links/chatAgentLinks').AgentKind) =>
      vscode.postMessage({ type: 'runSlashCommand', commandId: 'unlinkAgent', agentKind }),
    [],
  );
  const handlePrefillConsumed = useCallback(() => setPrefillText(null), []);
  return {
    collapseHistory,
    handleRestoreFromPanel,
    handleSwitchFromPanel,
    jobs,
    jobsLoaded,
    panelId,
    handleOpenJob,
    handleComposerSend,
    handleUnlinkAgent,
    handlePrefillConsumed,
    handleCancel,
    handleModelChange,
    handleNewConversation,
    handleCloseTab,
    handleDeleteConversation,
    handleRenameConversation,
    handleRunSlashCommand,
    handleResetApprovals,
  };
}

function useAppDisplayState(session: ReturnType<typeof useAppSession>) {
  const { state, queuedPrompts, prefillText, tokenMax, historyExpanded } = session;
  const messages = selectMessages(state);
  const streaming = selectStreaming(state);
  const generating = selectGenerating(state);
  // `residency` is sent only for models Forge itself hosts, so its presence is
  // the local/remote answer already — no second heuristic to drift from it.
  const activeBaseModel = state.activeModel ? splitModelProfile(state.activeModel).base : undefined;
  const activeModelEntry = state.models.find((model) => model.name === activeBaseModel);
  const activeModelIsLocal = activeModelEntry?.residency !== undefined;
  const queuedIds = useMemo(
    () =>
      new Set(
        queuedPrompts.filter((prompt) => !prompt.tell).map((prompt) => prompt.conversationId),
      ),
    [queuedPrompts],
  );

  useEffect(() => {
    vscode.postMessage({ type: 'queuedConversationIds', ids: [...queuedIds] });
  }, [queuedIds]);

  const emptyOnScreen = state.activeConversationId !== '' && !historyExpanded;
  const emptyState = useMemo(
    () => (
      <EmptyState
        modelName={state.activeModel}
        residency={activeModelEntry?.residency}
        provider={activeModelEntry?.provider}
        contextMax={tokenMax}
        onScreen={emptyOnScreen}
      />
    ),
    [
      state.activeModel,
      activeModelEntry?.residency,
      activeModelEntry?.provider,
      tokenMax,
      emptyOnScreen,
    ],
  );
  useEffect(() => {
    webviewDiagnostics.recordState({
      activeConversationId: state.activeConversationId,
      displayedMessages: messages.length,
      queuedPrompts: queuedPrompts.length,
      streaming,
      prefillPending: prefillText !== null,
    });
  }, [messages.length, prefillText, queuedPrompts.length, state.activeConversationId, streaming]);
  return { streaming, uiBusy: generating, activeModelIsLocal, queuedIds, emptyState };
}

function useAppController() {
  webviewDiagnostics.recordRender();
  const session = useAppSession();
  const {
    state,
    openConversationIds,
    dialogs,
    nextPrompt,
    visibleQuestion,
    tokenUsed,
    tokenMax,
    compactAt,
    workspace,
    prefillText,
    historyExpanded,
    setHistoryExpanded,
    waitingIds,
    resumedIds,
    queuedPrompts,
    cancelQueuedPrompt,
    sendQueuedPromptNow,
    requestOlderRows,
  } = session;
  const {
    collapseHistory,
    handleRestoreFromPanel,
    handleSwitchFromPanel,
    jobs,
    jobsLoaded,
    panelId,
    handleOpenJob,
    handleComposerSend,
    handleUnlinkAgent,
    handlePrefillConsumed,
    handleCancel,
    handleModelChange,
    handleNewConversation,
    handleCloseTab,
    handleDeleteConversation,
    handleRenameConversation,
    handleRunSlashCommand,
    handleResetApprovals,
  } = useAppActions(session);
  const { streaming, uiBusy, activeModelIsLocal, queuedIds, emptyState } =
    useAppDisplayState(session);

  return {
    state,
    tokenUsed,
    tokenMax,
    compactAt,
    workspace,
    queuedIds,
    waitingIds,
    historyExpanded,
    jobs,
    jobsLoaded,
    panelId,
    collapseHistory,
    handleRestoreFromPanel,
    handleDeleteConversation,
    handleRenameConversation,
    handleResetApprovals,
    handleCloseTab,
    handleSwitchFromPanel,
    handleUnlinkAgent,
    handleNewConversation,
    handleOpenJob,
    queuedPrompts,
    cancelQueuedPrompt,
    sendQueuedPromptNow,
    requestOlderRows,
    resumedIds,
    emptyState,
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
    setHistoryExpanded,
  };
}

export function App(): React.ReactElement {
  useStreamRevealEnvironment();
  const props = useAppController();
  return <AppView {...props} />;
}
