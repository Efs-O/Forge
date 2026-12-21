import React, { useState, useCallback, useRef, useEffect } from 'react';
import type { SlashCommand } from '../slashCommands';
import type { AttachmentData, ModelEntry } from '../../../src/sidebar/messageBridge';
import type { VoiceConversationState } from '../appState';
import { vscode } from '../vscode';
import { webviewDiagnostics } from '../WebviewDiagnostics';
import { type VoiceGestureMode } from './MicButton';
import type { TokenBudgetProps } from './TokenBudget';
import { useAttachments } from './useAttachments';
import { useConversationDrafts } from './useConversationDrafts';
import { handleSlashMenuKey } from './slashMenuKeys';
import { InputRowView } from './inputRowView';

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
  /** Dictation is on: `voiceEnabled` rides the models message (host decides). */
  voiceEnabled?: boolean;
  /** The gesture mode from the same refresh path ('hold' or 'tap'). */
  voiceMode?: VoiceGestureMode;
  /** This conversation's dictation state, from `voiceState` messages. */
  voiceState?: VoiceConversationState | undefined;
  /** The context budget for the lane; undefined renders no bar. */
  budget?: TokenBudgetProps | undefined;
}

/** A drag of selected text or a VS Code editor tab must not arm the drop target. */
function carriesFiles(e: React.DragEvent): boolean {
  return Array.from(e.dataTransfer?.types ?? []).includes('Files');
}

function useInputRowState(props: Props) {
  const [selectedCommandIndex, setSelectedCommandIndex] = useState(0);
  const [dragging, setDragging] = useState(false);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  // Nested child enter/leave events require depth, not a toggled boolean.
  const dragDepth = useRef(0);
  const files = useAttachments(props.activeConversationId);
  // autoSend transcript for the VISIBLE tab: submit the merged composer, then
  // clear what the send consumed. A background tab keeps its appended draft.
  // Indirected through a ref because the callback needs `setText` from the hook
  // it is passed into (the same pattern `usePendingPrompts` uses).
  const voiceSubmitRef = useRef<(merged: string) => void>(() => {});
  const { text, setText } = useConversationDrafts({
    activeConversationId: props.activeConversationId,
    retentionReady: props.retentionReady,
    openConversationIds: props.openConversationIds,
    onDraftBearingConversationIds: props.onDraftBearingConversationIds,
    attachmentDraftIds: files.draftBearingConversationIds,
    pruneAttachments: files.pruneClosedConversations,
    onSubmitVoiceTranscript: (_conversationId, merged) => voiceSubmitRef.current(merged),
  });
  voiceSubmitRef.current = (merged) => {
    props.onSend(merged, files.attachments);
    setText('');
    files.clear();
    props.onNextSuggestionCleared();
  };
  return {
    selectedCommandIndex,
    setSelectedCommandIndex,
    dragging,
    setDragging,
    textareaRef,
    fileInputRef,
    dragDepth,
    files,
    text,
    setText,
  };
}

function useInputPrefill(
  prefillText: string | null,
  setText: (value: string) => void,
  onPrefillConsumed: () => void,
  textareaRef: React.RefObject<HTMLTextAreaElement | null>,
): void {
  useEffect(() => {
    if (prefillText === null) return;
    setText(prefillText);
    onPrefillConsumed();
    setTimeout(() => textareaRef.current?.focus(), 0);
  }, [onPrefillConsumed, prefillText, setText]);
}

function useComposerPresentation(
  text: string,
  attachments: AttachmentData[],
  nextSuggestion: string | undefined,
  backendReady: boolean,
  streaming: boolean,
) {
  const canSend = text.trim().length > 0 || attachments.length > 0;
  const showStop = streaming && !canSend;
  const placeholder =
    nextSuggestion && text.trim().length === 0
      ? `${nextSuggestion}   ⇥ Tab`
      : backendReady
        ? 'Ask, or / for commands…'
        : 'Ask anything… first send starts the backend';
  return { canSend, showStop, placeholder };
}

function useSlashMenuState(
  text: string,
  slashCommands: SlashCommand[],
  streaming: boolean,
  selectedCommandIndex: number,
) {
  const slashQuery = text.startsWith('/') ? text.slice(1).trim().toLowerCase() : '';
  const slashMatches = !text.startsWith('/')
    ? []
    : !slashQuery
      ? slashCommands
      : slashCommands.filter(
          (command) =>
            command.trigger.toLowerCase().includes(slashQuery) ||
            command.title.toLowerCase().includes(slashQuery),
        );
  const runnable = (command: SlashCommand): boolean =>
    !streaming || command.availableWhileStreaming === true;
  const showSlashMenu = slashMatches.length > 0 && text.startsWith('/');
  const firstRunnableIndex = slashMatches.findIndex(runnable);
  const selected = slashMatches[selectedCommandIndex];
  const activeIndex = selected && runnable(selected) ? selectedCommandIndex : firstRunnableIndex;
  return { slashMatches, runnable, showSlashMenu, activeIndex };
}

