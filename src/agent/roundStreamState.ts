/**
 * One round's stream state: the strippers, the quote-split guard and the
 * handlers a streamed round writes through. Split out of
 * `ToolCallingLoop.ts` when that file grew past the 450-line cap; the loop
 * keeps the round ladder and imports this factory once per round.
 */
import { HtmlDocumentBoilerplateStripper } from '../llm/HtmlDocumentBoilerplateStripper';
import { NextSuggestionStripper } from '../llm/NextSuggestionStripper';
import { QuoteSplitGuard, ThinkingChannelStripper } from '../llm/ThinkingChannelStripper';
import { StructuredOutputStripper } from '../tools/StructuredOutputParser';
import { textToolCallForms } from '../tools/TextToolCallMode';
import { getLogger } from '../util/logger';
import { StreamedAssistantTurn } from './StreamedAssistantTurn';
import type { ToolCallingLoopOptions } from './toolCallingLoopTypes';

export interface RoundStreamState {
  forms: ReturnType<typeof textToolCallForms>;
  rawAssistant: string;
  rawReasoning: string;
  streamedAssistant: StreamedAssistantTurn;
  thinking: ThinkingChannelStripper | null;
  // True once the round's stream has carried reasoning_content: the engine
  // already split, so the answer's content must not be marker-matched again.
  engineSplit: boolean;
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

export function createRoundStreamState(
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
  const quoteSplit = new QuoteSplitGuard();

  const emitVisible = (text: string): void => {
    if (!text) return;
    streamedAssistant.appendContent(text);
    options.onToken?.(text, streamedAssistant.createdAt);
  };
  const finishSuggestion = (): void => {
    emitVisible(suggestionStripper.finish().text);
  };
  const pushVisibleContent = (text: string): void => {
    if (!text) return;
    state.rawAssistant += text;
    const withoutMarkers = structured.push(text);
    const withoutHtml = html.push(withoutMarkers);
    const visible = thinking && !state.engineSplit ? thinking.push(withoutHtml) : withoutHtml;
    emitVisible(suggestionStripper.push(visible));
  };
  const quoteCallbacks = {
    onReasoning: (text: string): void => {
      if (!text || options.stripThinkingChannels) return;
      state.rawReasoning += text;
      streamedAssistant.appendReasoning(text);
      options.onReasoning?.(text, streamedAssistant.createdAt);
    },
    onVisible: pushVisibleContent,
    onDetected: (): void => {
      getLogger().info('quote-split reasoning detected; routing continuation through think router');
    },
  };
  const state: RoundStreamState = {
    forms,
    rawAssistant,
    rawReasoning,
    streamedAssistant,
    thinking,
    engineSplit: false,
    structured,
    html,
    suggestionStripper,
    emitVisible,
    finishSuggestion,
    tokenHandler: (token: string): void => {
      if (state.engineSplit && quoteSplit.pushContent(token, quoteCallbacks)) return;
      pushVisibleContent(token);
    },
    reasoningHandler: (token: string): void => {
      // The engine split thinking into its own channel; marker matching over the
      // answer would re-split it, and a quoted tag in the answer would flip the
      // channel. Stop matching once reasoning_content has been seen.
      state.engineSplit = true;
      quoteSplit.scanReasoning(token);
      if (options.stripThinkingChannels) return;
      quoteCallbacks.onReasoning(token);
    },
    resetForFallback: (): void => {
      forms = textToolCallForms(options.model, false);
      rawAssistant = '';
      rawReasoning = '';
      thinking = options.stripThinkingChannels ? new ThinkingChannelStripper() : null;
      structured = new StructuredOutputStripper(forms);
      html = new HtmlDocumentBoilerplateStripper();
      suggestionStripper = new NextSuggestionStripper();
      quoteSplit.reset();
      state.forms = forms;
      state.rawAssistant = rawAssistant;
      state.rawReasoning = rawReasoning;
      state.thinking = thinking;
      state.engineSplit = false;
      state.structured = structured;
      state.html = html;
      state.suggestionStripper = suggestionStripper;
    },
    flushTrailing: (): void => {
      quoteSplit.flush(quoteCallbacks);
      const trailingTool = structured.flush();
      const trailingHtml = html.push(trailingTool) + html.flush();
      const trailing = thinking && !state.engineSplit ? thinking.push(trailingHtml) : trailingHtml;
      emitVisible(suggestionStripper.push(trailing));
      finishSuggestion();
    },
  };
  return state;
}
