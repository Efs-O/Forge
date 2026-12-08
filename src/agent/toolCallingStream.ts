import { streamModelChatCompletion } from '../llm/ChatClient';
import type { ChatCompletionRequest, ToolCall } from '../llm/types';
import { stripHtmlDocumentBoilerplateFromFullText } from '../llm/HtmlDocumentBoilerplateStripper';
import { stripThinkingFromFullText } from '../llm/ThinkingChannelStripper';
import {
  ALL_FORMS,
  stripStructuredOutputFromFullText,
  type StructuredOutputForms,
} from '../tools/StructuredOutputParser';
import type { ToolCallingLoopOptions } from './ToolCallingLoop';
import { snapshotPromptRequest } from '../util/contextBudget';
import { fingerprintRequest } from '../sessions/requestFingerprint';

export function sanitizeText(
  text: string,
  stripThinking: boolean,
  toolNames?: ReadonlySet<string>,
  forms: StructuredOutputForms = ALL_FORMS,
): string {
  const withoutThinking = stripThinking ? stripThinkingFromFullText(text) : text;
  const withoutStructured = stripStructuredOutputFromFullText(withoutThinking, toolNames, forms);
  return stripHtmlDocumentBoilerplateFromFullText(withoutStructured);
}

export async function streamOnce(
  options: ToolCallingLoopOptions,
  request: ChatCompletionRequest,
  onToken: (token: string) => void,
  onReasoning: (token: string) => void,
  offeredToolNames: readonly string[],
): Promise<{
  finishReason: string | null;
  toolCalls: ToolCall[] | null;
  completionTokens?: number;
}> {
  const baseUrl = await options.resolveBaseUrl();
  if (options.onToolsOffered) options.onToolsOffered(offeredToolNames, fingerprintRequest(request));
  const promptSnapshot = options.onUsage ? snapshotPromptRequest(request) : undefined;
  return new Promise((resolve, reject) => {
    let capturedToolCalls: ToolCall[] | null = null;
    let completionTokens: number | undefined;
    void streamModelChatCompletion(
      baseUrl,
      request,
      options.model,
      {
        onToken,
        onReasoning,
        onDone: (finishReason) =>
          resolve({
            finishReason,
            toolCalls: capturedToolCalls,
            ...(completionTokens !== undefined ? { completionTokens } : {}),
          }),
        onError: reject,
        onToolCalls: (calls) => {
          capturedToolCalls = calls;
        },
        ...(options.onToolCallProgress ? { onToolCallProgress: options.onToolCallProgress } : {}),
        onUsage: (usage) => {
          completionTokens = usage.completion_tokens;
          if (promptSnapshot) options.onUsage?.(usage, promptSnapshot);
        },
        ...(options.onRequestStats ? { onRequestStats: options.onRequestStats } : {}),
      },
      options.signal,
      options.getApiKey?.() ?? options.apiKey,
      options.laneLabel,
    ).catch(reject);
  });
}
