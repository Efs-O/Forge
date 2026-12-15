import { HtmlDocumentBoilerplateStripper } from '../llm/HtmlDocumentBoilerplateStripper';
import { extractNextSuggestion, NextSuggestionStripper } from '../llm/NextSuggestionStripper';
import { ThinkingChannelStripper } from '../llm/ThinkingChannelStripper';
import type { ChatCompletionRequest, ToolCall } from '../llm/types';
import { StructuredOutputStripper } from '../tools/StructuredOutputParser';
import { extractTextCalls } from '../tools/textCallDefinitions';
import {
  nativeOnlyToolCalls,
  NATIVE_ONLY_PARSE_ERROR,
  textToolCallForms,
} from '../tools/TextToolCallMode';
import { getLogger } from '../util/logger';
import { nudgeBrokenToolCall } from './brokenToolCallMarkup';
import { RoundContextPlan } from './RoundContextPlan';
import { RoundToolDispatch } from './RoundToolDispatch';
import { applyStopChecks } from './stopChecks';
import { StreamedAssistantTurn } from './StreamedAssistantTurn';
import { sanitizeText, streamOnce } from './toolCallingStream';
import type { ToolCallingLoopOptions, ToolCallingLoopResult } from './toolCallingLoopTypes';

export type { ToolCallingLoopOptions, ToolCallingLoopResult } from './toolCallingLoopTypes';
import {
  applyOutputCap,
  asTruncation,
  CONTEXT_INPUT_EXHAUSTED_MESSAGE,
  CONTEXT_EXHAUSTED_MESSAGE,
  isLlamaContextExhaustion,
  isNativeToolJsonParseError,
  serverReportedOutputRoom,
  MAX_MID_TURN_COMPACTIONS,
  MAX_ROUNDS_MESSAGE_PREFIX,
  OUTPUT_BUDGET_EXHAUSTED_NOTICE,
  earlyServerLengthStopNotice,
  MAX_REASONING_STOP_RETRIES,
  REASONING_ONLY_STOP_NOTICE,
  reasoningStopRetryNudge,
  MAX_TRUNCATION_RECOVERIES,
  truncationGuidance,
  truncationRecoveryMessages,
} from './truncationRecovery';

export {
  CONTEXT_INPUT_EXHAUSTED_MESSAGE,
  CONTEXT_EXHAUSTED_MESSAGE,
  isTurnCutOffError,
  ROUND_CAP_INCOMPLETE_PREFIX,
} from './truncationRecovery';

/** What the transcript says when a turn stops because nobody answered an approval
 *  card. The chat already got the card's own timeout notice; this row is the durable
 *  half, so the next request can tell a stopped turn from a finished one. */
export const APPROVAL_TIMEOUT_STOP_NOTICE =
  'Forge: stopped — nobody answered the approval card, so this turn ends here. ' +
  'Send a new message to continue.';

type StreamedRoundResult = {
  finishReason: string | null;
  toolCalls: ToolCall[] | null;
  completionTokens?: number;
};

type PlannedRound = Awaited<ReturnType<RoundContextPlan['preflight']>>;

interface RoundStreamState {
  forms: ReturnType<typeof textToolCallForms>;
  rawAssistant: string;
  rawReasoning: string;
  streamedAssistant: StreamedAssistantTurn;
  thinking: ThinkingChannelStripper | null;
  structured: StructuredOutputStripper;
  html: HtmlDocumentBoilerplateStripper;
  suggestionStripper: NextSuggestionStripper;
  emitVisible: (text: string) => void;
  finishSuggestion: () => void;
  tokenHandler: (token: string) => void;
  reasoningHandler: (token: string) => void;
  resetForFallback: () => void;
  flushTrailing: () => void;
}

