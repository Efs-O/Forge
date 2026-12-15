import type { DiffHunk } from '../messageBridge';
import type { ChatMessage, ToolCall } from '../../llm/types';
import type { CheckpointSession } from '../../checkpoint/CheckpointStack';
import type { ToolBudget } from '../../tools/ToolBudget';
import type { ToolHandlerResult, ToolPermission } from '../../tools/ToolRegistry';
import type { ToolOutputLimits } from '../../tools/toolOutputLimits';
import type { CheckinDue, CheckinStage } from '../../agent/elapsedTimeNote';
import type { ConversationRuntime, PlanItem } from '../conversation/sessionTypes';
import type { QuestionAnswerRecord } from '../../util/questionAnswers';
import type { TurnEvidence } from '../../agent/turnEvidence';
import type { QuestionWaitRunner } from '../../tools/toolContract';

export interface RecordedFileDiff {
  toolCallId: string;
  filePath: string;
  hunks: DiffHunk[] | null;
  isNew: boolean;
  isDeleted: boolean;
}

export interface ToolDispatchModelContext {
  modelName: string;
  isVisionModel: boolean;
  outputLimits?: ToolOutputLimits;
  conversation: ConversationRuntime;
  checkpoint?: CheckpointSession;
  persistConversation: () => void;
  setCheckin?: (minutes: number, byThen: CheckinStage) => CheckinDue | undefined;
  /** Called once per successful mutating call: the tool ran and its result is
   *  not a failure. The elapsed-time note's mutation clock and the round's
   *  `mutatingSucceeded` flag are both fed from here (plan 2026-12-15). */
  onMutationSucceeded?: () => void;
  withQuestionWait?: QuestionWaitRunner;
}

export interface ToolDispatchRoundContext {
  allowed: Set<ToolPermission>;
  convId: string | undefined;
  signal: AbortSignal | undefined;
  checkpoint: CheckpointSession | undefined;
  budget: ToolBudget | undefined;
  recordFileDiff: ((diff: RecordedFileDiff) => void) | undefined;
  unavailableTools: ReadonlyMap<string, string> | undefined;
  setPlan: ((items: PlanItem[]) => void) | undefined;
  tellArrived: ((callback: () => void) => () => void) | undefined;
  modelContext: ToolDispatchModelContext | undefined;
  /** This turn's mutation/command evidence for the stop checks (`stopChecks.ts`).
   *  Absent: nothing is collected, and the checks stay inert. */
  turnEvidence?: TurnEvidence | undefined;
}

export function toolResultText(result: ToolHandlerResult): string {
  return typeof result === 'string' ? result : result.text;
}

export function toolResultContent(result: ToolHandlerResult): ChatMessage['content'] {
  if (typeof result === 'string') return result;
  return 'content' in result ? result.content : result.text;
}

export function toolResultQuestionRecord(
  result: ToolHandlerResult,
): QuestionAnswerRecord | undefined {
  return typeof result === 'string' || !('questionRecord' in result)
    ? undefined
    : result.questionRecord;
}

/** The one shape of a tool result message, carrying its own measured duration. */
export function toolResultMessage(
  tc: ToolCall,
  content: ChatMessage['content'],
  startedAt: number,
): ChatMessage {
  const elapsed = Date.now() - startedAt;
  const message: ChatMessage = {
    role: 'tool',
    content,
    tool_call_id: tc.id,
    name: tc.function.name,
    ...(elapsed > 0 ? { toolMs: elapsed } : {}),
    stampedAt: Date.now(),
  };
  return message;
}
