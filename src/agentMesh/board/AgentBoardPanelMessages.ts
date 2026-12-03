import type { AgentBoardThread } from './agentBoardStore';

export interface AgentBoardChatOption {
  id: string;
  title: string;
}

export interface AgentBoardToOption {
  id: string;
  label: string;
}

export interface AgentBoardStateMessage {
  type: 'state';
  threads: AgentBoardThread[];
  workspaceAvailable: boolean;
  busEnabled: boolean;
  readOnlyMessage?: string;
  chats: AgentBoardChatOption[];
  toOptions: Record<string, AgentBoardToOption[]>;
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
