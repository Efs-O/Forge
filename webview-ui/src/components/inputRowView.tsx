import React, { useEffect, useRef } from 'react';
import type { SlashCommand } from '../slashCommands';
import type { ModelEntry } from '../../../src/sidebar/messageBridge';
import type { VoiceConversationState } from '../appState';
import { MicButton, type VoiceGestureMode } from './MicButton';
import { ModelSelector } from './ModelSelector';
import { TokenBudget, type TokenBudgetProps } from './TokenBudget';
import { ATTACHMENT_ACCEPT } from '../../../src/chat/attachmentLimits';
import { AttachmentTray } from './AttachmentTray';
import type { AttachmentsApi } from './useAttachments';

interface SlashMenuProps {
  matches: SlashCommand[];
  activeIndex: number;
  runnable: (command: SlashCommand) => boolean;
  runCommand: (command: SlashCommand) => void;
}

function SlashMenu({
  matches,
  activeIndex,
  runnable,
  runCommand,
}: SlashMenuProps): React.ReactElement {
  const menuRef = useRef<HTMLDivElement>(null);
  // The menu scrolls, so arrow keys must bring the highlighted row into view.
  useEffect(() => {
    menuRef.current?.children[activeIndex]?.scrollIntoView({ block: 'nearest' });
  }, [activeIndex]);
  return (
    <div id="slash-menu" ref={menuRef} role="listbox" aria-label="Slash commands">
      {matches.map((command, index) => {
        const enabled = runnable(command);
        const description = enabled
          ? command.description
          : 'Unavailable while the agent is generating.';
        return (
          <button
            key={`${command.id}-${command.trigger}`}
            type="button"
            disabled={!enabled}
            title={description}
            className={`slash-item${index === activeIndex ? ' selected' : ''}${
              enabled ? '' : ' disabled'
            }`}
            onMouseDown={(event) => event.preventDefault()}
            onClick={() => runCommand(command)}
          >
            <span className="slash-trigger">/{command.trigger}</span>
            <span className="slash-title">{command.title}</span>
            <span className="slash-description">{description}</span>
          </button>
        );
      })}
    </div>
  );
}

interface PromptLaneProps {
  clankerMode: boolean;
  onRunSlashCommand: (commandId: SlashCommand['id'], approvalAction?: 'reset') => void;
  remote: { transports: string[]; paired: boolean };
  onAttach: () => void;
  models: ModelEntry[];
  activeModel: string | null;
  onModelChange: (name: string | null) => void;
  modelPickerDisabled: boolean;
  showStop: boolean;
  canSend: boolean;
  streaming: boolean;
  onCancel: () => void;
  onSubmit: () => void;
  voiceEnabled: boolean;
  voiceMode: VoiceGestureMode;
  voiceState?: VoiceConversationState | undefined;
  /** The context budget; undefined renders no bar. First in the lane's end. */
  budget?: TokenBudgetProps | undefined;
  onStartVoice: () => void;
  onStopVoice: () => void;
}

function PromptLane({
  clankerMode,
  onRunSlashCommand,
  remote,
  onAttach,
  models,
  activeModel,
  onModelChange,
  modelPickerDisabled,
  showStop,
  canSend,
  streaming,
  onCancel,
  onSubmit,
  voiceEnabled,
  voiceMode,
  voiceState,
  budget,
  onStartVoice,
  onStopVoice,
}: PromptLaneProps): React.ReactElement {
  return (
    <div id="prompt-lane">
      <div className="lane-start">
        <button
          id="attach-btn"
          type="button"
          title="Attach files — or drop them here, or paste a screenshot. Images up to 10 MiB, text and code up to 2 MiB, 10 files / 25 MiB per message."
          aria-label="Attach files"
          onClick={onAttach}
        >
          <PaperclipIcon />
        </button>
        <RemoteChip transports={remote.transports} paired={remote.paired} />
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
          onMouseDown={(event) => event.preventDefault()}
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
        {budget && <TokenBudget {...budget} />}
        {voiceEnabled && (
          <MicButton
            mode={voiceMode}
            state={voiceState?.state ?? 'idle'}
            error={voiceState?.error}
            onStart={onStartVoice}
            onStop={onStopVoice}
          />
        )}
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
          <button
            id="btn-send"
            type="button"
            onClick={onSubmit}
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
  );
}

