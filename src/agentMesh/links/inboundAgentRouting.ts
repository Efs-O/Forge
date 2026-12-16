import type { AgentLink, AgentSender, AgentSenderMetadata, AgentKind } from './chatAgentLinks';
import {
  addChatForSession,
  agentDisplayName,
  findSessionChatIn,
  get,
  link,
  touch,
} from './chatAgentLinks';
import type { SidebarRuntime, ConversationRuntime } from '../../sidebar/conversation/sessionTypes';
import { isUntitled } from '../../chat/conversationTitle';

/** Route inbound messages among chats linked to an agent session.
 * Default targets the last addressed chat; `--to` may use, link, or take over a
 * chat — a link of this kind held by another session is replaced, never refused.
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
  /**
   * The link this message replaced: the chat held a link of this kind for a
   * different session, and `--to` took it over instead of refusing. Admission
   * shows the takeover notice on the target with it.
   */
  replacedLink?: AgentLink | undefined;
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

function createInboundLink(
  sender: AgentSender,
  chat: ConversationRuntime,
  cwd: string | undefined,
): AgentLink {
  if (!cwd) throw new Error('An open workspace folder is required to link this inbound session.');
  const now = Date.now();
  return {
    ...sender,
    cwd,
    // A titled chat gives the link its name: `who` already prints
    // `<kind> · <title>` and the chip already shows the kind, so a kind prefix
    // here would double it. An untitled — or blank — chat keeps the session
    // naming, because there is no name to use yet.
    title:
      !chat.title.trim() || isUntitled(chat.title)
        ? `${agentDisplayName(sender.kind)} session ${sender.sessionId.slice(0, 8)}`
        : chat.title,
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
  return link(chat, createInboundLink(sender, chat, cwd));
}

function makeTarget(
  chat: ConversationRuntime,
  sender: AgentSender,
  linked: AgentLink,
  alsoLinkedFrom?: { conversationId: string; title: string },
  replacedLink?: AgentLink | undefined,
): InboundAgentTarget {
  return {
    conversationId: chat.id,
    title: chat.title,
    sender: { kind: sender.kind, sessionId: sender.sessionId, title: linked.title },
    link: linked,
    ...(alsoLinkedFrom ? { alsoLinkedFrom } : {}),
    ...(replacedLink ? { replacedLink } : {}),
  };
}

export async function resolveInboundAgentTarget(
  deps: InboundAgentRoutingDeps,
  requireRoom?: InboundChatRoomCheck,
): Promise<InboundAgentTarget> {
  const { sidebar, sender, selection } = deps;
  const all = conversations(sidebar);
  // Newest first, but only chats this window actually holds: the index is
  // shared across windows, so the session's current chat may live in another
  // one and this window must still be able to act on its own chat.
  const ownerId = findSessionChatIn(sender.sessionId, sender.kind, (id, kind) => {
    const chat = all.find((item) => item.id === id);
    return chat ? get(chat, kind) : undefined;
  });
  const owner = ownerId ? all.find((chat) => chat.id === ownerId) : undefined;

  // A stale index entry — the session's chat lives in another window, or was
  // dropped — no longer refuses: the message falls through to the `--to` and
  // active-chat routing below, which link what this window holds.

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
  // Nothing is refused here any more. A chat holding this kind's link for a
  // different session takes it over: `link()` below replaces the link and frees
  // the old session's index entry, and the old link rides out on the target as
  // `replacedLink` so admission can show the takeover notice on this chat.
  // Being linked to a different chat of the same session was never a refusal —
  // that is the whole point of `--to` after `say --new`.
  // Asked before the restore and the link below, which are the first state this
  // changes, so a refusal leaves nothing behind.
  await requireRoom?.({ conversationId: selected.id });
  const chat = sidebar.conversations.some((item) => item.id === selected.id)
    ? selected
    : requireChat(deps.restoreChat(selected.id), `chat "${selected.title}"`);
  // The link is read AFTER the room check and the restore: another session can
  // take the chat over, or unlink it, while the room is asked. A read from
  // before the await would touch another session's link back with no takeover
  // notice, or throw on a chat unlinked in the meantime.
  const current = get(chat, sender.kind);
  const replacedLink = current && current.sessionId !== sender.sessionId ? current : undefined;
  const linked =
    current?.sessionId === sender.sessionId
      ? touch(chat, sender.kind)
      : linkNewSender(sender, chat, deps.workspaceRoot);
  // Every path changed this chat's link: `touch` makes it the chat the
  // session addresses next, and a fresh link has to be saved to survive.
  deps.persist();
  return makeTarget(chat, sender, linked, undefined, replacedLink);
}

/** No `--new`, no `--to`, and this session has a chat: the message goes back
 *  where it came from, restoring it first when it is archived. */
async function routeToOwnersChat(
  deps: InboundAgentRoutingDeps,
  requireRoom: InboundChatRoomCheck | undefined,
  owner: ConversationRuntime,
): Promise<InboundAgentTarget> {
  const { sidebar, sender } = deps;
  // `findSessionChatIn` only proved the link matched at entry; the room check
  // is async and a takeover can move it while that await is in flight. The
  // link is therefore re-checked AFTER the await, in both branches, and a moved
  // link falls through to the first-message routing instead of landing this
  // message in the taken-over chat with a stale link.
  if (sidebar.conversations.some((item) => item.id === owner.id)) {
    // Nothing here changes state, but the message still needs a chat it may
    // run in, so the room is asked before the chat is handed over.
    await requireRoom?.({ conversationId: owner.id });
    const linked = get(owner, sender.kind);
    if (!linked || linked.sessionId !== sender.sessionId)
      return routeToActiveChat(deps, requireRoom);
    return makeTarget(owner, sender, linked);
  }
  // The link is re-checked after the room check and BEFORE the restore, so a
  // takeover that moved it never reopens a stray tab the message does not run
  // in. The restored runtime is the same persisted chat, so one read covers it.
  await requireRoom?.({ conversationId: owner.id });
  const linked = get(owner, sender.kind);
  if (!linked || linked.sessionId !== sender.sessionId) return routeToActiveChat(deps, requireRoom);
  // Restoring an archived chat is a side effect: asked after the checks, so a
  // refusal leaves the chat archived, the way it says it does.
  const chat = requireChat(deps.restoreChat(owner.id), `chat "${owner.title}"`);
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
    // Re-read after the room check: another session can link the active chat
    // while it is asked, and that link must ride out as `replacedLink` so the
    // takeover notice names it instead of being silently overwritten.
    const current = get(active, sender.kind);
    const replacedLink = current && current.sessionId !== sender.sessionId ? current : undefined;
    const linked = linkNewSender(sender, active, deps.workspaceRoot);
    deps.persist();
    return makeTarget(active, sender, linked, undefined, replacedLink);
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

/** The notice shown on a chat another session of the same kind took over: the
 *  new link's title, and the old session's id it replaced. */
export function formatTakeoverNotice(
  kind: AgentKind,
  newLink: AgentLink,
  replacedLink: AgentLink,
): string {
  return `${agentDisplayName(kind)} session "${newLink.title}" now talks with this chat; it replaced session ${replacedLink.sessionId.slice(0, 8)}.`;
}
