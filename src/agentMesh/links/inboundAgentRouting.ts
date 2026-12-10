import type { AgentLink, AgentSender, AgentSenderMetadata, AgentKind } from './chatAgentLinks';
import {
  addChatForSession,
  agentDisplayName,
  chatsForSession,
  findSessionChatIn,
  get,
  link,
  touch,
} from './chatAgentLinks';
import type { SidebarRuntime, ConversationRuntime } from '../../sidebar/conversation/sessionTypes';
import { isUntitled } from '../../chat/conversationTitle';

/** Route inbound messages among chats linked to an agent session.
 * Default targets the last addressed chat; `--to` may use or link an unlinked chat, but refuses conflicts.
 * `--new` adds a link. Resolve choices against this window's chat list, not the process-wide index alone.
 */
export interface InboundAgentSelection {
  conversationId?: string;
  runningConversationId?: string;
  newChat?: boolean;
  workFolder?: string;
}

export interface InboundAgentTarget {
  conversationId: string;
  title: string;
  sender: AgentSenderMetadata;
  link: AgentLink;
  /**
   * The chat this session was addressing when it asked for a new one. It keeps
   * its link, so the notice is written on it and `--to` still reaches it.
   */
  alsoLinkedFrom?: { conversationId: string; title: string };
}

/** The one wording for a requested chat id this window does not hold (say, status, view, stop). */
export function chatNotOpenHereMessage(conversationId: string): string {
  return `Forge chat "${conversationId}" is not open in this window. If it is open in another Forge window, send from a session linked there.`;
}

/** A requested chat id that this VS Code window does not currently hold. */
export class InboundAgentChatNotOpenError extends Error {
  constructor(readonly conversationId: string) {
    super(chatNotOpenHereMessage(conversationId));
  }
}

export interface InboundAgentRoutingDeps {
  sidebar: SidebarRuntime;
  sender: AgentSender;
  selection: InboundAgentSelection;
  workspaceRoot?: string;
  createChat(): ConversationRuntime | undefined;
  restoreChat(id: string): ConversationRuntime | undefined;
  persist(): void;
}

/** The chat the routing has settled on, before anything is done to it: the chat
 *  the message will run in, or `newChat` when a chat will be created for it. */
export type InboundChatChoice =
  | { conversationId: string; newChat?: undefined }
  | { newChat: true; conversationId?: undefined };

/** Asked to let the message into that chat BEFORE the routing touches anything,
 *  and it throws to refuse. The refusal an agent gets says "Nothing was opened
 *  or queued", so the check has to run before this function creates, restores,
 *  links or persists a chat — otherwise a refusal leaves an orphan chat behind.
 *  Absent means no check: an owner-facing caller never refuses. */
export type InboundChatRoomCheck = (chat: InboundChatChoice) => Promise<void>;

function conversations(sidebar: SidebarRuntime): ConversationRuntime[] {
  return [...sidebar.conversations, ...sidebar.history];
}

function byId(sidebar: SidebarRuntime, id: string): ConversationRuntime | undefined {
  return conversations(sidebar).find((conversation) => conversation.id === id);
}

function requireChat(chat: ConversationRuntime | undefined, label: string): ConversationRuntime {
  if (!chat) throw new Error(`Forge could not open ${label}.`);
  return chat;
}

function createInboundLink(sender: AgentSender, cwd: string | undefined): AgentLink {
  if (!cwd) throw new Error('An open workspace folder is required to link this inbound session.');
  const now = Date.now();
  return {
    ...sender,
    cwd,
    title: `${agentDisplayName(sender.kind)} session ${sender.sessionId.slice(0, 8)}`,
    linkedAt: now,
    lastUsedAt: now,
    origin: 'first-inbound',
  };
}

function linkNewSender(
  sender: AgentSender,
  chat: ConversationRuntime,
  cwd: string | undefined,
): AgentLink {
  return link(chat, createInboundLink(sender, cwd));
}

function makeTarget(
  chat: ConversationRuntime,
  sender: AgentSender,
  linked: AgentLink,
  alsoLinkedFrom?: { conversationId: string; title: string },
): InboundAgentTarget {
  return {
    conversationId: chat.id,
    title: chat.title,
    sender: { kind: sender.kind, sessionId: sender.sessionId, title: linked.title },
    link: linked,
    ...(alsoLinkedFrom ? { alsoLinkedFrom } : {}),
  };
}

export async function resolveInboundAgentTarget(
  deps: InboundAgentRoutingDeps,
  requireRoom?: InboundChatRoomCheck,
): Promise<InboundAgentTarget> {
  const { sidebar, sender, selection } = deps;
  const all = conversations(sidebar);
  const ownedIds = chatsForSession(sender.sessionId);
  // Newest first, but only chats this window actually holds: the index is
  // shared across windows, so the session's current chat may live in another
  // one and this window must still be able to act on its own chat.
  const ownerId = findSessionChatIn(sender.sessionId, sender.kind, (id, kind) => {
    const chat = all.find((item) => item.id === id);
    return chat ? get(chat, kind) : undefined;
  });
  const owner = ownerId ? all.find((chat) => chat.id === ownerId) : undefined;

  if (ownedIds.length > 0 && !owner)
    throw new Error(`The linked chat "${ownedIds[0]}" for ${sender.kind} is unavailable.`);

  if (selection.newChat) return routeToNewChat(deps, requireRoom, owner);
  const requestedId = selection.conversationId ?? selection.runningConversationId;
  if (requestedId) return routeToRequestedChat(deps, requireRoom, requestedId);
  if (owner) return routeToOwnersChat(deps, requireRoom, owner);
  return routeToActiveChat(deps, requireRoom);
}