function createRoundStreamState(
  options: ToolCallingLoopOptions,
  usesNativeTools: boolean,
): RoundStreamState {
  const streamedAssistant = new StreamedAssistantTurn(options.messages);
  let forms = textToolCallForms(options.model, usesNativeTools);
  let rawAssistant = '';
  let rawReasoning = '';
  let thinking = options.stripThinkingChannels ? new ThinkingChannelStripper() : null;
  let structured = new StructuredOutputStripper(forms);
  let html = new HtmlDocumentBoilerplateStripper();
  // Every turn strips a final <next> line, eligible or not: a model that saw
  // the rule earlier in the chat writes it in a phone or notice turn too, and
  // there it reached the chat and Telegram as literal text (session 5cd6ee7d).
  // Only an eligible turn keeps the suggestion itself.
  let suggestionStripper = new NextSuggestionStripper();

  const emitVisible = (text: string): void => {
    if (!text) return;
    streamedAssistant.appendContent(text);
    options.onToken?.(text, streamedAssistant.createdAt);
  };
  const finishSuggestion = (): void => {
    emitVisible(suggestionStripper.finish().text);
  };
  const state: RoundStreamState = {
    forms,
    rawAssistant,
    rawReasoning,
    streamedAssistant,
    thinking,
    structured,
    html,
    suggestionStripper,
    emitVisible,
    finishSuggestion,
    tokenHandler: (token: string): void => {
      state.rawAssistant += token;
      const withoutMarkers = structured.push(token);
      const withoutHtml = html.push(withoutMarkers);
      const visible = thinking ? thinking.push(withoutHtml) : withoutHtml;
      emitVisible(suggestionStripper.push(visible));
    },
    reasoningHandler: (token: string): void => {
      if (options.stripThinkingChannels) return;
      state.rawReasoning += token;
      streamedAssistant.appendReasoning(token);
      options.onReasoning?.(token, streamedAssistant.createdAt);
    },
    resetForFallback: (): void => {
      forms = textToolCallForms(options.model, false);
      rawAssistant = '';
      rawReasoning = '';
      thinking = options.stripThinkingChannels ? new ThinkingChannelStripper() : null;
      structured = new StructuredOutputStripper(forms);
      html = new HtmlDocumentBoilerplateStripper();
      suggestionStripper = new NextSuggestionStripper();
      state.forms = forms;
      state.rawAssistant = rawAssistant;
      state.rawReasoning = rawReasoning;
      state.thinking = thinking;
      state.structured = structured;
      state.html = html;
      state.suggestionStripper = suggestionStripper;
    },
    flushTrailing: (): void => {
      const trailingTool = structured.flush();
      const trailingHtml = html.push(trailingTool) + html.flush();
      const trailing = thinking ? thinking.push(trailingHtml) : trailingHtml;
      emitVisible(suggestionStripper.push(trailing));
      finishSuggestion();
    },
  };
  return state;
}

function handleTruncationError(
  options: ToolCallingLoopOptions,
  plan: RoundContextPlan,
  truncation: NonNullable<ReturnType<typeof asTruncation>>,
): void {
  plan.truncatedThisTurn = true;
  if (++plan.truncationRecoveries > MAX_TRUNCATION_RECOVERIES) {
    // Retrying in the same space failed; only more space can help. Let
    // the next round compact first, or fail there if it cannot.
    if (!options.compactMidTurn || plan.midTurnCompactions >= MAX_MID_TURN_COMPACTIONS) {
      throw new Error(CONTEXT_EXHAUSTED_MESSAGE);
    }
    plan.forceCompaction = true;
  }
  // Deliberately NOT counted as a tool failure: running out of context is
  // not the model failing at tool calls, and repeated truncations used to
  // disable tool calling for the rest of the chat.
  options.onTruncatedToolCall?.({
    toolName: truncation.toolName,
    approxBytes: truncation.approxBytes,
  });
  options.messages.push(
    ...truncationRecoveryMessages(
      truncation,
      truncationGuidance(truncation, plan.outputRoom, options.writeChunkLimit),
    ),
  );
  options.onMessagesChanged?.();
}

async function streamRoundWithRecovery(
  options: ToolCallingLoopOptions,
  plan: RoundContextPlan,
  planned: PlannedRound,
  state: RoundStreamState,
): Promise<
  | { kind: 'retry' }
  | { kind: 'streamed'; streamed: StreamedRoundResult; request: ChatCompletionRequest }