interface InputRowViewProps {
  dragging: boolean;
  onDragEnter: React.DragEventHandler<HTMLDivElement>;
  onDragOver: React.DragEventHandler<HTMLDivElement>;
  onDragLeave: React.DragEventHandler<HTMLDivElement>;
  onDrop: React.DragEventHandler<HTMLDivElement>;
  showSlashMenu: boolean;
  slashMatches: SlashCommand[];
  activeIndex: number;
  runnable: (command: SlashCommand) => boolean;
  runSlashCommand: (command: SlashCommand) => void;
  files: AttachmentsApi;
  clearAttachments: () => void;
  text: string;
  placeholder: string;
  textareaRef: React.RefObject<HTMLTextAreaElement | null>;
  onTextChange: React.ChangeEventHandler<HTMLTextAreaElement>;
  onKeyDown: React.KeyboardEventHandler<HTMLTextAreaElement>;
  onPaste: React.ClipboardEventHandler<HTMLTextAreaElement>;
  clankerMode: boolean;
  onRunSlashCommand: PromptLaneProps['onRunSlashCommand'];
  remote: PromptLaneProps['remote'];
  onAttach: PromptLaneProps['onAttach'];
  models: ModelEntry[];
  activeModel: string | null;
  onModelChange: PromptLaneProps['onModelChange'];
  modelPickerDisabled: boolean;
  showStop: boolean;
  canSend: boolean;
  streaming: boolean;
  onCancel: () => void;
  onSubmit: () => void;
  voiceEnabled: boolean;
  voiceMode: VoiceGestureMode;
  voiceState?: VoiceConversationState | undefined;
  budget?: TokenBudgetProps | undefined;
  onStartVoice: () => void;
  onStopVoice: () => void;
  fileInputRef: React.RefObject<HTMLInputElement | null>;
  onFileChange: React.ChangeEventHandler<HTMLInputElement>;
}

export function InputRowView(props: InputRowViewProps): React.ReactElement {
  return (
    <div
      id="input-row"
      className={props.dragging ? 'dropping' : undefined}
      onDragEnter={props.onDragEnter}
      onDragOver={props.onDragOver}
      onDragLeave={props.onDragLeave}
      onDrop={props.onDrop}
    >
      {props.dragging && (
        <div id="drop-overlay" aria-hidden="true">
          <span>Drop files to attach</span>
        </div>
      )}
      {props.showSlashMenu && (
        <SlashMenu
          matches={props.slashMatches}
          activeIndex={props.activeIndex}
          runnable={props.runnable}
          runCommand={props.runSlashCommand}
        />
      )}
      <AttachmentTray
        attachments={props.files.attachments}
        totalBytes={props.files.totalBytes}
        errors={props.files.errors}
        onRemove={props.files.remove}
        onClear={props.clearAttachments}
        onDismissErrors={props.files.dismissErrors}
      />
      <div id="prompt-area">
        <div id="prompt-shell" className={props.clankerMode ? 'clanker-armed' : undefined}>
          <textarea
            ref={props.textareaRef}
            id="prompt"
            value={props.text}
            placeholder={props.placeholder}
            onChange={props.onTextChange}
            onKeyDown={props.onKeyDown}
            onPaste={props.onPaste}
            rows={2}
          />
          <PromptLane
            clankerMode={props.clankerMode}
            onRunSlashCommand={props.onRunSlashCommand}
            remote={props.remote}
            onAttach={props.onAttach}
            models={props.models}
            activeModel={props.activeModel}
            onModelChange={props.onModelChange}
            modelPickerDisabled={props.modelPickerDisabled}
            showStop={props.showStop}
            canSend={props.canSend}
            streaming={props.streaming}
            onCancel={props.onCancel}
            onSubmit={props.onSubmit}
            voiceEnabled={props.voiceEnabled}
            voiceMode={props.voiceMode}
            voiceState={props.voiceState}
            budget={props.budget}
            onStartVoice={props.onStartVoice}
            onStopVoice={props.onStopVoice}
          />
        </div>
        <input
          ref={props.fileInputRef}
          type="file"
          accept={ATTACHMENT_ACCEPT}
          multiple
          style={{ display: 'none' }}
          onChange={props.onFileChange}
        />
      </div>
    </div>
  );
}

function SendIcon(): React.ReactElement {
  return (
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
}

function StopIcon(): React.ReactElement {
  return (
    <svg width="11" height="11" viewBox="0 0 11 11" fill="currentColor" aria-hidden="true">
      <rect x="1" y="1" width="9" height="9" rx="1.5" />
    </svg>
  );
}

function PaperclipIcon(): React.ReactElement {
  return (
    <svg width="14" height="14" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true">
      <path d="M4.5 3a2.5 2.5 0 0 1 5 0v9a1.5 1.5 0 0 1-3 0V5a.5.5 0 0 1 1 0v7a.5.5 0 0 0 1 0V3a1.5 1.5 0 1 0-3 0v9a2.5 2.5 0 0 0 5 0V5a.5.5 0 0 1 1 0v7a3.5 3.5 0 1 1-7 0z" />
    </svg>
  );
}

function RemoteChip({
  transports,
  paired,
}: {
  transports: string[];
  paired: boolean;
}): React.ReactElement | null {
  if (transports.length === 0) return null;
  const via = transports.join(' · ');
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