/** `--new`: a chat of this session's own, keeping the one it was addressing
 *  linked as well. */
async function routeToNewChat(
  deps: InboundAgentRoutingDeps,
  requireRoom: InboundChatRoomCheck | undefined,
  owner: ConversationRuntime | undefined,
): Promise<InboundAgentTarget> {
  const { sender } = deps;
  // The chat does not exist yet, so the room is asked before it is opened.
  await requireRoom?.({ newChat: true });
  const chat = requireChat(deps.createChat(), 'a new chat');
  const linked = owner
    ? addChatForSession(owner, chat, sender.kind)
    : linkNewSender(sender, chat, deps.workspaceRoot);
  deps.persist();
  return makeTarget(
    chat,
    sender,
    linked,
    owner ? { conversationId: owner.id, title: owner.title } : undefined,
  );
}

/** `--to <chat>` (or `--to-running`): use the chat asked for, linking it to
 *  this session when nothing else of its kind already does. */
async function routeToRequestedChat(
  deps: InboundAgentRoutingDeps,
  requireRoom: InboundChatRoomCheck | undefined,
  requestedId: string,
): Promise<InboundAgentTarget> {
  const { sidebar, sender } = deps;
  const selected = byId(sidebar, requestedId);
  if (!selected) throw new InboundAgentChatNotOpenError(requestedId);
  const existing = get(selected, sender.kind);
  // The one thing still refused: this chat is somebody else's link of this
  // kind. Being linked to a different chat of the same session is not a
  // reason to refuse — that is the whole point of `--to` after `say --new`.
  if (existing && existing.sessionId !== sender.sessionId)
    throw new Error(`Chat "${selected.title}" already links a different ${sender.kind} session.`);
  // Asked after the two refusals above (a chat that does not exist, or is
  // somebody else's link, is a routing error, not a full server) and before
  // the restore and the link below, which are the first state this changes.
  await requireRoom?.({ conversationId: selected.id });
  const chat = sidebar.conversations.some((item) => item.id === selected.id)
    ? selected
    : requireChat(deps.restoreChat(selected.id), `chat "${selected.title}"`);
  const linked = existing
    ? touch(chat, sender.kind)
    : linkNewSender(sender, chat, deps.workspaceRoot);
  // Both paths changed this chat's link: `touch` makes it the chat the
  // session addresses next, and a fresh link has to be saved to survive.
  deps.persist();
  return makeTarget(chat, sender, linked);
}

/** No `--new`, no `--to`, and this session has a chat: the message goes back
 *  where it came from, restoring it first when it is archived. */
async function routeToOwnersChat(
  deps: InboundAgentRoutingDeps,
  requireRoom: InboundChatRoomCheck | undefined,
  owner: ConversationRuntime,
): Promise<InboundAgentTarget> {
  const { sidebar, sender } = deps;
  if (sidebar.conversations.some((item) => item.id === owner.id)) {
    const linked = get(owner, sender.kind);
    if (!linked || linked.sessionId !== sender.sessionId)
      throw new Error(`The link for ${sender.kind} session ${sender.sessionId} changed.`);
    // Nothing here changes state, but the message still needs a chat it may
    // run in, so the room is asked before the chat is handed over.
    await requireRoom?.({ conversationId: owner.id });
    return makeTarget(owner, sender, linked);
  }
  // Restoring an archived chat is a side effect: asked first, so a refusal
  // leaves the chat archived, the way it says it does.
  await requireRoom?.({ conversationId: owner.id });
  const chat = requireChat(deps.restoreChat(owner.id), `chat "${owner.title}"`);
  const linked = get(chat, sender.kind);
  if (!linked || linked.sessionId !== sender.sessionId)
    throw new Error(`The link for ${sender.kind} session ${sender.sessionId} changed.`);
  return makeTarget(chat, sender, linked);
}

/** First message from this session, and no chat of its own yet: it takes the
 *  active chat, or a new one when the active chat already links another session
 *  of this kind. */
async function routeToActiveChat(
  deps: InboundAgentRoutingDeps,
  requireRoom: InboundChatRoomCheck | undefined,
): Promise<InboundAgentTarget> {
  const { sidebar, sender } = deps;
  const active = byId(sidebar, sidebar.activeConversationId);
  if (!active) throw new Error('Forge has no active chat for this message.');
  if (!get(active, sender.kind)) {
    await requireRoom?.({ conversationId: active.id });
    const linked = linkNewSender(sender, active, deps.workspaceRoot);
    deps.persist();
    return makeTarget(active, sender, linked);
  }
  // The active chat already links a session of this kind, so this session needs
  // a chat of its own: asked before it is created, as `--new` is.
  await requireRoom?.({ newChat: true });
  const chat = requireChat(deps.createChat(), 'a new chat for this session');
  const linked = linkNewSender(sender, chat, deps.workspaceRoot);
  deps.persist();
  return makeTarget(chat, sender, linked);
}

export function formatAlsoLinkedNotice(kind: AgentKind, link: AgentLink, newTitle: string): string {
  // A chat opened for this message is still untitled here: its first prompt names it later.
  const destination = isUntitled(newTitle) ? 'a new chat' : `chat "${newTitle}"`;
  return `${agentDisplayName(kind)} session "${link.title}" started ${destination} as well; this chat keeps its link and stays reachable with --to.`;
}
