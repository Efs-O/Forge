import * as vscode from 'vscode';
import type { HostToWebview } from '../messageBridge';
import { isExistingDirectory, readCallDiffBase } from './callDiffBase';
import { postFileDiff } from './postFileDiff';
import type { ChatMessage, ToolCall } from '../../llm/types';
import type { CheckpointSession } from '../../checkpoint/CheckpointStack';
import type { KeepUndoCodeLensProvider } from '../KeepUndoCodeLens';
import type { RegisteredTool, ToolHandlerResult } from '../../tools/ToolRegistry';
import { ToolApprovalRefusal, isMutatingTool } from '../../tools/toolContract';
import { ToolRegistry } from '../../tools/ToolRegistry';
import { repairTrailingPathSpace } from '../../tools/pathArgTrim';
import type { JsonArgumentRepairReport } from '../../tools/jsonArgumentRepair';
import { ToolFailureTracker } from '../../tools/StripTools';
import type { DiffDecorations } from '../DiffDecorations';
import { resolveWorkspacePath } from '../../util/WorkspacePaths';
import { runWithApprovedOutsidePaths } from '../../util/approvedOutsideScope';
import { rememberQuestionRecord } from '../conversation/sessionQuestionRecords';
import { isFailureResult } from '../../tools/toolResultView';
import type { QuestionAnswerRecord } from '../../util/questionAnswers';
import type { ChatRuleApproval } from '../approval/chatRuleApproval';
import { getLogger } from '../../util/logger';
import {
  ToolApprovalPolicyDenied,
  type ApprovalGrantRecord,
  type ToolApprovalCallOptions,
  type ToolApprovalOutcome,
} from '../approval/toolApprovalOutcome';
import { toolErrorText } from '../../tools/toolErrorText';
import { noteToolCall } from '../../agent/fileChangeReminder';
import { unattendedConversations } from '../../chat/unattendedConversations';
import {
  dispatchWithParallelReads,
  type BufferedToolDispatchEffects,
  type ToolDispatchEffects,
} from './ToolDispatchParallel';
import type { CachedToolApproval } from '../approval/toolApprovalEvaluation';
import {
  toolResultContent,
  toolResultMessage,
  toolResultQuestionRecord,
  toolResultText,
  type ToolDispatchRoundContext,
} from './toolDispatchTypes';
import { preflightToolCall } from './toolCallPreflight';
import { withRunNotes } from './toolCallRunNotes';
import {
  approvalDeniedResult,
  approveToolCall,
  requestFetchRedirectApproval,
  type CallApprovalRoute,
} from './callApproval';
import { postToolResult } from './toolResultPosting';

const log = getLogger();
export const resolveToolPath = resolveWorkspacePath;

/** How a transcript file reference should be revealed in the editor. */
export interface OpenFileOptions {
  /** 1-based line from a `path:42` reference. */
  line?: number | undefined;
  beside?: boolean | undefined;
}

interface InternalToolDispatchOptions {
  skipParallel: boolean;
  cachedApproval?: CachedToolApproval | undefined;
  effects?: ToolDispatchEffects;
}

/** What a `ToolDispatch` is built from: the registry it dispatches through, the
 *  approval route, and the two display hooks. Snapshots are not here: a round
 *  carries the `CheckpointSession` its own turn opened, so a call can never
 *  snapshot into another conversation's Undo entry. */
export interface ToolDispatchDeps {
  toolRegistry: ToolRegistry;
  codeLens: KeepUndoCodeLensProvider;
  failureTracker: ToolFailureTracker;
  post: (msg: HostToWebview) => void;
  requestApproval: (
    toolName: string,
    detail: string,
    isDangerous?: boolean,
    convId?: string,
    signal?: AbortSignal,
    options?: ToolApprovalCallOptions,
  ) => Promise<ToolApprovalOutcome>;
  diffDecorations: DiffDecorations;
  /** A chat rule that already covers this call answers it before the card opens,
   *  and says which key covered it. Absent: chat rules are never consulted. */
  chatRuleApproval?: ChatRuleApproval | undefined;
  /** The wiring's live read of the file-change reminder setting, handed to
   *  `noteToolCall` so the reminder is not a module the dispatch loop imports
   *  a setting from. Absent means off, which is what a window that never wired
   *  one was before. */
  fileChangeReminderEnabled?: (() => boolean) | undefined;
}

