import React, { useState, useCallback, useRef, useEffect } from 'react';
import type { SlashCommand } from '../slashCommands';
import type { AttachmentData, ModelEntry } from '../../../src/sidebar/messageBridge';
import { ModelSelector } from './ModelSelector';
import { webviewDiagnostics } from '../WebviewDiagnostics';
import { ATTACHMENT_ACCEPT } from '../../../src/sidebar/attachmentLimits';
import { AttachmentTray } from './AttachmentTray';
import { useAttachments } from './useAttachments';
import { useConversationDrafts } from './useConversationDrafts';
import { handleSlashMenuKey } from './slashMenuKeys';

interface Props {
  onSend: (text: string, attachments: AttachmentData[]) => void;
  onCancel: () => void;
  streaming: boolean;
  backendReady: boolean;
  slashCommands: SlashCommand[];
  onRunSlashCommand: (commandId: SlashCommand['id'], approvalAction?: 'reset') => void;
  prefillText: string | null;
  onPrefillConsumed: () => void;
  clankerMode: boolean;
  models: ModelEntry[];
  activeModel: string | null;
  onModelChange: (name: string | null) => void;
  modelPickerDisabled: boolean;
  /** Whether anything outside this window can drive it. */
  remote: { transports: string[]; paired: boolean };
  activeConversationId: string;
  retentionReady: boolean;
  openConversationIds: ReadonlySet<string>;
  onDraftBearingConversationIds: (ids: string[]) => void;
  /** The host's suggested next prompt, offered only while the box is empty. */
  nextSuggestion: string | undefined;
  /** Forget it: typed over, sent, attached to, or taken with Tab. */
  onNextSuggestionCleared: () => void;
}

/** A drag of selected text or a VS Code editor tab must not arm the drop target. */
function carriesFiles(e: React.DragEvent): boolean {
  return Array.from(e.dataTransfer?.types ?? []).includes('Files');
}

const UNAVAILABLE_WHILE_STREAMING = 'Unavailable while the agent is generating.';

const SendIcon = (): React.ReactElement => (
  <svg
    width="16"
    height="16"
    viewBox="0 0 16 16"
    fill="none"
    stroke="currentColor"
    strokeWidth="1.9"
    strokeLinecap="round"
    strokeLinejoin="round"
    aria-hidden="true"
  >
    <path d="M8 13V3M3.5 7.5 8 3l4.5 4.5" />
  </svg>
);

const StopIcon = (): React.ReactElement => (
  <svg width="11" height="11" viewBox="0 0 11 11" fill="currentColor" aria-hidden="true">
    <rect x="1" y="1" width="9" height="9" rx="1.5" />
  </svg>
);

const PaperclipIcon = (): React.ReactElement => (
  <svg width="14" height="14" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true">
    <path d="M4.5 3a2.5 2.5 0 0 1 5 0v9a1.5 1.5 0 0 1-3 0V5a.5.5 0 0 1 1 0v7a.5.5 0 0 0 1 0V3a1.5 1.5 0 1 0-3 0v9a2.5 2.5 0 0 0 5 0V5a.5.5 0 0 1 1 0v7a3.5 3.5 0 1 1-7 0z" />
  </svg>
);

/**
 * Whether anything outside this window can reach it.
 *
 * Three states, not two. A transport that is running with nobody paired is up
 * and answering `/pair`, but cannot be driven - saying "active" there would
 * claim someone can reach this window when the pairing gate says otherwise. It
 * reports Forge's own view and is not a health check: a revoked token or a
 * dropped session still reads as running until a send fails.
 */
function RemoteChip({
  transports,
  paired,
}: {
  transports: string[];
  paired: boolean;
}): React.ReactElement | null {
  if (transports.length === 0) return null;
  const via = transports.join(' · ');
  // One word for both states: the dot's colour says paired or waiting, and the
  // tooltip says which, so the chip stays small beside the paperclip.
  const title = paired
    ? `Remote control is paired on ${via}. Messages from there drive this window.`
    : `${via} is running but no owner is paired. Run “Forge: Pair Remote Device” to bind one.`;
  return (
    <span
      id="remote-chip"
      className={paired ? 'is-paired' : 'is-unpaired'}
      title={title}
      role="status"
    >
      <span className="remote-chip-dot" aria-hidden="true" />
      <span className="remote-chip-label">Remote</span>
    </span>
  );
}

