import type { AgentSenderMetadata } from '../../agentMesh/links/chatAgentLinks';
import type { ChatAttachmentRef } from '../../llm/types';
import type { QuestionAnswerRecord } from '../../util/questionAnswers';
import type { DiffHunk } from '../messageBridge';

/** Display-only projection, separate from the tool-complete slim history. */
export type DisplayPersistMessage =
  | {
      role: 'user' | 'assistant';
      content: string;
      createdAt?: number;
      reasoning?: string;
      reasoningMs?: number;
      nextSuggestion?: string;
      midTurn?: boolean;
      agentSender?: AgentSenderMetadata;
      attachments?: ChatAttachmentRef[];
    }
  | { role: 'system'; content: string; createdAt?: number }
  | {
      role: 'tool';
      content: string;
      toolName: string;
      toolCallId?: string;
      toolTarget?: string;
      toolResult: string;
      toolResultTotal: number;
      questionRecord?: QuestionAnswerRecord;
      toolIsError?: boolean;
      toolMs?: number;
      stampedAt?: number;
    }
  | {
      role: 'diff';
      content: string;
      toolCallId?: string;
      diffHunks: DiffHunk[] | null;
      diffIsNew: boolean;
      diffIsDeleted: boolean;
    };