> {
  const { built, offeredToolNames } = planned;
  let request = planned.request;
  const streamRound = async () => {
    try {
      return await streamOnce(
        options,
        request,
        state.tokenHandler,
        state.reasoningHandler,
        offeredToolNames,
      );
    } catch (error) {
      state.finishSuggestion();
      throw error;
    }
  };

  let streamed: StreamedRoundResult;
  try {
    streamed = await streamRound();
  } catch (err) {
    // Estimates deliberately err on the safe side, but the server tokenizer
    // remains authoritative. Convert its 400 into Forge's recoverable path
    // instead of surfacing a raw provider failure.
    const reportedRoom = serverReportedOutputRoom(err);
    if (reportedRoom !== undefined && plan.serverRoom === undefined) {
      // Resend with the server's count; the pre-flight compacts if it is too thin.
      plan.serverRoom = reportedRoom;
      return { kind: 'retry' };
    }
    if (isLlamaContextExhaustion(err) || reportedRoom !== undefined) {
      if (!options.compactMidTurn || plan.midTurnCompactions >= MAX_MID_TURN_COMPACTIONS) {
        throw new Error(CONTEXT_INPUT_EXHAUSTED_MESSAGE);
      }
      plan.forceCompaction = true;
      return { kind: 'retry' };
    }
    // Truncation is checked first: it shares llama-server's parse-error
    // message with a genuinely malformed call, but stripping native tools
    // here would re-send the same oversized conversation and ask for the same
    // oversized output — the retry that turned one lost call into a lost turn.
    const truncation = asTruncation(err);
    if (truncation) {
      handleTruncationError(options, plan, truncation);
      return { kind: 'retry' };
    }
    if (!isNativeToolJsonParseError(err) || !built.usesNativeTools) throw err;
    if (nativeOnlyToolCalls(options.model)) {
      // No text channel exists to recover into, so the retry below would ask
      // for fenced JSON and then decline to read any of it: the turn would end
      // as ordinary text and run nothing. Name the setting instead.
      throw new Error(NATIVE_ONLY_PARSE_ERROR);
    }
    options.onNativeFallback?.();
    // The retry carries no native tools and does send the fenced-JSON
    // instructions, so text is now the only channel whatever the model says.
    state.resetForFallback();
    const { outputRoom, extraMarginTokens } = plan.measureOutput(built.fallbackRequest);
    const fallbackRefusal = plan.exhaustion();
    if (fallbackRefusal) throw new Error(fallbackRefusal);
    request = applyOutputCap(built.fallbackRequest, outputRoom, extraMarginTokens);
    streamed = await streamRound();
  }
  // Only reached when the round streamed to completion — the truncation path
  // above continues. Recoveries are consecutive, so a good round clears them.
  plan.truncationRecoveries = 0;
  plan.serverRoom = undefined;
  return { kind: 'streamed', streamed, request };
}

function parseRoundOutput(
  options: ToolCallingLoopOptions,
  planned: PlannedRound,
  state: RoundStreamState,
  streamed: StreamedRoundResult,
  request: ChatCompletionRequest,
) {
  state.flushTrailing();
  const { toolDefinitions, offeredToolNames, textDefs } = planned;
  // Only a shape the round accepts, naming a real tool, is a call; anything
  // else stays in the answer as the text the user asked for.
  const toolNames = new Set([...toolDefinitions, ...textDefs].map((d) => d.function.name));
  const strip = options.stripThinkingChannels ?? false;
  const sanitized = sanitizeText(state.rawAssistant, strip, toolNames, state.forms);
  const extracted = extractNextSuggestion(sanitized);
  const assistantContent = extracted.text;
  const assistantReasoning = options.stripThinkingChannels
    ? ''
    : sanitizeText(state.rawReasoning, false, toolNames, state.forms);
  const mayReadText = state.forms.jsonFence || state.forms.markers;
  const calls = streamed.toolCalls?.length
    ? streamed.toolCalls
    : toolDefinitions.length > 0 && state.rawAssistant && mayReadText
      ? extractTextCalls(
          state.rawAssistant,
          toolDefinitions,
          state.forms,
          options,
          offeredToolNames,
        )
      : null;
  const maxTokens = request.max_tokens;
  const completionTokens = streamed.completionTokens;
  const earlyLengthStop =
    streamed.finishReason === 'length' &&
    typeof maxTokens === 'number' &&
    completionTokens !== undefined &&
    completionTokens < 0.9 * maxTokens;
  if (earlyLengthStop) {
    getLogger().info(
      `finish_reason=length completion_tokens=${completionTokens} ` +
        `max_tokens=${maxTokens} early=true`,
    );
  }
  return {
    assistantContent,
    assistantReasoning,
    extractedSuggestion: extracted.suggestion,
    calls,
    earlyLengthStop,
    maxTokens,
    completionTokens,
  };
}

