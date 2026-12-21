import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  agentDisplayName,
  type AgentLink,
  type AgentLinks,
  type AgentKind,
} from '../../../src/agentMesh/links/chatAgentLinks';
import { shortChatTitle } from '../../../src/chat/chatMessageText';
import { ForgeChipOverflow } from './ForgeChipOverflowMenu';

/**
 * Forge chat chips the header shows before a `+N` chip opens a menu for the
 * rest. A named constant, not a config field: it bounds header growth only.
 * Agent chips are never capped and never moved into the menu.
 */
const MAX_FORGE_CHIPS = 6;

interface Props {
  title: string;
  workFolder?: string | undefined;
  /** Absent when there is no conversation to rename; the title is then plain text. */
  onRename?: ((title: string) => void) | undefined;
}

interface ControlsProps {
  historyExpanded: boolean;
  onNew: () => void;
  onToggleHistory: () => void;
  agentLinks?: AgentLinks | undefined;
  onUnlinkAgent: (kind: AgentKind) => void;
  /**
   * The open chats this one exchanges `message_chat` messages with. They are not
   * linked sessions, so their chip has no Unlink: it disappears when either
   * side closes. Computed on the host per tab projection.
   */
  messagedChats?: { id: string; title: string }[] | undefined;
  /** Switch the panel to that chat; the same handler the history list uses. */
  onOpenChat?: (id: string) => void;
}

function ChatHeaderTitle({
  title,
  editing,
  inputRef,
  onRename,
  onCommit,
  onEdit,
  onCancel,
}: {
  title: string;
  editing: boolean;
  inputRef: React.RefObject<HTMLInputElement | null>;
  onRename: Props['onRename'];
  onCommit: () => void;
  onEdit: () => void;
  onCancel: () => void;
}): React.ReactElement {
  if (editing)
    return (
      <input
        ref={inputRef}
        id="chat-header-title-input"
        defaultValue={title}
        aria-label="Conversation title"
        autoFocus
        onBlur={onCommit}
        onKeyDown={(e) => {
          if (e.key === 'Enter') {
            e.preventDefault();
            onCommit();
          } else if (e.key === 'Escape') {
            e.preventDefault();
            onCancel();
          }
        }}
      />
    );
  if (onRename)
    return (
      <button
        id="chat-header-title"
        type="button"
        title={`${title}\nClick to rename`}
        onClick={onEdit}
      >
        {title}
      </button>
    );
  return (
    <span id="chat-header-title" title={title}>
      {title}
    </span>
  );
}

function AgentLinksStrip({
  links,
  chats,
  onUnlinkAgent,
  onOpenChat,
}: {
  links: AgentLink[];
  chats: { id: string; title: string }[];
  onUnlinkAgent: (kind: AgentKind) => void;
  onOpenChat: ControlsProps['onOpenChat'];
}): React.ReactElement | null {
  if (links.length === 0 && chats.length === 0) return null;
  const visible = chats.slice(0, MAX_FORGE_CHIPS);
  const hidden = chats.slice(MAX_FORGE_CHIPS);
  return (
    <div id="agent-links-strip" aria-label="Linked agents and chats">
      {links.map((item) => (
        <div
          className={`agent-link-group agent-link-${item.kind}`}
          key={item.kind}
          aria-label={`${agentDisplayName(item.kind)} linked`}
          title={`${item.title}\nLast used ${new Date(item.lastUsedAt).toLocaleString()}`}
        >
          <span className="agent-link-name">{agentDisplayName(item.kind)}</span>
          <span className="agent-link-state">Linked</span>
          <button
            type="button"
            aria-label={`Unlink ${agentDisplayName(item.kind)}`}
            title={`Unlink ${agentDisplayName(item.kind)}`}
            onClick={() => onUnlinkAgent(item.kind)}
          >
            Unlink
          </button>
        </div>
      ))}
      {visible.map((chat) => (
        <button
          type="button"
          className="agent-link-group agent-link-forge"
          key={chat.id}
          aria-label={`Open chat ${chat.title}`}
          title={`${chat.title}\n${chat.id}`}
          onClick={() => onOpenChat?.(chat.id)}
        >
          <span className="agent-link-name">Forge</span>
          <span className="agent-link-state">{shortChatTitle(chat.title)}</span>
        </button>
      ))}
      {hidden.length > 0 && <ForgeChipOverflow hidden={hidden} onOpenChat={onOpenChat} />}
    </div>
  );
}

function ChatHeaderActions({
  historyExpanded,
  onToggleHistory,
  onNew,
}: Pick<ControlsProps, 'historyExpanded' | 'onToggleHistory' | 'onNew'>): React.ReactElement {
  return (
    <div id="chats-toolbar-actions">
      <button
        id="history-toolbar-btn"
        type="button"
        aria-label="Conversation history"
        aria-expanded={historyExpanded}
        title="History"
        onClick={onToggleHistory}
      >
        ◷
      </button>
      <button id="tab-new-btn" type="button" title="New chat" aria-label="New chat" onClick={onNew}>
        ＋
      </button>
    </div>
  );
}

export function ChatHeader({ title, workFolder, onRename }: Props): React.ReactElement {
  const [editing, setEditing] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (editing) inputRef.current?.select();
  }, [editing]);

  const commit = useCallback((): void => {
    const next = inputRef.current?.value ?? '';
    // Unchanged or blank is a cancel, matching the history panel's rename.
    if (next.trim() && next !== title) onRename?.(next);
    setEditing(false);
  }, [onRename, title]);

  return (
    <header id="chat-header" aria-label="Current conversation">
      <ChatHeaderTitle
        title={title}
        editing={editing}
        inputRef={inputRef}
        onRename={onRename}
        onCommit={commit}
        onEdit={() => setEditing(true)}
        onCancel={() => setEditing(false)}
      />
      {workFolder && (
        <span id="work-folder-badge" title={workFolder}>
          {workFolder.split(/[\\/]/u).filter(Boolean).at(-1)}
        </span>
      )}
    </header>
  );
}

/**
 * The top bar's controls: the links strip and the toolbar actions as two
 * siblings in a fragment, no wrapper element. Both stay direct flex children
 * of `#forge-header`, so the wrap rules there (`order`, `flex-basis`) can move
 * the strip to a second row without touching the buttons (layout.css,
 * chat-header.css). Sits in `Header`'s `controls` slot.
 */
export function ChatHeaderControls({
  historyExpanded,
  onNew,
  onToggleHistory,
  agentLinks,
  onUnlinkAgent,
  messagedChats,
  onOpenChat,
}: ControlsProps): React.ReactElement {
  const links = Object.values(agentLinks ?? {}).filter((item) => item !== undefined);
  const chats = messagedChats ?? [];
  return (
    <>
      <AgentLinksStrip
        links={links}
        chats={chats}
        onUnlinkAgent={onUnlinkAgent}
        onOpenChat={onOpenChat}
      />
      <ChatHeaderActions
        historyExpanded={historyExpanded}
        onToggleHistory={onToggleHistory}
        onNew={onNew}
      />
    </>
  );
}