/** Everything one `dispatch` call carries: the round's context, its messages,
 *  and the internal flags the parallel path re-enters with. */
type DispatchRound = ToolDispatchRoundContext & {
  messages: ChatMessage[];
  internal?: InternalToolDispatchOptions;
};

export class ToolDispatch {
  private readonly toolRegistry: ToolRegistry;
  private readonly codeLens: KeepUndoCodeLensProvider;
  private readonly failureTracker: ToolFailureTracker;
  private readonly post: (msg: HostToWebview) => void;
  private readonly diffDecorations: DiffDecorations;
  private readonly chatRuleApproval?: ChatRuleApproval | undefined;
  private readonly fileChangeReminderEnabled: () => boolean;
  /** The routes a call's approval needs: the registry, the chat rules, the queue. */
  private readonly approvalRoute: CallApprovalRoute;

  constructor(deps: ToolDispatchDeps) {
    this.toolRegistry = deps.toolRegistry;
    this.codeLens = deps.codeLens;
    this.failureTracker = deps.failureTracker;
    this.post = deps.post;
    this.diffDecorations = deps.diffDecorations;
    this.chatRuleApproval = deps.chatRuleApproval;
    this.fileChangeReminderEnabled = deps.fileChangeReminderEnabled ?? (() => false);
    this.approvalRoute = {
      toolRegistry: deps.toolRegistry,
      requestApproval: deps.requestApproval,
      chatRuleApproval: deps.chatRuleApproval,
    };
  }

  /**
   * Run a round's calls. Reads may go out in parallel; everything else runs one
   * call at a time through `runOneToolCall`, in call order.
   */
  async dispatch(toolCalls: ToolCall[], round: DispatchRound): Promise<void> {
    const { messages, internal } = round;
    const effects: ToolDispatchEffects = internal?.effects ?? {
      messages,
      post: this.post,
      failureTracker: this.failureTracker,
    };
    const context: ToolDispatchRoundContext = {
      allowed: round.allowed,
      convId: round.convId,
      signal: round.signal,
      checkpoint: round.checkpoint,
      budget: round.budget,
      recordFileDiff: round.recordFileDiff,
      unavailableTools: round.unavailableTools,
      setPlan: round.setPlan,
      tellArrived: round.tellArrived,
      modelContext: round.modelContext,
      turnEvidence: round.turnEvidence,
    };
    const withinRound = (
      call: ToolCall,
      approval?: CachedToolApproval,
      bufferedEffects?: BufferedToolDispatchEffects,
    ): Promise<void> => this.dispatchWithinRound(call, round, approval, bufferedEffects);
    if (!internal?.skipParallel) {
      await dispatchWithParallelReads(toolCalls, {
        context,
        toolRegistry: this.toolRegistry,
        messages,
        failureTracker: effects.failureTracker,
        post: effects.post,
        dispatchSerial: withinRound,
        dispatchBuffered: withinRound,
      });
      return;
    }
    for (const tc of toolCalls) {
      await this.runOneToolCall(tc, round, context, effects);
    }
  }

  /** One call re-entered by the parallel path: the same round, one call, and no
   *  second fan-out. Its messages may be the buffered copy, not the live ones. */
  private dispatchWithinRound(
    call: ToolCall,
    round: DispatchRound,
    approval?: CachedToolApproval,
    bufferedEffects?: BufferedToolDispatchEffects,
  ): Promise<void> {
    const {
      allowed,
      messages,
      convId,
      signal,
      checkpoint,
      budget,
      recordFileDiff,
      unavailableTools,
      setPlan,
      tellArrived,
      modelContext,
      turnEvidence,
    } = round;
    return this.dispatch([call], {
      allowed,
      messages: bufferedEffects?.messages ?? messages,
      convId,
      signal,
      checkpoint,
      budget,
      recordFileDiff,
      unavailableTools,
      setPlan,
      tellArrived,
      modelContext,
      turnEvidence,
      internal: {
        skipParallel: true,
        cachedApproval: approval,
        ...(bufferedEffects ? { effects: bufferedEffects } : {}),
      },
    });
  }

