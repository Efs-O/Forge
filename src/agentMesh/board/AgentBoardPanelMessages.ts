import type { AgentBoardThread } from './agentBoardStore';

export interface AgentBoardChatOption {
  id: string;
  title: string;
}

export interface AgentBoardToOption {
  id: string;
  /** Clean display label — never carries the raw id. */
  label: string;
  /** Colour key for the recipient's dot: `forge`, a named CLI agent, or `''`. */
  colour: string;
  /** `chat` for an open Forge chat, `cli` for a session the thread's CLI agents run on. */
  group: 'chat' | 'cli';
  /** Whether posting here can wake the recipient now; `false` means wait-only. */
  wakeable: boolean;
  /** Hover context: the chat id, or the CLI session key. */
  detail?: string;
}

export interface AgentBoardStateMessage {
  type: 'state';
  threads: AgentBoardThread[];
  workspaceAvailable: boolean;
  busEnabled: boolean;
  readOnlyMessage?: string;
  chats: AgentBoardChatOption[];
  toOptions: Record<string, AgentBoardToOption[]>;
  /** Every known chat id to its title, open and archived, so a recipient never renders a raw id. */
  chatTitles?: Record<string, string>;
}

export type AgentBoardHostToPanel =
  | AgentBoardStateMessage
  | { type: 'error'; message: string }
  | { type: 'notice'; message: string };

export type AgentBoardPanelToHost =
  | { type: 'ready' }
  | { type: 'start'; title: string; body: string }
  | { type: 'post'; threadId: string; body: string; to?: string }
  | { type: 'close'; threadId: string };
