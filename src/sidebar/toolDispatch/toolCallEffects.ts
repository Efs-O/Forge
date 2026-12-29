/**
 * What a call that ran leaves in the trackers, moved out of ToolDispatch for
 * its line limit: the streak it cleared, the untrusted-content mark it earned,
 * and the reminder it wrote. The dispatch class owns the two live reads below;
 * everything else arrives in the params object.
 */
import { isMutatingTool } from '../../tools/toolContract';
import { isFailureResult } from '../../tools/toolResultView';
import { noteToolCall } from '../../agent/fileChangeReminder';
import type { RegisteredTool, ToolHandlerResult, ToolRegistry } from '../../tools/ToolRegistry';
import type { ToolCall } from '../../llm/types';
import { toolResultText, type ToolDispatchRoundContext } from './toolDispatchTypes';
import type { ToolDispatchEffects } from './ToolDispatchParallel';

export function recordCallEffects(params: {
  /** The two live reads the dispatch class owns: the registry and the setting. */
  toolRegistry: ToolRegistry;
  fileChangeReminderEnabled: () => boolean;
  reg: RegisteredTool;
  tc: ToolCall;
  args: Record<string, unknown>;
  result: ToolHandlerResult;
  context: ToolDispatchRoundContext;
  touchedPaths: string[];
  effects: ToolDispatchEffects;
}): void {
  const {
    reg,
    tc,
    args,
    result,
    context,
    touchedPaths,
    effects,
    toolRegistry,
    fileChangeReminderEnabled,
  } = params;
  const { convId } = context;
  // The stop checks' evidence (plan §1C): every path this turn's mutating
  // calls touched, from the evaluation's `mutationPaths` and the paths the
  // handler reported at run time. Only a call that ran is recorded: a
  // declined or refused call wrote nothing.
  context.turnEvidence?.recordMutation(touchedPaths);
  // The mutation signal (plan 2026-12-15): one seam for "this round changed
  // something". The elapsed-time note slides its due only on a real edit, and
  // the round's `mutatingSucceeded` flag feeds the thinking-loop guard. A
  // declined call never reaches here; a failed result does not count.
  if (isMutatingTool(reg) && !isFailureResult(toolResultText(result))) {
    context.modelContext?.onMutationSucceeded?.();
  }
  // A call that ran clears this conversation's streak. The tracker counts
  // CONSECUTIVE failures: without this a model that recovered after nine
  // bad calls was still one call from losing its tools for the rest of
  // the chat. Refusals and declines are not successes and do not reset.
  if (!isFailureResult(toolResultText(result))) effects.failureTracker.reset(convId);
  /* The flag this chat now carries: `untrustedResult` means the tool brought
   * content in from outside, and a model can be told what to do by the text it
   * is reading. Marked after the handler ran, and only for a result that is not
   * a failure: a declined call produced no content to flag with.
   */
  if (
    reg.untrustedResult === true &&
    convId !== undefined &&
    !isFailureResult(toolResultText(result))
  ) {
    toolRegistry.exfilTaint?.markConversationReadUntrusted(
      convId,
      Date.now(),
      context.modelContext?.conversation,
    );
  }
  // What this call did to the files this chat has read, for the "changed on
  // disk since you read it" reminder (`fileChangeReminder.ts`). Only a call
  // that ran is reported: a declined or refused call wrote nothing, and a
  // reminder that is wrong is worse than none.
  if (convId !== undefined)
    noteToolCall(
      convId,
      {
        toolName: tc.function.name,
        permission: reg.permission,
        hasMutation: reg.mutation !== undefined,
        args,
        resultFailed: isFailureResult(toolResultText(result)),
        touchedPaths,
      },
      fileChangeReminderEnabled,
    );
}