  /** One call, from preflight to the transcript line it leaves behind. */
  private async runOneToolCall(
    tc: ToolCall,
    round: DispatchRound,
    context: ToolDispatchRoundContext,
    effects: ToolDispatchEffects,
  ): Promise<void> {
    const { allowed, messages, convId, signal, checkpoint, budget, unavailableTools, internal } =
      round;
    // The span is stamped once here and read by `toolResultMessage` on whichever branch
    // wins. The early refusals (declined, unknown tool, budget) are timed too: they are
    // near-instant and fall under the display floor, so they render without a duration.
    const startedAt = Date.now();
    let result: ToolHandlerResult;
    let args: Record<string, unknown> | undefined;
    // Run notes live above the try so the catch can append whatever was already
    // repaired when a handler throws: a repair the model cannot see is a lie by
    // omission on the failure path too (Probe B, live run 6). The empty defaults
    // mean withRunNotes appends nothing until the call assigns them below. The
    // grant box receives the owner's answer time from the queue, so a result
    // says a human was asked and what the wait cost (BUG-14).
    let jsonArgRepairs: JsonArgumentRepairReport = { replacedKeys: [], repairs: [], total: 0 };
    const grant: ApprovalGrantRecord = {};
    let repairedPathArgs: string[] = [];
    try {
      const clankerMode = this.clankerEnabledFor(convId);
      const pre = preflightToolCall(tc, {
        toolRegistry: this.toolRegistry,
        allowed,
        convId,
        signal,
        budget,
        unavailableTools,
        clankerMode,
      });
      if (pre.kind === 'refused') {
        // A protocolFailure counts toward the streak that switches this chat to text tools.
        if (pre.protocolFailure) effects.failureTracker.recordNativeParseFailure(convId);
        this.postRefusedResult(tc, pre.result, startedAt, convId, effects, messages);
        return;
      }
      args = pre.args;
      const handlerArgs = pre.args;
      const reg = pre.reg;
      // A call that changes files needs this round's checkpoint session: with no
      // session there is nothing to snapshot, so the write would land with no
      // Undo and nothing to say so. Refuse before the approval card opens, so a
      // call that cannot run never asks the owner to approve it.
      if (reg.mutation && !checkpoint) {
        throw new Error(
          `${tc.function.name} changes files, but this tool round has no checkpoint session to ` +
            'snapshot into. Nothing was written.',
        );
      }
      jsonArgRepairs = pre.repairs;

      // A path argument ending in whitespace is a stray space, not a filename
      // (pathArgTrim.ts). Repair it here, before the approval metadata, `mutation.paths`
      // and the checkpoint snapshot read `args`, so every gate and the handler judge the
      // one path the tool will write. The repair is reported with the call's result.
      repairedPathArgs = repairTrailingPathSpace(
        (reg.describe ? reg.describe() : reg.definition).function.parameters,
        args,
      );

      const { evaluation, outcome, allowOutsidePaths } = await approveToolCall(
        this.approvalRoute,
        tc,
        args,
        reg,
        context,
        internal?.cachedApproval,
        grant,
      );
      if (outcome !== 'approved') {
        // The denial is the result, but the repairs already made are facts about
        // the call too: they are reported beside it.
        result = withRunNotes(
          approvalDeniedResult(this.approvalRoute, tc.function.name, outcome, evaluation, args),
          repairedPathArgs,
          jsonArgRepairs,
          grant.waitedMs,
        );
        this.postRefusedResult(tc, result, startedAt, convId, effects, messages);
        return;
      }

      const rawResult = await this.runApprovedToolCall({
        tc,
        handlerArgs,
        reg,
        round,
        context,
        evaluation,
        allowOutsidePaths,
        grant,
        clankerMode,
        effects,
      });
      result = withRunNotes(rawResult, repairedPathArgs, jsonArgRepairs, grant.waitedMs);
    } catch (err) {
      const policyDenied = err instanceof ToolApprovalPolicyDenied;
      const approvalRefused = err instanceof ToolApprovalRefusal;
      // Nothing is recorded here: a failed call is not a protocol failure.
      // A schema refusal is formatted, not printed: Zod's own message is a JSON
      // array of issues, which the model reads as data and re-sends unchanged.
      // `toolErrorText.ts` owns the one place every thrown tool error becomes a
      // result string, so no tool has to word its own refusals. The run notes go
      // on the error as well: a repair already made is a fact about the call,
      // not a reward for its success.
      const errorText =
        policyDenied || approvalRefused ? err.message : toolErrorText(tc.function.name, err, args);
      result = withRunNotes(errorText, repairedPathArgs, jsonArgRepairs, grant.waitedMs);
    }

    const questionRecord = toolResultQuestionRecord(result);
    if (questionRecord && context.modelContext?.conversation) {
      rememberQuestionRecord(context.modelContext.conversation, tc.id, questionRecord);
    }
    this.postResult(tc, toolResultText(result), args, convId, effects.post, questionRecord);
    messages.push(toolResultMessage(tc, toolResultContent(result), startedAt));
  }

