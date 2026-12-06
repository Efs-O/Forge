import { useCallback, useRef, useState, type Dispatch, type SetStateAction } from 'react';
import type { HostToWebview } from '../../src/sidebar/messageBridge';
import type { ApprovalOffer } from '../../src/sidebar/approval/approvalMessages';
import type { StructuredAnswer } from '../../src/util/questionAnswers';
import { vscode } from './vscode';

type QuestionMessage = Extract<HostToWebview, { type: 'question' }>;

export interface AgentQuestion extends QuestionMessage {
  focusOnOpen: boolean;
}

export interface QuestionDraft {
  tab: number;
  picks: number[][];
  notes: string[];
}

export interface AgentDialogs {
  confirmRequest: {
    id: string;
    toolName: string;
    detail: string;
    cardReason?: string;
    isDangerous?: boolean;
    allowForChat?: ApprovalOffer;
    alwaysInProject?: ApprovalOffer;
  } | null;
  questions: ReadonlyMap<string, AgentQuestion>;
  drafts: ReadonlyMap<string, QuestionDraft>;
  handleHostMessage: (msg: HostToWebview) => boolean;
  approveConfirm: () => void;
  allowConfirmForChat: () => void;
  alwaysConfirmInProject: () => void;
  denyConfirm: () => void;
  updateQuestionDraft: (id: string, draft: QuestionDraft) => void;
  answerQuestion: (id: string, answer: StructuredAnswer) => void;
  skipQuestion: (id: string) => void;
}

/** The oldest unresolved request that belongs to the active conversation. */
export function selectVisibleQuestion(
  questions: Iterable<AgentQuestion>,
  activeConversationId: string,
): AgentQuestion | undefined {
  for (const question of questions) {
    if (!question.conversationId || question.conversationId === activeConversationId) {
      return question;
    }
  }
  return undefined;
}

function initialDraft(specs: QuestionMessage['specs']): QuestionDraft {
  return {
    tab: 0,
    picks: specs.map(() => []),
    notes: specs.map(() => ''),
  };
}

function removeQuestion<V>(values: Map<string, V>, id: string): Map<string, V> {
  if (!values.has(id)) return values;
  const next = new Map(values);
  next.delete(id);
  return next;
}

function useConfirmActions(
  confirmRequest: AgentDialogs['confirmRequest'],
  setConfirmRequest: Dispatch<SetStateAction<AgentDialogs['confirmRequest']>>,
): Pick<
  AgentDialogs,
  'approveConfirm' | 'allowConfirmForChat' | 'alwaysConfirmInProject' | 'denyConfirm'
> {
  const approveConfirm = useCallback(() => {
    if (!confirmRequest) return;
    vscode.postMessage({ type: 'confirmResponse', id: confirmRequest.id, decision: 'approve' });
    setConfirmRequest(null);
  }, [confirmRequest]);

  const allowConfirmForChat = useCallback(() => {
    if (!confirmRequest?.allowForChat) return;
    vscode.postMessage({ type: 'confirmResponse', id: confirmRequest.id, decision: 'allowChat' });
    setConfirmRequest(null);
  }, [confirmRequest]);

  const alwaysConfirmInProject = useCallback(() => {
    if (!confirmRequest?.alwaysInProject) return;
    vscode.postMessage({
      type: 'confirmResponse',
      id: confirmRequest.id,
      decision: 'alwaysProject',
    });
    setConfirmRequest(null);
  }, [confirmRequest]);

  const denyConfirm = useCallback(() => {
    if (!confirmRequest) return;
    vscode.postMessage({ type: 'confirmResponse', id: confirmRequest.id, decision: 'decline' });
    setConfirmRequest(null);
  }, [confirmRequest]);

  return { approveConfirm, allowConfirmForChat, alwaysConfirmInProject, denyConfirm };
}

export function useAgentDialogs(activeConversationId: string): AgentDialogs {
  const activeConversationIdRef = useRef(activeConversationId);
  activeConversationIdRef.current = activeConversationId;
  const [confirmRequest, setConfirmRequest] = useState<AgentDialogs['confirmRequest']>(null);
  const [questions, setQuestions] = useState<Map<string, AgentQuestion>>(() => new Map());
  const [drafts, setDrafts] = useState<Map<string, QuestionDraft>>(() => new Map());
  const confirmActions = useConfirmActions(confirmRequest, setConfirmRequest);

  const handleHostMessage = useCallback((msg: HostToWebview): boolean => {
    switch (msg.type) {
      case 'confirmRequest':
        setConfirmRequest({
          id: msg.id,
          toolName: msg.toolName,
          detail: msg.detail,
          ...(msg.cardReason ? { cardReason: msg.cardReason } : {}),
          ...(msg.isDangerous !== undefined ? { isDangerous: msg.isDangerous } : {}),
          ...(msg.allowForChat ? { allowForChat: msg.allowForChat } : {}),
          ...(msg.alwaysInProject ? { alwaysInProject: msg.alwaysInProject } : {}),
        });
        return true;
      case 'confirmResolved':
        setConfirmRequest((current) => (current?.id === msg.id ? null : current));
        return true;
      case 'question':
        setQuestions((current) => {
          if (current.has(msg.id)) return current;
          const next = new Map(current);
          next.set(msg.id, {
            ...msg,
            focusOnOpen:
              typeof document === 'undefined' ||
              document.activeElement?.id !== 'prompt' ||
              Boolean(msg.conversationId && msg.conversationId !== activeConversationIdRef.current),
          });
          return next;
        });
        setDrafts((current) => {
          if (current.has(msg.id)) return current;
          const next = new Map(current);
          next.set(msg.id, initialDraft(msg.specs));
          return next;
        });
        return true;
      case 'questionResolved':
        setQuestions((current) => removeQuestion(current, msg.id));
        setDrafts((current) => removeQuestion(current, msg.id));
        return true;
      default:
        return false;
    }
  }, []);

  const updateQuestionDraft = useCallback((id: string, draft: QuestionDraft) => {
    setDrafts((current) => {
      if (!current.has(id)) return current;
      const next = new Map(current);
      next.set(id, draft);
      return next;
    });
  }, []);

  const answerQuestion = useCallback(
    (id: string, answer: StructuredAnswer) => {
      if (!questions.has(id)) return;
      vscode.postMessage({ type: 'questionResponse', id, kind: 'answer', answer });
    },
    [questions],
  );

  const skipQuestion = useCallback(
    (id: string) => {
      if (!questions.has(id)) return;
      vscode.postMessage({ type: 'questionResponse', id, kind: 'skip' });
    },
    [questions],
  );

  return {
    confirmRequest,
    questions,
    drafts,
    handleHostMessage,
    ...confirmActions,
    updateQuestionDraft,
    answerQuestion,
    skipQuestion,
  };
}