function buildApprovalTimeoutResult(
  options: ToolCallingLoopOptions,
  round: number,
): ToolCallingLoopResult {
  // An owner approval card nobody answered: the calls that had already
  // started finished, and the turn stops here rather than asking the model to
  // plan around a call that will never run. `hitRoundCap` stays false — this
  // stop is not a budget, and marking the turn incomplete would have the
  // post-turn resume start the very round the unanswered card just refused.
  const createdAt = Date.now();
  options.messages.push({
    role: 'assistant',
    content: APPROVAL_TIMEOUT_STOP_NOTICE,
    createdAt,
  });
  options.onMessagesChanged?.();
  options.onToken?.(`\n\n_${APPROVAL_TIMEOUT_STOP_NOTICE}_`, createdAt);
  options.onDone?.('approval_timeout');
  return {
    finishReason: 'approval_timeout',
    finalText: APPROVAL_TIMEOUT_STOP_NOTICE,
    rounds: round + 1,
    repeatedCall: false,
    hitRoundCap: false,
  };
}

function handleEmptyOrReasoningStop(params: {
  options: ToolCallingLoopOptions;
  state: RoundStreamState;
  parsed: ReturnType<typeof parseRoundOutput>;
  streamed: StreamedRoundResult;
  round: number;
  reasoningStopRetries: number;
}):
  | { action: 'continue'; reasoningStopRetries: number }
  | { action: 'return'; result: ToolCallingLoopResult }
  | { action: 'none' } {
  const { options, state, parsed, streamed, round, reasoningStopRetries } = params;
  const { assistantContent, assistantReasoning, earlyLengthStop, maxTokens, completionTokens } =
    parsed;
  const stoppedWhileReasoning =
    !assistantContent.trim() &&
    state.rawReasoning.trim().length > 0 &&
    streamed.finishReason !== 'cancelled';
  const earlyReasoningStop = earlyLengthStop && stoppedWhileReasoning;
  if (
    !assistantContent &&
    stoppedWhileReasoning &&
    (streamed.finishReason !== 'length' || earlyReasoningStop) &&
    reasoningStopRetries < MAX_REASONING_STOP_RETRIES
  ) {
    state.streamedAssistant.completeAnswer(assistantContent, assistantReasoning);
    // Internal: the model and the session log need it; the sidebar must not
    // render Forge's nudge as something the user typed.
    options.messages.push({
      role: 'user',
      content: reasoningStopRetryNudge(assistantReasoning),
      internal: true,
    });
    options.onMessagesChanged?.();
    return { action: 'continue', reasoningStopRetries: reasoningStopRetries + 1 };
  }
  if (!assistantContent && (streamed.finishReason === 'length' || stoppedWhileReasoning)) {
    state.streamedAssistant.completeAnswer(assistantContent, assistantReasoning);
    const stopNotice =
      streamed.finishReason === 'length'
        ? earlyReasoningStop && completionTokens !== undefined && typeof maxTokens === 'number'
          ? earlyServerLengthStopNotice(completionTokens, maxTokens)
          : OUTPUT_BUDGET_EXHAUSTED_NOTICE
        : REASONING_ONLY_STOP_NOTICE;
    options.messages.push({
      role: 'assistant',
      content: stopNotice,
      createdAt: Date.now(),
    });
    options.onMessagesChanged?.();
    options.onDone?.(streamed.finishReason);
    return {
      action: 'return',
      result: {
        finishReason: streamed.finishReason,
        finalText: '',
        rounds: round + 1,
        repeatedCall: false,
        hitRoundCap: false,
        stoppedWhileReasoning: streamed.finishReason !== 'length',
      },
    };
  }
  return { action: 'none' };
}

function finalizeAssistantRound(params: {
  options: ToolCallingLoopOptions;
  state: RoundStreamState;
  parsed: ReturnType<typeof parseRoundOutput>;
  streamed: StreamedRoundResult;
  round: number;
  finalText: string;
}): { action: 'continue' } | { action: 'return'; result: ToolCallingLoopResult } {
  const { options, state, parsed, streamed, round } = params;
  const { assistantContent, assistantReasoning, extractedSuggestion } = parsed;
  let { finalText } = params;
  let nextSuggestion: string | undefined;
  if (assistantContent || assistantReasoning) {
    state.streamedAssistant.completeAnswer(assistantContent, assistantReasoning);
    // Markup that never parsed would come back as the answer and leave the
    // lane idle mid-task (session 86b15ced). One nudge per run of such rounds.
    const nudged = nudgeBrokenToolCall(options.messages, assistantContent);
    if (
      !nudged &&
      streamed.finishReason === 'stop' &&
      assistantContent.trim() &&
      !options.signal.aborted
    ) {
      nextSuggestion = options.nextSuggestion ? extractedSuggestion : undefined;
      state.streamedAssistant.completeAnswer(assistantContent, assistantReasoning, nextSuggestion);
    }
    options.onMessagesChanged?.();
    if (nudged) return { action: 'continue' };
    finalText = assistantContent;
  }
  if (nextSuggestion) options.onDone?.(streamed.finishReason, nextSuggestion);
  else options.onDone?.(streamed.finishReason);
  return {
    action: 'return',
    result: {
      finishReason: streamed.finishReason,
      finalText,
      rounds: round + 1,
      repeatedCall: false,
      hitRoundCap: false,
    },
  };
}

