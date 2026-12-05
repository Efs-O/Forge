/**
 * The `board_post` wake path: deliver a board message to a chat this window
 * holds, or to one in another window, burning the same send / idle-wake
 * counters `message_chat` burns and answering with the same sentences.
 *
 * Split out of `messageChatTool.ts` for the clone-ready function wave
 * (`docs/plans/CLONE_READY_PLAN.md`, set T3): `makeMessageChatTool` was 400
 * code lines because it held a second dispatcher beside `message_chat`'s five
 * actions — one that reaches the delivery machinery without going through the
 * tool's schema, because `board_post` names its target itself. Nothing on this
 * path changed text, order or side effect.
 */

import type { ForgeConfig } from '../config/types';
import {
  chatRefs,
  closedChatHint,
  closedChatRefs,
  resolveChatReference,
} from './chatMessageResolver';
import { localSend } from './messageChatLocalSend';
import { peerSend } from './messageChatPeerActions';
import { discoverPeers, type PeerContext } from './messageChatPeers';
import { resolvePeerTarget } from './messageChatPeerTarget';
import { listRefusal } from './messageChatToolFormatting';
import {
  pruneMessageChatWindow,
  type MessageChatActionSidebar,
  type MessageChatWindow,
} from './messageChatShared';
import {
  buildMessageChatBaseContext,
  messageChatNewChatsPerHour,
  type MessageChatUniverse,
} from './messageChatCall';

/** What the wake path needs from the tool: the sidebar seam, the owner's
 *  new-chat dial, this window's rolling windows, and how to reach the others. */
export interface BoardWakeDeps {
  getSidebar: () => MessageChatActionSidebar | undefined;
  getConfig?: (() => ForgeConfig) | undefined;
  now: () => number;
  windowFor: (senderId: string) => MessageChatWindow;
  peerContext: () => PeerContext | undefined;
  listPeers: typeof discoverPeers;
}

/** Build the wake path for one tool instance, so its rolling windows stay the
 *  ones `message_chat` counts against: a `board_post` wake and a send share a
 *  sender's budget. */
export function createBoardWaker(
  deps: BoardWakeDeps,
): (targetId: string, text: string, senderId: string, signal?: AbortSignal) => Promise<string> {
  return async (targetId, text, senderId, signal) => {
    const sidebar = deps.getSidebar();
    if (!sidebar)
      return 'Error: message_chat needs the Forge sidebar to be open. Open it and retry.';
    const hostFacade = sidebar.getHostFacade();
    const status = hostFacade.status();
    const chats = chatRefs(status);
    const closed = closedChatRefs(status);
    const sender = chats.find((chat) => chat.id === senderId);
    if (!sender)
      return 'Error: the chat running board_post is no longer open. Retry from an open chat.';
    const window = deps.windowFor(senderId);
    const at = deps.now();
    pruneMessageChatWindow(window, at);
    const universe: MessageChatUniverse = {
      sidebar,
      hostFacade,
      status,
      chats,
      closed,
      selfId: senderId,
      sender,
      ...(signal ? { signal } : {}),
    };
    const base = buildMessageChatBaseContext(
      universe,
      window,
      at,
      messageChatNewChatsPerHour(deps.getConfig),
    );
    const local = resolveChatReference(targetId, chats, senderId);
    if (local.ok) {
      return localSend({
        ...base,
        message: text,
        target: local.chat,
        hostFacade,
        say: (result) => result,
      });
    }
    const peer = await resolvePeerTarget(targetId, deps.peerContext(), deps.listPeers, signal);
    if ('chat' in peer) {
      return peerSend({
        ...base,
        message: text,
        target: peer.chat,
        selfWorkspace: peer.selfWorkspace,
      });
    }
    if ('refusal' in peer) return listRefusal(peer.refusal, chats, senderId);
    return listRefusal(
      `Error: ${local.reason}${closedChatHint(local, targetId, closed, senderId)}${'note' in peer ? peer.note : ''}`,
      chats,
      senderId,
    );
  };
}
