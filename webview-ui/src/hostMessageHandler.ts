/**
 * The host-message listener and its processor. Moved out of `App.tsx` for the
 * line limit; the App component calls `useHostMessageListener` in the same
 * position, so the message handling is unchanged.
 */
import { useEffect } from 'react';
import type { HostToWebview } from '../../src/sidebar/messageBridge';
import { vscode } from './vscode';
import type { Action } from './reducer';
import { webviewDiagnostics } from './WebviewDiagnostics';
import { hostMessageToAction, hostUserPromptToAction } from './hostActions';
import { isTypedMessage } from './messageGuard';
import type { WorkspaceInfo } from './components/Header';

type WorkspaceContextInfo = WorkspaceInfo & { screenshotsUri?: string };

export interface HostMessageListenerOptions {
  dialogs: ReturnType<typeof useAgentDialogs>;
  dispatch: React.Dispatch<Action>;
  clearTellPrompts: ReturnType<typeof usePendingPrompts>['clearTellPrompts'];
  reconcileSessionSync: ReturnType<typeof usePendingPrompts>['reconcileSessionSync'];
  setWorkspace: React.Dispatch<React.SetStateAction<WorkspaceContextInfo | undefined>>;
  setWaitingIds: React.Dispatch<React.SetStateAction<ReadonlySet<string>>>;
  setTokenBudget: (used: number, max: number, compactAt: number | undefined) => void;
}

import { useAgentDialogs } from './useAgentDialogs';
import { usePendingPrompts } from './usePendingPrompts';

export function useHostMessageListener(options: HostMessageListenerOptions): void {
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

export function processHostMessage(msg: HostToWebview, options: HostMessageListenerOptions): void {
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
