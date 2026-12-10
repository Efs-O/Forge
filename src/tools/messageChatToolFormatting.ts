import { formatChatMessage } from '../chat/chatMessageText';
import { formatChatId, formatChatList, type ChatRef } from './chatMessageResolver';
import type { MessageChatDeliveryResult } from './messageChatShared';

/** Add the actionable list to a message_chat refusal. */
export function listRefusal(message: string, chats: ChatRef[], selfId: string): string {
  return `${message}\n\n${formatChatList(chats, selfId)}`;
}

/** Format a local tell with an id that remains unambiguous in this tab set. */
export function messageFrom(sender: ChatRef, chats: ChatRef[], text: string): string {
  const senderId = formatChatId(sender.id, chats);
  return formatChatMessage(sender.title, senderId, text);
}

/** The three sentences a `steer` to a chat in ANOTHER window can earn.
 *  `confirmedTurn` is that window's own proof that releasing the steer began a
 *  turn. Absent (an older build answers `steered: false` with no field of its
 *  own) or false means the message is waiting in that window's queue, and the
 *  sender must not promise a turn that has not begun: a lane that believes every
 *  chat it steered is held runs its heavy gate against a lane that never
 *  stopped, and the hold arrives nineteen minutes late. */
export function formatPeerSteerResult(
  name: string,
  result: MessageChatDeliveryResult,
  confirmedTurn: boolean,
): string {
  if (result.kind === 'tell') {
    return `Interrupted ${name}: its turn was stopped and your steering message runs next, at the front of its queue. Do not resend.`;
  }
  if (result.kind === 'turn') {
    return confirmedTurn
      ? `Steered ${name} (idle): your message started a turn there.`
      : `Steered ${name} (idle, in another window): your message is queued there and is read when that chat next runs; it did not start a turn now. Do not resend; check with \`list\` or \`view\`.`;
  }
  return `Steered ${name}, but its answer was lost before it could confirm; it may have been interrupted already. Do not resend; check with \`list\` or \`view\`.`;
}
