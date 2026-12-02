import type { ChatCompletionRequest } from '../llm/types';
import type { ModelConfig } from '../config/types';
import { nativeOnlyToolCalls } from './TextToolCallMode';

/**
 * Returns a copy of the request with tools removed.
 * Used as a fallback when a model fails tool calls repeatedly.
 */
export function stripTools(request: ChatCompletionRequest): ChatCompletionRequest {
  const stripped: ChatCompletionRequest & { tool_choice?: unknown } = { ...request };
  delete stripped.tools;
  delete stripped.tool_choice;
  return stripped;
}

/** Counts native-call parse failures per conversation and switches to fenced text after the threshold. Tool errors, invalid arguments, refusals, and truncation do not count; reset after success so failures cannot leak across chats or persist forever. */
export class ToolFailureTracker {
  private readonly failures = new Map<string, number>();
  static readonly THRESHOLD = 10;

  /** Used when a caller has no conversation to attribute the failure to. */
  static readonly DEFAULT_KEY = '__default__';

  /** The server rejected this model's native tool-call JSON. */
  recordNativeParseFailure(conversationId = ToolFailureTracker.DEFAULT_KEY): void {
    this.failures.set(conversationId, (this.failures.get(conversationId) ?? 0) + 1);
  }

  /** How many parse failures this chat has — the notice the user sees quotes it. */
  streak(conversationId = ToolFailureTracker.DEFAULT_KEY): number {
    return this.failures.get(conversationId) ?? 0;
  }

  /**
   * Clears this conversation's streak. Call it after a tool call that ran,
   * after starting or clearing a chat, and when a conversation goes away — an
   * entry for a closed conversation is otherwise a count no one can clear.
   */
  reset(conversationId = ToolFailureTracker.DEFAULT_KEY): void {
    this.failures.delete(conversationId);
  }

  shouldStrip(conversationId = ToolFailureTracker.DEFAULT_KEY): boolean {
    return (this.failures.get(conversationId) ?? 0) >= ToolFailureTracker.THRESHOLD;
  }
}

/** A model configured for `text_tool_calls: native` cannot use the text fallback, so native schemas stay and each broken call is refused in place. */
export function stripDecision(
  tracker: ToolFailureTracker,
  conversationId: string,
  model: Pick<ModelConfig, 'text_tool_calls'>,
): { strip: boolean; warning: string | undefined } {
  if (!tracker.shouldStrip(conversationId)) return { strip: false, warning: undefined };
  const streak = tracker.streak(conversationId);
  if (nativeOnlyToolCalls(model)) {
    return {
      strip: false,
      warning:
        `Forge: ${streak} native tool calls from this model failed to parse in this chat. ` +
        'Its tools stay native: text_tool_calls is set to native, so this model has no text ' +
        'channel to fall back to.',
    };
  }
  return {
    strip: true,
    warning:
      `Forge: ${streak} native tool calls from this model failed to parse in this chat, so tools ` +
      'are now sent to it as text — which still works. A tool call that runs clears this.',
  };
}
