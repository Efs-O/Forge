import { useCallback, useEffect, useRef, useState } from 'react';
import type { AttachmentData, SessionSyncMsg } from '../../src/sidebar/messageBridge';
import type { Action } from './reducer';
import { toMessageAttachments } from './components/useAttachments';
import { vscode } from './vscode';

export interface QueuedPrompt {
  id: string;
  conversationId: string;
  text: string;
  attachments: AttachmentData[];
  tell?: boolean;
  /** "Send now" was pressed: the running turn is being stopped for this chip. */
  sendingNow?: boolean;
}

interface UsePendingPromptsOptions {
  dispatch: React.Dispatch<Action>;
  activeConversationId: string;
  streamingIds: ReadonlySet<string>;
  clearResumed: (conversationId: string) => void;
}

export interface PendingPrompts {
  queuedPrompts: QueuedPrompt[];
  handleSend: (text: string, attachments: AttachmentData[]) => void;
  cancelQueuedPrompt: (id: string) => void;
  sendQueuedPromptNow: (id: string) => void;
  clearTellPrompts: (conversationId?: string) => void;
  reconcileSessionSync: (messagesById: SessionSyncMsg['messagesById']) => void;
}

function useTellPromptActions(
  setQueuedPrompts: React.Dispatch<React.SetStateAction<QueuedPrompt[]>>,
  activeConversationIdRef: React.MutableRefObject<string>,
): Pick<PendingPrompts, 'clearTellPrompts' | 'reconcileSessionSync'> {
  const clearTellPrompts = useCallback((conversationId?: string) => {
    const targetId = conversationId ?? activeConversationIdRef.current;
    setQueuedPrompts((current) =>
      current.filter((prompt) => !prompt.tell || prompt.conversationId !== targetId),
    );
  }, []);

  const reconcileSessionSync = useCallback((messagesById: SessionSyncMsg['messagesById']) => {
    setQueuedPrompts((current) =>
      current.filter(
        (prompt) =>
          !prompt.tell ||
          !messagesById[prompt.conversationId]?.some(
            (row) => row.role === 'user' && row.midTurn && row.content === prompt.text,
          ),
      ),
    );
  }, []);

  return { clearTellPrompts, reconcileSessionSync };
}

function useCancelQueuedPrompt(
  queuedPrompts: QueuedPrompt[],
  setQueuedPrompts: React.Dispatch<React.SetStateAction<QueuedPrompt[]>>,
): (id: string) => void {
  return useCallback(
    (id: string) => {
      const prompt = queuedPrompts.find((candidate) => candidate.id === id);
      // A tell already sits in the host inbox; withdraw it there too. If the
      // turn has read it, the host says so and the bubble stays.
      if (prompt?.tell) {
        vscode.postMessage({
          type: 'cancelTell',
          conversationId: prompt.conversationId,
          tellId: prompt.id,
        });
      }
      setQueuedPrompts((current) => current.filter((candidate) => candidate.id !== id));
    },
    [queuedPrompts],
  );
}

/** Owns the local queue and the inbox-backed text tells shown by the sidebar. */
export function usePendingPrompts({
  dispatch,
  activeConversationId,
  streamingIds,
  clearResumed,
}: UsePendingPromptsOptions): PendingPrompts {
  const [queuedPrompts, setQueuedPrompts] = useState<QueuedPrompt[]>([]);
  const activeConversationIdRef = useRef(activeConversationId);
  activeConversationIdRef.current = activeConversationId;
  const { clearTellPrompts, reconcileSessionSync } = useTellPromptActions(
    setQueuedPrompts,
    activeConversationIdRef,
  );
  const cancelQueuedPrompt = useCancelQueuedPrompt(queuedPrompts, setQueuedPrompts);

  const postPrompt = useCallback(
    (prompt: QueuedPrompt) => {
      const createdAt = Date.now();
      if (!prompt.tell) {
        dispatch({
          type: 'USER_SEND',
          text: prompt.text,
          createdAt,
          convId: prompt.conversationId,
          attachments: toMessageAttachments(prompt.attachments),
        });
      }
      vscode.postMessage({
        type: 'send',
        text: prompt.text,
        createdAt,
        ...(prompt.attachments.length ? { attachments: prompt.attachments } : {}),
        conversationId: prompt.conversationId,
        ...(prompt.tell ? { tellId: prompt.id } : {}),
      });
    },
    [dispatch],
  );

  const handleSend = useCallback(
    (text: string, attachments: AttachmentData[]) => {
      const prompt = { conversationId: activeConversationId, text, attachments };
      clearResumed(prompt.conversationId);
      if (streamingIds.has(prompt.conversationId)) {
        const pending: QueuedPrompt = {
          ...prompt,
          id: crypto.randomUUID(),
          ...(attachments.length === 0 ? { tell: true } : {}),
        };
        setQueuedPrompts((current) => [...current, pending]);
        if (attachments.length === 0) postPrompt(pending);
        return;
      }
      postPrompt({ ...prompt, id: crypto.randomUUID() });
    },
    [activeConversationId, clearResumed, postPrompt, streamingIds],
  );

  // Flush attachment prompts as soon as their conversation releases the turn.
  useEffect(() => {
    const nextIndex = queuedPrompts.findIndex(
      (prompt) => !prompt.tell && !streamingIds.has(prompt.conversationId),
    );
    if (nextIndex < 0) return;
    const next = queuedPrompts[nextIndex];
    if (!next) return;
    setQueuedPrompts((current) => current.filter((prompt) => prompt.id !== next.id));
    postPrompt(next);
  }, [postPrompt, queuedPrompts, streamingIds]);

  // The host interrupts the turn. A tell is held there and comes back as the
  // next turn's bubble, which retires the chip; an attachment chip flushes
  // through the effect above once the interrupted turn ends.
  const sendQueuedPromptNow = useCallback(
    (id: string) => {
      const prompt = queuedPrompts.find((candidate) => candidate.id === id);
      if (!prompt || prompt.sendingNow) return;
      vscode.postMessage({
        type: 'sendQueuedNow',
        conversationId: prompt.conversationId,
        ...(prompt.tell ? { tellId: prompt.id } : {}),
      });
      setQueuedPrompts((current) =>
        current.map((candidate) =>
          candidate.id === id ? { ...candidate, sendingNow: true } : candidate,
        ),
      );
    },
    [queuedPrompts],
  );

  return {
    queuedPrompts,
    handleSend,
    cancelQueuedPrompt,
    sendQueuedPromptNow,
    clearTellPrompts,
    reconcileSessionSync,
  };
}
