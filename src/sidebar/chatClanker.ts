/**
 * Where a chat's Clanker mode lives: one field on the conversation record
 * (`conversation.clanker`), not a window-wide key, because the mode is a property of
 * one conversation. It used to be `workspaceState['forge.clankerMode']`, which meant
 * arming one chat armed every tab in the window — including a tab that had taken in
 * a page its owner never approved — and the owner could not see which chat was armed
 * without reading every banner. The key is cleared once at startup so a value set by
 * an older Forge does not linger in the workspace.
 *
 * The queue (`ToolApprovalService.ts`) is still the sole writer and the one that
 * announces, but it reads and writes through the pair this module builds, so the
 * record is the only copy that has to be right: a tab restored from the archive
 * mid-window keeps the mode its owner armed because the flag travels with its record,
 * and a window reload is not a reset for the same reason. Every chat starts off,
 * because a record written before this field exists has none.
 */
import type { ForgeConfig } from '../config/types';
import type { ConversationRuntime } from './conversation/sessionTypes';

/** The queue's view of the flags: read what a chat's record says, and write it. */
export interface ChatClankerRecords {
  read: (conversationId: string) => boolean | undefined;
  write: (conversationId: string, on: boolean) => void;
}

/** The pair, built over the lookup that resolves a chat id to its record. Passing the
 *  lookup rather than the conversations keeps this independent of who holds them: the
 *  window's lookup is set after construction, so the pair is bound to a function that
 *  may not have an answer yet.
 */
export function chatClankerRecords(
  lookup: (conversationId: string) => ConversationRuntime | undefined,
): ChatClankerRecords {
  return {
    read: (conversationId) => lookup(conversationId)?.clanker,
    write: (conversationId, on) => {
      const conversation = lookup(conversationId);
      // A chat this window cannot see has no record to write, and an armed chat it
      // cannot see would answer nothing anyway: the flag is stored where the chat is.
      if (conversation) {
        conversation.clanker = on;
      }
    },
  };
}

/** Whether this chat's record says it is armed — the answer for surfaces that report
 *  the mode without going through the queue, so they cannot disagree with it. */
export function chatClankerOn(conversation: ConversationRuntime | undefined): boolean {
  return conversation?.clanker === true;
}

/** `/clear` clears the flag with the history it was armed for, the way
 *  `clearChatRules` clears the keys earned on that history. Written as `false` rather
 *  than deleted so the open-chat signature sees the change and the save cannot skip
 *  it. Turning the mode off by hand revokes nothing; this is not turning it off, it is
 *  the chat ending. */
export function clearChatClanker(conversation: ConversationRuntime): void {
  conversation.clanker = false;
}

/** The one notice an owner-opened chat shows when the owner's switch armed it. Not
 *  the `/clanker` text: this chat was not armed by hand, so the line has to say where
 *  the arming came from and how to undo it in this chat. */
export const NEW_CHAT_CLANKER_NOTICE =
  '\n> 💥 **Clanker Mode ON** — every new chat starts this way (policy.yaml approvals.clanker_new_chats). `/clanker` turns it off for this chat.\n';

/** The owner's switch, read from the live config. It comes from `policy.yaml`, so it
 *  is read at open time: turning it on or off changes the chats opened afterwards, and
 *  never a chat already open (plan `CLANKER_NEW_CHATS_DEFAULT_PLAN.md`, decision 6). */
export function clankerNewChatsFor(config: ForgeConfig): boolean {
  return config.approvals?.clanker_new_chats === true;
}

/** What a chat-open path knows before it can ask whether the chat it is about to
 *  open should start armed. */
export interface NewChatClankerRequest {
  /** The owner switch: `approvals.clanker_new_chats` in `~/.forge/policy.yaml`. Absent means off. */
  clankerNewChats: boolean;
  /** The chat that opened this one. Set only when a TOOL opened it (`message_chat action:"new"`);
   *  a chat the owner opened — button, `/new`, Telegram, the bus, local setup — has none. */
  openedBy?: string;
  /** `clanker: false` — the one way a tool takes away the inheritance it would otherwise get. */
  clankerRefused?: boolean;
  /** Whether the chat that opened this one is armed. */
  parentArmed?: boolean;
}

/** The whole arming rule for a chat about to be opened, in one place so the open
 *  paths cannot drift apart. A tool-opened worker keeps the rule it has always had:
 *  it runs under the rules of the chat that opened it, and only an owner-armed chat
 *  can pass Clanker on. A chat the OWNER opens follows the switch, which is the only
 *  thing that can arm it — nothing here reads what another chat left behind. */
export function shouldArmNewChatClanker(request: NewChatClankerRequest): boolean {
  if (request.openedBy) return request.clankerRefused !== true && request.parentArmed === true;
  return request.clankerNewChats;
}

/** How the decision is carried out. `setClankerMode` is the queue's writer, so the
 *  record, the banner, the turn-context line and the approvals all agree; the notice
 *  goes to that chat alone. `ForgeHostFacade` satisfies this, which is why the new-chat
 *  button can hand it the facade and get its record saved by the same call. */
export interface NewChatClankerWriter {
  setClankerMode: (conversationId: string, on: boolean) => void;
  showConversationNotice: (conversationId: string, message: string) => void;
}

/** Arm a freshly opened chat if the rule says so, and show its one notice. Returns
 *  whether it ended armed, so a `/clear` knows not to announce a momentary off the
 *  chat never settles for. A worker that inherited from its parent gets no notice: the
 *  switch did not open it, and the chat that opened it already says what it is.
 *  A chat at the cap was never created, so there is nothing to arm. */
export function armNewChatClanker(
  conversation: ConversationRuntime | undefined,
  request: NewChatClankerRequest,
  writer: NewChatClankerWriter,
): boolean {
  if (!conversation || !shouldArmNewChatClanker(request)) return false;
  writer.setClankerMode(conversation.id, true);
  if (!request.openedBy) writer.showConversationNotice(conversation.id, NEW_CHAT_CLANKER_NOTICE);
  return true;
}