function useAttachmentEventHandlers(
  addFiles: (files: File[]) => void,
  setDragging: React.Dispatch<React.SetStateAction<boolean>>,
  dragDepth: React.MutableRefObject<number>,
) {
  const handleFileChange = useCallback(
    (event: React.ChangeEvent<HTMLInputElement>) => {
      addFiles(Array.from(event.target.files ?? []));
      event.target.value = '';
    },
    [addFiles],
  );
  const handlePaste = useCallback(
    (event: React.ClipboardEvent) => {
      const pasted = Array.from(event.clipboardData?.files ?? []);
      if (!pasted.length) return;
      if (!event.clipboardData.getData('text')) event.preventDefault();
      addFiles(pasted);
    },
    [addFiles],
  );
  const handleDragEnter = useCallback(
    (event: React.DragEvent) => {
      if (!carriesFiles(event)) return;
      dragDepth.current += 1;
      setDragging(true);
    },
    [setDragging, dragDepth],
  );
  const handleDragLeave = useCallback(() => {
    dragDepth.current = Math.max(0, dragDepth.current - 1);
    if (dragDepth.current === 0) setDragging(false);
  }, [setDragging, dragDepth]);
  const handleDragOver = useCallback((event: React.DragEvent) => {
    if (!carriesFiles(event)) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = 'copy';
  }, []);
  const handleDrop = useCallback(
    (event: React.DragEvent) => {
      const dropped = Array.from(event.dataTransfer?.files ?? []);
      if (!dropped.length) return;
      event.preventDefault();
      dragDepth.current = 0;
      setDragging(false);
      addFiles(dropped);
    },
    [addFiles, setDragging, dragDepth],
  );
  return {
    handleFileChange,
    handlePaste,
    handleDragEnter,
    handleDragLeave,
    handleDragOver,
    handleDrop,
  };
}

interface ComposerActionOptions {
  text: string;
  attachments: AttachmentData[];
  setText: (value: string) => void;
  clearAttachments: () => void;
  onSend: Props['onSend'];
  onNextSuggestionCleared: Props['onNextSuggestionCleared'];
  textareaRef: React.RefObject<HTMLTextAreaElement | null>;
  selectedCommandIndex: number;
  setSelectedCommandIndex: React.Dispatch<React.SetStateAction<number>>;
  streaming: boolean;
  onRunSlashCommand: Props['onRunSlashCommand'];
}