export function InputRow({
  onSend,
  onCancel,
  streaming,
  backendReady,
  slashCommands,
  onRunSlashCommand,
  prefillText,
  onPrefillConsumed,
  clankerMode,
  models,
  activeModel,
  onModelChange,
  modelPickerDisabled,
  remote,
  activeConversationId,
  retentionReady,
  openConversationIds,
  onDraftBearingConversationIds,
  nextSuggestion,
  onNextSuggestionCleared,
}: Props): React.ReactElement {
  const [selectedCommandIndex, setSelectedCommandIndex] = useState(0);
  const [dragging, setDragging] = useState(false);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  // dragenter/dragleave fire for every child element the pointer crosses, so a
  // boolean alone flickers the overlay off mid-drag. Depth counts them.
  const dragDepth = useRef(0);
  const files = useAttachments(activeConversationId);
  const { attachments, addFiles, clear: clearAttachments } = files;
  const { text, setText } = useConversationDrafts({
    activeConversationId,
    retentionReady,
    openConversationIds,
    onDraftBearingConversationIds,
    attachmentDraftIds: files.draftBearingConversationIds,
    pruneAttachments: files.pruneClosedConversations,
  });

  const slashQuery = text.startsWith('/') ? text.slice(1).trim().toLowerCase() : '';
  const slashMatches = !text.startsWith('/')
    ? []
    : !slashQuery
      ? slashCommands
      : slashCommands.filter(
          // Both sides lower-cased. The query was, the trigger was not, so
          // `/chatmode` and `/initforge` — which the host accepts, because the
          // host dispatches on the command id and not on the typed case —
          // matched nothing here and the popup hid the commands entirely.
          (cmd) =>
            cmd.trigger.toLowerCase().includes(slashQuery) ||
            cmd.title.toLowerCase().includes(slashQuery),
        );
  // Streaming-unsafe commands stay LISTED and are disabled instead of being
  // filtered out. Hiding them left a menu holding a single entry, which reads
  // as a broken menu rather than as a deliberate restriction — and gave no hint
  // that the command exists at all or why it is unavailable right now.
  const runnable = (cmd: SlashCommand): boolean =>
    !streaming || cmd.availableWhileStreaming === true;
  const showSlashMenu = slashMatches.length > 0 && text.startsWith('/');
  const firstRunnableIndex = slashMatches.findIndex(runnable);
  // Keyboard selection must never rest on a disabled row: Enter would silently
  // do nothing.
  const selected = slashMatches[selectedCommandIndex];
  const activeIndex = selected && runnable(selected) ? selectedCommandIndex : firstRunnableIndex;

  useEffect(() => {
    if (prefillText === null) return;
    setText(prefillText);
    onPrefillConsumed();
    setTimeout(() => textareaRef.current?.focus(), 0);
  }, [onPrefillConsumed, prefillText, setText]);

  // Typing or staging a file only hides the suggested next prompt (it shows
  // while the box is empty); it is forgotten on send, on Tab, or on a tab switch.
  // Deleting it here meant an owner who typed, then changed their mind and
  // cleared the box, could no longer take the suggestion.
  const handleTextChange = useCallback(
    (e: React.ChangeEvent<HTMLTextAreaElement>) => {
      webviewDiagnostics.recordInputChange(e.target.value.length);
      setText(e.target.value);
      if (selectedCommandIndex !== 0) setSelectedCommandIndex(0);
    },
    // `setText` is rebuilt whenever the active conversation changes, and it
    // MUST be listed: without it this callback keeps the first one it saw and
    // writes every keystroke into the draft of whichever conversation was
    // active at mount — which, on a fresh panel, is the empty id it holds
    // before the host's first sessionSync arrives.
    [selectedCommandIndex, setText],
  );

  const submit = useCallback(() => {
    const trimmed = text.trim();
    if (!trimmed && attachments.length === 0) return;
    onSend(trimmed, attachments);
    setText('');
    clearAttachments();
    onNextSuggestionCleared();
    textareaRef.current?.focus();
  }, [text, attachments, clearAttachments, streaming, onSend, setText, onNextSuggestionCleared]);

  const handleFileChange = useCallback(
    (e: React.ChangeEvent<HTMLInputElement>) => {
      addFiles(Array.from(e.target.files ?? []));
      // Reset so re-picking the same file still fires a change event.
      e.target.value = '';
    },
    [addFiles],
  );

  const handlePaste = useCallback(
    (e: React.ClipboardEvent) => {
      const pasted = Array.from(e.clipboardData?.files ?? []);
      if (!pasted.length) return;
      // Only swallow the event when files came with it — a paste carrying both
      // text and files (some editors) still needs its text to land.
      if (!e.clipboardData.getData('text')) e.preventDefault();
      addFiles(pasted);
    },
    [addFiles],
  );

  const handleDragEnter = useCallback((e: React.DragEvent) => {
    if (!carriesFiles(e)) return;
    dragDepth.current += 1;
    setDragging(true);
  }, []);

  const handleDragLeave = useCallback(() => {
    dragDepth.current = Math.max(0, dragDepth.current - 1);
    if (dragDepth.current === 0) setDragging(false);
  }, []);

  const handleDragOver = useCallback((e: React.DragEvent) => {
    if (!carriesFiles(e)) return;
    // Without both of these the webview navigates away to the dropped file.
    e.preventDefault();
    e.dataTransfer.dropEffect = 'copy';
  }, []);

  const handleDrop = useCallback(
    (e: React.DragEvent) => {
      const dropped = Array.from(e.dataTransfer?.files ?? []);
      if (!dropped.length) return;
      e.preventDefault();
      dragDepth.current = 0;
      setDragging(false);
      addFiles(dropped);
    },
    [addFiles],
  );

  const runSlashCommand = useCallback(
    (command: SlashCommand) => {
      if (streaming && !command.availableWhileStreaming) return;
      // A row can carry the subcommand it stands for (`/approvals reset`), and
      // the host cannot tell the two `/approvals` rows apart from the id alone:
      // without the action it lists the rules instead of clearing them.
      onRunSlashCommand(command.id, command.approvalAction);
      setText('');
      setSelectedCommandIndex(0);
      textareaRef.current?.focus();
    },
    [onRunSlashCommand, streaming, setText],
  );

  const handleKeyDown = useCallback(
    (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
      if (
        showSlashMenu &&
        handleSlashMenuKey({
          event: e,
          matches: slashMatches,
          activeIndex,
          runnable,
          setSelectedCommandIndex,
          accept: runSlashCommand,
          clearText: () => setText(''),
        })
      ) {
        return;
      }
      // Tab accepts the host's next-prompt hint, and only ever fills the box:
      // nothing here sends, so the owner reads what was suggested before
      // deciding. The slash menu above already claimed Tab while it was open,
      // and a box holding a draft is the owner's — never overwritten.
      if (e.key === 'Tab' && !e.shiftKey && nextSuggestion && text.trim().length === 0) {
        e.preventDefault();
        setText(nextSuggestion);
        onNextSuggestionCleared();
        return;
      }
      // With text typed the one action button is Send, so Esc is the way to
      // stop without clearing the draft.
      if (e.key === 'Escape' && streaming) {
        e.preventDefault();
        onCancel();
        return;
      }
      if (e.key === 'Enter' && !e.shiftKey) {
        e.preventDefault();
        submit();
      }
    },
    [
      activeIndex,
      runSlashCommand,
      runnable,
      slashMatches,
      showSlashMenu,
      submit,
      setText,
      streaming,
      onCancel,
      nextSuggestion,
      onNextSuggestionCleared,
    ],
  );

  const canSend = text.trim().length > 0 || attachments.length > 0;
  // One button, like Claude Code's: while a turn runs it is Stop until there is
  // something to queue, then Send. Esc stops in either case.
  const showStop = streaming && !canSend;
  // The placeholder does not repeat the key hints - it is the widest text in
  // the panel. The action button's tooltip carries them. A suggested next
  // prompt takes the empty field over instead, and names its own key.
  const placeholder =
    nextSuggestion && text.trim().length === 0
      ? `${nextSuggestion}   ⇥ Tab`
      : backendReady
        ? 'Ask, or / for commands…'
        : 'Ask anything… first send starts the backend';

  return (
    <div
      id="input-row"
      className={dragging ? 'dropping' : undefined}
      onDragEnter={handleDragEnter}
      onDragOver={handleDragOver}
      onDragLeave={handleDragLeave}
      onDrop={handleDrop}
    >
      {dragging && (
        <div id="drop-overlay" aria-hidden="true">
          <span>Drop files to attach</span>
        </div>
      )}

      {showSlashMenu && (
        <div id="slash-menu" role="listbox" aria-label="Slash commands">
          {slashMatches.map((cmd, index) => {
            const enabled = runnable(cmd);
            return (
              <button
                key={`${cmd.id}-${cmd.trigger}`}
                type="button"
                disabled={!enabled}
                title={enabled ? cmd.description : UNAVAILABLE_WHILE_STREAMING}
                className={`slash-item${index === activeIndex ? ' selected' : ''}${
                  enabled ? '' : ' disabled'
                }`}
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => runSlashCommand(cmd)}
              >
                <span className="slash-trigger">/{cmd.trigger}</span>
                <span className="slash-title">{cmd.title}</span>
                <span className="slash-description">
                  {enabled ? cmd.description : UNAVAILABLE_WHILE_STREAMING}
                </span>
              </button>
            );
          })}
        </div>
      )}

      <AttachmentTray
        attachments={attachments}
        totalBytes={files.totalBytes}
        errors={files.errors}
        onRemove={files.remove}
        onClear={clearAttachments}
        onDismissErrors={files.dismissErrors}
      />

      <div id="prompt-area">
        {/* Everything that acts on the message being composed sits inside the
            field's own box, in a strip below the text with a rule between
            them. The strip is its own row, not laid over the textarea, so a
            prompt long enough to scroll can never run under the buttons. */}
        <div id="prompt-shell" className={clankerMode ? 'clanker-armed' : undefined}>
          <textarea
            ref={textareaRef}
            id="prompt"
            value={text}
            placeholder={placeholder}
            onChange={handleTextChange}
            onKeyDown={handleKeyDown}
            onPaste={handlePaste}
            rows={2}
          />
          {/* Three cells: controls left, the model in the true centre, the
              action button right. The side cells share the leftover width
              equally, so the model stays centred whatever sits beside it. */}
          <div id="prompt-lane">
            <div className="lane-start">
              <button
                id="attach-btn"
                type="button"
                title="Attach files — or drop them here, or paste a screenshot. Images up to 10 MiB, text and code up to 2 MiB, 10 files / 25 MiB per message."
                aria-label="Attach files"
                onClick={() => fileInputRef.current?.click()}
              >
                <PaperclipIcon />
              </button>
              <RemoteChip transports={remote.transports} paired={remote.paired} />
              {/* Always present so it can be switched on from here, dim when
                  off. It runs /clanker, so both routes share one code path.
                  It is the first thing to ellipsise. */}
              <button
                id="clanker-toggle"
                type="button"
                className={clankerMode ? 'is-on' : 'is-off'}
                aria-pressed={clankerMode}
                title={
                  clankerMode
                    ? 'Clanker mode — no confirmations in this chat. The deny list still asks. Click to turn it off.'
                    : 'Clanker mode — no confirmations in this chat. The deny list still asks. Click to turn it on.'
                }
                // Keep the caret in the field.
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => onRunSlashCommand('clanker')}
              >
                {clankerMode ? 'Clanker mode — 110% YOLO' : 'Clanker mode'}
              </button>
            </div>
            <ModelSelector
              models={models}
              activeModel={activeModel}
              onModelChange={onModelChange}
              disabled={modelPickerDisabled}
            />
            <div className="lane-end">
              {showStop ? (
                <button
                  id="btn-stop"
                  type="button"
                  onClick={onCancel}
                  title="Stop (Esc)"
                  aria-label="Stop"
                >
                  <StopIcon />
                </button>
              ) : (
                // A queued message confirms itself in the transcript, as a
                // QueuedPromptRow, so the tooltip is the only place to say so.
                <button
                  id="btn-send"
                  type="button"
                  onClick={submit}
                  disabled={!canSend}
                  title={
                    streaming
                      ? 'Send (Enter): Forge reads it at its next step · Esc stops'
                      : 'Send (Enter) · Shift+Enter for a newline'
                  }
                  aria-label="Send"
                >
                  <SendIcon />
                </button>
              )}
            </div>
          </div>
        </div>

        <input
          ref={fileInputRef}
          type="file"
          accept={ATTACHMENT_ACCEPT}
          multiple
          style={{ display: 'none' }}
          onChange={handleFileChange}
        />
      </div>
    </div>
  );
}
