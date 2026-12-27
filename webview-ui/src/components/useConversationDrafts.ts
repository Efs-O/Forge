import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { HostToWebview } from '../../../src/sidebar/messageBridge';
import { isTypedMessage } from '../messageGuard';

interface ConversationDraftsOptions {
  activeConversationId: string;
  retentionReady: boolean;
  openConversationIds: ReadonlySet<string>;
  onDraftBearingConversationIds: (ids: string[]) => void;
  attachmentDraftIds: readonly string[];
  pruneAttachments: (openIds: ReadonlySet<string>) => void;
  /**
   * A `voiceTranscript` with `autoSend` for the VISIBLE conversation: submit
   * the merged draft through the composer's send path. A background tab keeps
   * the appended draft instead — the send route is bound to the active tab, so
   * submitting from there would misfile the turn.
   */
  onSubmitVoiceTranscript?: ((conversationId: string, mergedText: string) => void) | undefined;
}

export interface ConversationDraftState {
  text: string;
  setText: (next: string) => void;
}

/** Text and staged-file ids stay in their existing webview owners. */
export function useConversationDrafts({
  activeConversationId,
  retentionReady,
  openConversationIds,
  onDraftBearingConversationIds,
  attachmentDraftIds,
  pruneAttachments,
  onSubmitVoiceTranscript,
}: ConversationDraftsOptions): ConversationDraftState {
  const [draftByConversation, setDraftByConversation] = useState<Record<string, string>>({});
  // Synchronous mirror of the draft map, so two transcripts arriving before a
  // re-render still append in order instead of both reading the pre-first value.
  const draftsRef = useRef<Record<string, string>>({});
  const hasReportedRetentionState = useRef(false);
  const text = draftByConversation[activeConversationId] ?? '';
  const setText = useCallback(
    (next: string) => {
      setDraftByConversation((previous) => {
        if (next) return { ...previous, [activeConversationId]: next };
        if (!(activeConversationId in previous)) return previous;
        const rest = { ...previous };
        delete rest[activeConversationId];
        return rest;
      });
    },
    [activeConversationId],
  );
  // Failed user sends return to their own draft, even while another tab is
  // visible. Preserve anything typed since Send instead of replacing it.
  useEffect(() => {
    const recover = (event: MessageEvent<HostToWebview>): void => {
      const msg = event.data;
      if (!isTypedMessage(msg)) return;
      if (msg.type !== 'setInput' || !msg.text) return;
      const id = msg.conversationId ?? activeConversationId;
      if (!openConversationIds.has(id)) return;
      setDraftByConversation((previous) => {
        const draft = previous[id] ?? '';
        if (draft === msg.text || draft.endsWith(`\n\n${msg.text}`)) return previous;
        return { ...previous, [id]: draft ? `${draft}\n\n${msg.text}` : msg.text };
      });
    };
    window.addEventListener('message', recover);
    return () => window.removeEventListener('message', recover);
  }, [activeConversationId, openConversationIds]);

  // Keep the mirror current for every other write path (typing, setInput
  // recovery, pruning), so the voice merge below never appends to a stale map.
  useEffect(() => {
    draftsRef.current = draftByConversation;
  }, [draftByConversation]);

  // A finished dictation appends to its OWN conversation's draft, never to
  // wherever the cursor is (plan AC7): typed text is never overwritten, a
  // background tab queues the text as a pending draft, and `autoSend` submits
  // the merged composer for the visible tab only. The listener registers ONCE
  // and reads the latest options through a ref (audit L6).
  useVoiceTranscriptListener({
    activeConversationId,
    openConversationIds,
    onSubmitVoiceTranscript,
    draftsRef,
    setDraftByConversation,
  });
  const draftBearingConversationIds = useMemo(
    () => [
      ...new Set([
        ...Object.entries(draftByConversation)
          .filter(([, draft]) => draft.length > 0)
          .map(([id]) => id),
        ...attachmentDraftIds,
      ]),
    ],
    [attachmentDraftIds, draftByConversation],
  );

  useEffect(() => {
    if (!retentionReady) return;
    hasReportedRetentionState.current = true;
    onDraftBearingConversationIds(draftBearingConversationIds);
  }, [draftBearingConversationIds, onDraftBearingConversationIds, retentionReady]);

  useEffect(
    () => () => {
      if (hasReportedRetentionState.current) onDraftBearingConversationIds([]);
    },
    [onDraftBearingConversationIds],
  );

  useEffect(() => {
    if (!retentionReady) return;
    setDraftByConversation((previous) => {
      const next = Object.fromEntries(
        Object.entries(previous).filter(([id]) => openConversationIds.has(id)),
      );
      return Object.keys(next).length === Object.keys(previous).length ? previous : next;
    });
    pruneAttachments(openConversationIds);
  }, [openConversationIds, pruneAttachments, retentionReady]);

  return { text, setText };
}

interface VoiceTranscriptListenerOptions {
  activeConversationId: string;
  openConversationIds: ReadonlySet<string>;
  onSubmitVoiceTranscript?: ((conversationId: string, mergedText: string) => void) | undefined;
  draftsRef: { current: Record<string, string> };
  setDraftByConversation: (
    updater: (previous: Record<string, string>) => Record<string, string>,
  ) => void;
}

/**
 * Registers the `voiceTranscript` listener ONCE and reads the latest options
 * through a ref, so a re-render never unregisters mid-message (audit L6).
 */
function useVoiceTranscriptListener(options: VoiceTranscriptListenerOptions): void {
  const latest = useRef(options);
  latest.current = options;
  useEffect(() => {
    const onVoiceTranscript = (event: MessageEvent<HostToWebview>): void => {
      const msg = event.data;
      if (!isTypedMessage(msg)) return;
      if (msg.type !== 'voiceTranscript') return;
      const current = latest.current;
      const id = msg.conversationId;
      if (!current.openConversationIds.has(id)) return;
      const typed = current.draftsRef.current[id] ?? '';
      const merged = typed ? `${typed} ${msg.text}` : msg.text;
      current.draftsRef.current = { ...current.draftsRef.current, [id]: merged };
      current.setDraftByConversation((previous) => ({ ...previous, [id]: merged }));
      if (msg.autoSend === true && id === current.activeConversationId) {
        current.onSubmitVoiceTranscript?.(id, merged);
      }
    };
    window.addEventListener('message', onVoiceTranscript);
    return () => window.removeEventListener('message', onVoiceTranscript);
  }, []);
}