function useComposerActions(options: ComposerActionOptions) {
  const {
    text,
    attachments,
    setText,
    clearAttachments,
    onSend,
    onNextSuggestionCleared,
    textareaRef,
    selectedCommandIndex,
    setSelectedCommandIndex,
    streaming,
    onRunSlashCommand,
  } = options;
  const handleTextChange = useCallback(
    (event: React.ChangeEvent<HTMLTextAreaElement>) => {
      webviewDiagnostics.recordInputChange(event.target.value.length);
      setText(event.target.value);
      if (selectedCommandIndex !== 0) setSelectedCommandIndex(0);
    },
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
  const runSlashCommand = useCallback(
    (command: SlashCommand) => {
      if (streaming && !command.availableWhileStreaming) return;
      onRunSlashCommand(command.id, command.approvalAction);
      setText('');
      setSelectedCommandIndex(0);
      textareaRef.current?.focus();
    },
    [onRunSlashCommand, streaming, setText],
  );
  return { handleTextChange, submit, runSlashCommand };
}

interface KeyHandlerOptions {
  showSlashMenu: boolean;
  slashMatches: SlashCommand[];
  activeIndex: number;
  runnable: (command: SlashCommand) => boolean;
  setSelectedCommandIndex: React.Dispatch<React.SetStateAction<number>>;
  runSlashCommand: (command: SlashCommand) => void;
  setText: (value: string) => void;
  nextSuggestion: string | undefined;
  text: string;
  streaming: boolean;
  onCancel: () => void;
  onNextSuggestionCleared: () => void;
  submit: () => void;
}

function useComposerKeyHandler(options: KeyHandlerOptions) {
  const {
    showSlashMenu,
    slashMatches,
    activeIndex,
    runnable,
    setSelectedCommandIndex,
    runSlashCommand,
    setText,
    nextSuggestion,
    text,
    streaming,
    onCancel,
    onNextSuggestionCleared,
    submit,
  } = options;
  return useCallback(
    (event: React.KeyboardEvent<HTMLTextAreaElement>) => {
      if (
        showSlashMenu &&
        handleSlashMenuKey({
          event,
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
      if (event.key === 'Tab' && !event.shiftKey && nextSuggestion && text.trim().length === 0) {
        event.preventDefault();
        setText(nextSuggestion);
        onNextSuggestionCleared();
        return;
      }
      if (event.key === 'Escape' && streaming) {
        event.preventDefault();
        onCancel();
        return;
      }
      if (event.key === 'Enter' && !event.shiftKey) {
        event.preventDefault();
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
}

function useInputInteractions(
  props: Props,
  state: ReturnType<typeof useInputRowState>,
  menu: ReturnType<typeof useSlashMenuState>,
) {
  const { handleFileChange, handlePaste, ...dragHandlers } = useAttachmentEventHandlers(
    state.files.addFiles,
    state.setDragging,
    state.dragDepth,
  );
  const { handleTextChange, submit, runSlashCommand } = useComposerActions({
    text: state.text,
    attachments: state.files.attachments,
    setText: state.setText,
    clearAttachments: state.files.clear,
    onSend: props.onSend,
    onNextSuggestionCleared: props.onNextSuggestionCleared,
    textareaRef: state.textareaRef,
    selectedCommandIndex: state.selectedCommandIndex,
    setSelectedCommandIndex: state.setSelectedCommandIndex,
    streaming: props.streaming,
    onRunSlashCommand: props.onRunSlashCommand,
  });
  const handleKeyDown = useComposerKeyHandler({
    ...menu,
    setSelectedCommandIndex: state.setSelectedCommandIndex,
    runSlashCommand,
    setText: state.setText,
    nextSuggestion: props.nextSuggestion,
    text: state.text,
    streaming: props.streaming,
    onCancel: props.onCancel,
    onNextSuggestionCleared: props.onNextSuggestionCleared,
    submit,
  });
  return {
    handleFileChange,
    handlePaste,
    dragHandlers,
    handleTextChange,
    submit,
    runSlashCommand,
    handleKeyDown,
  };
}

export function InputRow(props: Props): React.ReactElement {
  const {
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
    nextSuggestion,
  } = props;
  const inputState = useInputRowState(props);
  const { selectedCommandIndex, dragging, textareaRef, fileInputRef, files, text, setText } =
    inputState;
  const menu = useSlashMenuState(text, slashCommands, streaming, selectedCommandIndex);
  const { slashMatches, runnable, showSlashMenu, activeIndex } = menu;

  useInputPrefill(prefillText, setText, onPrefillConsumed, textareaRef);
  const interactions = useInputInteractions(props, inputState, menu);
  const { attachments } = files;

  // Dictation is addressed by conversation id, never by the visible cursor.
  const startVoice = useCallback(() => {
    vscode.postMessage({ type: 'voiceStart', conversationId: props.activeConversationId });
  }, [props.activeConversationId]);
  const stopVoice = useCallback(() => {
    vscode.postMessage({ type: 'voiceStop', conversationId: props.activeConversationId });
  }, [props.activeConversationId]);

  const { canSend, showStop, placeholder } = useComposerPresentation(
    text,
    attachments,
    nextSuggestion,
    backendReady,
    streaming,
  );

  return (
    <InputRowView
      dragging={dragging}
      onDragEnter={interactions.dragHandlers.handleDragEnter}
      onDragOver={interactions.dragHandlers.handleDragOver}
      onDragLeave={interactions.dragHandlers.handleDragLeave}
      onDrop={interactions.dragHandlers.handleDrop}
      showSlashMenu={showSlashMenu}
      slashMatches={slashMatches}
      activeIndex={activeIndex}
      runnable={runnable}
      runSlashCommand={interactions.runSlashCommand}
      files={files}
      clearAttachments={files.clear}
      text={text}
      placeholder={placeholder}
      textareaRef={textareaRef}
      onTextChange={interactions.handleTextChange}
      onKeyDown={interactions.handleKeyDown}
      onPaste={interactions.handlePaste}
      clankerMode={clankerMode}
      onRunSlashCommand={onRunSlashCommand}
      remote={remote}
      onAttach={() => fileInputRef.current?.click()}
      models={models}
      activeModel={activeModel}
      onModelChange={onModelChange}
      modelPickerDisabled={modelPickerDisabled}
      showStop={showStop}
      canSend={canSend}
      streaming={streaming}
      onCancel={onCancel}
      onSubmit={interactions.submit}
      voiceEnabled={props.voiceEnabled ?? false}
      voiceMode={props.voiceMode ?? 'hold'}
      voiceState={props.voiceState}
      budget={props.budget}
      onStartVoice={startVoice}
      onStopVoice={stopVoice}
      fileInputRef={fileInputRef}
      onFileChange={interactions.handleFileChange}
    />
  );
}