  /** Execute an approved tool call, snapshot its mutation targets, and record effects. */
  private async runApprovedToolCall(params: {
    tc: ToolCall;
    handlerArgs: Record<string, unknown>;
    reg: RegisteredTool;
    round: DispatchRound;
    context: ToolDispatchRoundContext;
    evaluation: Awaited<ReturnType<typeof approveToolCall>>['evaluation'];
    allowOutsidePaths: boolean;
    grant: ApprovalGrantRecord;
    clankerMode: boolean;
    effects: ToolDispatchEffects;
  }): Promise<ToolHandlerResult> {
    const { tc, handlerArgs, reg, round, context, evaluation, allowOutsidePaths, grant } = params;
    const { mutationPaths } = evaluation;
    const reportedMutationPaths: string[] = [];
    const callBase = reg.mutation?.showDiff ? readCallDiffBase(mutationPaths) : undefined;
    this.snapshotPaths(mutationPaths, round.checkpoint);
    const handlerOptions = this.buildHandlerOptions(
      tc,
      handlerArgs,
      reg,
      round,
      grant,
      reportedMutationPaths,
      params.clankerMode,
    );
    const result = await runWithApprovedOutsidePaths(
      allowOutsidePaths ? evaluation.outsideMutationPaths : [],
      () =>
        this.toolRegistry.dispatch(tc.function.name, handlerArgs, round.allowed, handlerOptions),
    );
    if (reg.mutation) {
      this.renderMutationEffects(reg, mutationPaths, round.checkpoint, callBase, tc, round);
    }
    this.recordCallEffects(
      reg,
      tc,
      handlerArgs,
      result,
      context,
      [...mutationPaths, ...reportedMutationPaths],
      params.effects,
    );
    return result;
  }

  /** Whether this chat's approvals are answered by Clanker rather than the owner.
   *  An unattended chat is never a Clanker chat: its owner is the phone. */
  private clankerEnabledFor(convId: string | undefined): boolean {
    return (
      convId !== undefined &&
      !unattendedConversations.has(convId) &&
      this.chatRuleApproval?.isClankerEnabled?.(convId) === true
    );
  }

  /** A call that never ran: its refusal text posted and written, with no args,
   *  because the host has no call of the model's to show. */
  private postRefusedResult(
    tc: ToolCall,
    result: ToolHandlerResult,
    startedAt: number,
    convId: string | undefined,
    effects: ToolDispatchEffects,
    messages: ChatMessage[],
  ): void {
    this.postResult(tc, toolResultText(result), undefined, convId, effects.post);
    messages.push(toolResultMessage(tc, toolResultContent(result), startedAt));
  }

  /** What the handler is called with: the round's permissions and bindings, the
   *  approval route a handler-side redirect needs, and the boxes a run reports
   *  back through. */
  private buildHandlerOptions(
    tc: ToolCall,
    args: Record<string, unknown>,
    reg: RegisteredTool,
    round: DispatchRound,
    grant: ApprovalGrantRecord,
    reportedMutationPaths: string[],
    clankerMode: boolean,
  ): Parameters<ToolRegistry['dispatch']>[3] {
    const { signal, convId, modelContext, setPlan, tellArrived, checkpoint, messages } = round;
    return {
      beforeMutate: (paths) => {
        const resolved = paths.map((p) => resolveToolPath(p));
        reportedMutationPaths.push(...resolved);
        this.snapshotPaths(resolved, checkpoint);
      },
      ...(signal !== undefined ? { abortSignal: signal } : {}),
      ...(convId !== undefined ? { conversationId: convId } : {}),
      ...(this.toolRegistry.exfilTaint ? { exfilTaint: this.toolRegistry.exfilTaint } : {}),
      ...(convId !== undefined ? { clankerMode } : {}),
      ...(tc.function.name === 'web_fetch'
        ? {
            authorizeFetchRedirect: (url: string) =>
              requestFetchRedirectApproval(this.approvalRoute, url, tc, args, reg, round, grant),
          }
        : {}),
      toolCallId: tc.id,
      ...(modelContext ?? {}),
      conversationMessages: messages,
      ...(setPlan !== undefined ? { setPlan } : {}),
      ...(tellArrived !== undefined ? { tellArrived } : {}),
      ...(round.turnEvidence ? { turnEvidence: round.turnEvidence } : {}),
    };
  }

