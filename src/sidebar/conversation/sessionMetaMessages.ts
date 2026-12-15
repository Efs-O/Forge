/** Host/webview wire shapes for sessions-panel rows.
 * Preserve `title_source` and `origin_agent`; display decisions belong to the webview.
 */
import type { TitleSource } from '../../chat/conversationTitle';
import type { AgentLinks } from '../../agentMesh/links/chatAgentLinks';
import type { MessagedChatRef } from '../../chat/chatMessageText';
import type { RemoteOriginChannel } from '../../remote/remoteInboundSchema';

/** Tab row mirrored for host + webview. */
export interface SessionTabMeta {
  id: string;
  title: string;
  workFolder?: string;
  createdAt: number;
  updatedAt: number;
  retention_activity_at?: number;
  keep_open?: boolean;
  messageCount?: number;
  active_model?: string;
  /** True while an agent turn is streaming in this conversation. */
  streaming?: boolean;
  /** Accumulated active-agent time for the tab badge. */
  active_time_ms?: number;
  agentLinks?: AgentLinks;
  /**
   * The other OPEN chats this one exchanges `message_chat` messages with, read
   * from both transcripts at each tab projection (`messagedChatsByConversation`,
   * `chatMessageText.ts`) — never stored. They are not *linked* CLI sessions: a
   * chat cannot be unlinked from them, so the header chip carries no Unlink, and
   * it disappears when either side closes.
   */
  messagedChats?: MessagedChatRef[];
  /** Who named this chat; `user` means a person typed it and it is shown verbatim. */
  title_source?: TitleSource;
  /** Who started it, when an agent-bus prompt did — the sender name as the bus wrote it. */
  origin_agent?: string;
  /** Who started it from a phone: stored at creation by a Telegram create site, never changed. */
  origin_channel?: RemoteOriginChannel;
  /** The conversation id that opened this chat through `message_chat` `new_chat`. */
  opened_by?: string;
  /** Whether the chat has Clanker armed; session sync restores the prompt-box colour. */
  clanker?: boolean;
  /**
   * The remote chat this conversation is bound to, read from the binding list
   * the eviction gate already consults — not a field of the conversation, and
   * never written anywhere. It answers "is this chat answering a phone now",
   * and the panel badges it Telegram; the stored `origin_channel` above answers
   * how the chat began. A chat a person later picked with `/chat` is bound too,
   * so the live badge says what is bound, not how it started.
   */
  bound_channel?: RemoteOriginChannel;
}

/** A chat the panel lists that has no open tab: recent history, or the overflow archive. */
export interface SessionHistoryMeta {
  id: string;
  title: string;
  workFolder?: string;
  createdAt: number;
  updatedAt: number;
  retention_activity_at?: number;
  keep_open?: boolean;
  messageCount?: number;
  active_model?: string;
  /** Accumulated active-agent time for the history badge. */
  active_time_ms?: number;
  /** Who named this chat; see `SessionTabMeta`. */
  title_source?: TitleSource;
  /** Who started it, when an agent-bus prompt did; see `SessionTabMeta`. */
  origin_agent?: string;
  /** Who started it from a phone; see `SessionTabMeta`. */
  origin_channel?: RemoteOriginChannel;
  /** Who opened it through `message_chat` `new_chat`; see `SessionTabMeta`. */
  opened_by?: string;
  /** The remote chat this closed chat is bound to; see `SessionTabMeta`. */
  bound_channel?: RemoteOriginChannel;
}