function buildRoundCapResult(
  options: ToolCallingLoopOptions,
  finalText: string,
): ToolCallingLoopResult {
  // Record the round cap in the transcript so the next request knows work stopped early.
  const capNotice = `${MAX_ROUNDS_MESSAGE_PREFIX} (${options.maxRounds}).`;
  const createdAt = Date.now();
  options.messages.push({ role: 'assistant', content: capNotice, createdAt });
  options.onMessagesChanged?.();
  options.onToken?.(`\n\n_${capNotice}_`, createdAt);
  options.onDone?.('max_rounds');
  return {
    finishReason: 'max_rounds',
    finalText: finalText || capNotice,
    rounds: options.maxRounds,
    repeatedCall: false,
    hitRoundCap: true,
  };
}

export async function runToolCallingLoop(
  options: ToolCallingLoopOptions,
): Promise<ToolCallingLoopResult> {
  const finalText = '';
  let reasoningStopRetries = 0;
  // The turn's context budget: what the next round may send, and how many
  // truncation recoveries and compactions it has spent. See `RoundContextPlan`.
  const plan = new RoundContextPlan(options);
  // One round's tool calls, and the repetition guard over their results.
  // See `RoundToolDispatch`.
  const toolRound = new RoundToolDispatch(options);

  for (let round = 0; round < options.maxRounds; round++) {
    options.signal.throwIfAborted();
    const planned = await plan.preflight(round, reasoningStopRetries);
    const state = createRoundStreamState(options, planned.built.usesNativeTools);
    const streamedOutcome = await streamRoundWithRecovery(options, plan, planned, state);
    if (streamedOutcome.kind === 'retry') continue;
    const { streamed, request } = streamedOutcome;
    const parsed = parseRoundOutput(options, planned, state, streamed, request);

    if (parsed.calls?.length) {
      // The retry produced real work, so the next round may think again.
      reasoningStopRetries = 0;
      const continued = await toolRound.run(
        state.streamedAssistant,
        parsed.calls,
        parsed.assistantContent,
        parsed.assistantReasoning,
      );
      if (continued) continue;
      return buildApprovalTimeoutResult(options, round);
    }

    const emptyStop = handleEmptyOrReasoningStop({
      options,
      state,
      parsed,
      streamed,
      round,
      reasoningStopRetries,
    });
    if (emptyStop.action === 'continue') {
      reasoningStopRetries = emptyStop.reasoningStopRetries;
      continue;
    }
    if (emptyStop.action === 'return') return emptyStop.result;

    // The stop-check seam (plan §1C): after the model has stopped and before
    // the answer is published. Inert unless the workspace declares its gates;
    // a block pushes an internal mid-turn reason message and asks again, and
    // the budget is read off the transcript, so it cannot be reset mid-turn.
    const stopCheck = applyStopChecks({
      wiring: options.stopChecks,
      messages: options.messages,
      signal: options.signal,
      finishReason: streamed.finishReason,
      assistantContent: parsed.assistantContent,
      assistantReasoning: parsed.assistantReasoning,
      completeAnswer: (content, reasoning) =>
        state.streamedAssistant.completeAnswer(content, reasoning),
      onMessagesChanged: options.onMessagesChanged,
      onToken: options.onToken,
      today: options.today,
    });
    if (stopCheck.action === 'continue') continue;

    const finalized = finalizeAssistantRound({
      options,
      state,
      parsed,
      streamed,
      round,
      finalText,
    });
    if (finalized.action === 'continue') continue;
    return finalized.result;
  }

  return buildRoundCapResult(options, finalText);
}