  /** A mutation's after-effects: the undo lens on the paths it changed, and the
   *  diff when the tool asks to show one. */
  private renderMutationEffects(
    reg: RegisteredTool,
    mutationPaths: string[],
    checkpoint: CheckpointSession | undefined,
    callBase: ReturnType<typeof readCallDiffBase> | undefined,
    tc: ToolCall,
    round: DispatchRound,
  ): void {
    this.codeLens.markPending(mutationPaths);
    // The before-content of a diff comes from this round's session. Without one
    // there is nothing to diff against, so only the undo lens is offered.
    if (!reg.mutation?.showDiff || !checkpoint) return;
    // Rendering a diff happens AFTER the mutation succeeded, so a
    // failure here is a display problem, not a tool failure. Letting it
    // escape reported a completed `move_file` as EISDIR and charged the
    // failure tracker for it — the model then spent three rounds
    // "recovering" a move that had already happened.
    for (const resolved of mutationPaths) {
      try {
        this.applyDiffDecorations(resolved, checkpoint);
        postFileDiff(
          this.post,
          checkpoint,
          resolved,
          callBase,
          round.convId,
          tc.id,
          round.recordFileDiff,
        );
      } catch (err) {
        log.error(`[ToolDispatch] diff render failed for ${resolved}: ${String(err)}`);
      }
    }
  }

  /** What a call that ran leaves in the trackers: the streak it cleared, the
   *  untrusted-content mark it earned, and the reminder it wrote. */
  private recordCallEffects(
    reg: RegisteredTool,
    tc: ToolCall,
    args: Record<string, unknown>,
    result: ToolHandlerResult,
    context: ToolDispatchRoundContext,
    touchedPaths: string[],
    effects: ToolDispatchEffects,
  ): void {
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
      this.toolRegistry.exfilTaint?.markConversationReadUntrusted(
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
        this.fileChangeReminderEnabled,
      );
  }

  async openFile(filePath: string, options?: OpenFileOptions): Promise<void> {
    const uri = vscode.Uri.file(resolveToolPath(filePath));
    const doc = await vscode.workspace.openTextDocument(uri);
    // `line` arrives 1-based from the transcript; VS Code positions are 0-based.
    const zeroBased = options?.line === undefined ? undefined : Math.max(0, options.line - 1);
    const target =
      zeroBased === undefined ? undefined : new vscode.Range(zeroBased, 0, zeroBased, 0);
    await vscode.window.showTextDocument(doc, {
      preview: false,
      preserveFocus: false,
      ...(options?.beside ? { viewColumn: vscode.ViewColumn.Beside } : {}),
      ...(target ? { selection: target } : {}),
    });
  }

  private snapshotPaths(paths: string[], checkpoint?: CheckpointSession): void {
    // A round with no session is a dispatch outside a turn: nothing is
    // snapshotted, rather than written into whichever turn last opened one.
    for (const filePath of paths) checkpoint?.snapshotBefore(filePath);
  }

  private applyDiffDecorations(resolvedPath: string, checkpoint: CheckpointSession): void {
    const beforeContent = checkpoint.readSnapshotContent(resolvedPath);
    if (beforeContent === undefined) return;
    if (isExistingDirectory(resolvedPath)) return;

    this.diffDecorations.apply(resolvedPath, beforeContent);
  }

  /** This dispatch's row for a finished call: the shared poster, bound to this
   *  class's own file opener. */
  private postResult(
    tc: ToolCall,
    result: string,
    args?: Record<string, unknown>,
    convId?: string,
    post: (msg: HostToWebview) => void = this.post,
    questionRecord?: QuestionAnswerRecord,
  ): void {
    postToolResult(tc, result, args, convId, post, this.openFile, questionRecord);
  }
}
