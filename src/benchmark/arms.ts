import type { ModelConfig } from '../config/types';
import { z } from 'zod';
import { runToolCallingLoop } from '../agent/ToolCallingLoop';
import { injectSystemPrompt } from '../llm/SystemPromptInjector';
import { TemplateEngine } from '../llm/TemplateEngine';
import { mergeSampling } from '../llm/SamplingMerge';
import { withoutEffortWhenThinkingOff } from '../llm/RequestNormalizer';
import type { ChatMessage, ToolCall, ToolDefinition } from '../llm/types';
import { CliAgentDriver } from '../cliAgents/CliAgentDriver';
import type { CliAgentName, CliAgentRunStatus } from '../cliAgents/types';
import { parseJsonValue } from '../util/jsonInput';
import type { BenchmarkToolHost } from './toolHost';

interface QwenUsage {
  last?: { prompt_tokens: number; completion_tokens: number; total_tokens: number };
  rounds: number;
  prompt_tokens: number;
  completion_tokens: number;
  total_tokens: number;
}

export interface ArmCallbacks {
  event(kind: 'text' | 'reasoning' | 'tool' | 'error' | 'status', text: string): void;
  stdout(text: string): void;
  stderr(text: string): void;
  usage?(usage: { prompt_tokens: number; completion_tokens: number; total_tokens: number }): void;
}

export interface AgentExecution {
  status: 'completed' | 'failed' | 'timed_out' | 'cancelled';
  finalText: string;
  error?: string;
  qwenUsage?: QwenUsage;
  cliStatus?: CliAgentRunStatus;
  sessionId?: string;
}

function addUsage(
  target: QwenUsage,
  usage: { prompt_tokens: number; completion_tokens: number; total_tokens: number },
): void {
  target.last = usage;
  target.rounds += 1;
  target.prompt_tokens += usage.prompt_tokens;
  target.completion_tokens += usage.completion_tokens;
  target.total_tokens += usage.total_tokens;
}

function callText(call: ToolCall): string {
  return `${call.function.name} ${call.function.arguments}`;
}

async function dispatchCalls(
  calls: ToolCall[],
  messages: ChatMessage[],
  host: BenchmarkToolHost,
  signal: AbortSignal,
  callbacks: ArmCallbacks,
): Promise<void> {
  for (const call of calls) {
    callbacks.event('tool', callText(call));
    let result: string;
    try {
      result = await host.dispatch(call, signal);
    } catch (error) {
      result = `Tool call failed: ${error instanceof Error ? error.message : String(error)}`;
      callbacks.event('error', result);
    }
    messages.push({
      role: 'tool',
      tool_call_id: call.id,
      name: call.function.name,
      content: result,
    });
  }
}

/** One tool call as llama-server's OpenAI-compatible reply carries it. */
const toolCallSchema = z.object({
  id: z.string(),
  type: z.literal('function'),
  function: z.object({ name: z.string(), arguments: z.string() }),
});

/** The reply shape this arm reads from `POST /v1/chat/completions`. */
const completionResponseSchema = z.object({
  choices: z
    .array(
      z.object({
        message: z
          .object({
            content: z.string().nullish(),
            tool_calls: z.array(toolCallSchema).optional(),
          })
          .optional(),
      }),
    )
    .optional(),
  usage: z
    .object({
      prompt_tokens: z.number().optional(),
      completion_tokens: z.number().optional(),
      total_tokens: z.number().optional(),
    })
    .optional(),
});

/** llama-server's token counts only count when all three arrive together. */
const exactUsageSchema = z.object({
  prompt_tokens: z.number(),
  completion_tokens: z.number(),
  total_tokens: z.number(),
});

type CompletionResponse = z.infer<typeof completionResponseSchema>;

async function minimalCompletion(
  endpoint: string,
  model: string,
  messages: ChatMessage[],
  tools: ToolDefinition[],
  requestModel: ModelConfig | undefined,
  signal: AbortSignal,
): Promise<CompletionResponse> {
  // Use Forge's canonical sampler merge so preserve_thinking is placed in
  // chat_template_kwargs rather than accidentally sent as a top-level API
  // field. The only minimal-arm override is its reasoning level below.
  const request = mergeSampling({ model, messages, stream: true, tools }, requestModel, {
    allowPreserveThinking: true,
  });
  const reasoningEffort = requestModel?.reasoning_effort ?? 'low';
  // The arm uses the strict llama.cpp rule, withoutEffortWhenThinkingOff: thinking
  // off sends no effort (Strata answers the pair with HTTP 400), so the helper
  // strips it. The arm's effort sits in the kwargs, which both helpers strip.
  const requestBody = withoutEffortWhenThinkingOff({
    ...request,
    // Keep the neutral arm's loop and prompt minimal, but match the Forge
    // arm's configured Qwen reasoning level for this controlled comparison.
    chat_template_kwargs: {
      ...request.chat_template_kwargs,
      // Strata answers enable_thinking:true with none with HTTP 400, so a none
      // level turns thinking off here, and the helper then strips the effort.
      enable_thinking: requestModel?.think !== false && reasoningEffort !== 'none',
      reasoning_effort: reasoningEffort,
    },
  });
  const response = await fetch(`${endpoint}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    // Non-streaming: the arm reads one JSON completion.
    body: JSON.stringify({ ...requestBody, stream: false }),
    signal,
  });
  const body = await response.text();
  if (!response.ok) throw new Error(`llama-server HTTP ${response.status}: ${body.slice(0, 1000)}`);
  const checked = completionResponseSchema.safeParse(parseJsonValue(body));
  if (!checked.success)
    throw new Error(
      `llama-server at ${endpoint} returned a chat completion it cannot read: ${checked.error.message}`,
    );
  return checked.data;
}

export async function runQwenMinimal(
  endpoint: string,
  model: string,
  problem: string,
  host: BenchmarkToolHost,
  signal: AbortSignal,
  callbacks: ArmCallbacks,
  requestModel?: ModelConfig,
): Promise<AgentExecution> {
  // No Forge system prompt: the direct arm is intentionally just the Qwen
  // chat template's default system behavior plus the issue text and tools.
  const messages: ChatMessage[] = [{ role: 'user', content: problem }];
  const usage: QwenUsage = { rounds: 0, prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 };
  try {
    for (let round = 0; round < 100; round += 1) {
      signal.throwIfAborted();
      const response = await minimalCompletion(
        endpoint,
        model,
        messages,
        host.definitions(),
        requestModel,
        signal,
      );
      callbacks.stdout(`${JSON.stringify(response)}\n`);
      const message = response.choices?.[0]?.message;
      if (!message) throw new Error('llama-server returned no assistant message.');
      const exact = exactUsageSchema.safeParse(response.usage);
      if (exact.success) {
        addUsage(usage, exact.data);
        callbacks.usage?.(exact.data);
      }
      const calls = message.tool_calls ?? [];
      messages.push({
        role: 'assistant',
        content: message.content ?? null,
        ...(calls.length ? { tool_calls: calls } : {}),
      });
      if (message.content) callbacks.event('text', message.content);
      if (!calls.length)
        return { status: 'completed', finalText: message.content ?? '', qwenUsage: usage };
      await dispatchCalls(calls, messages, host, signal, callbacks);
    }
    return {
      status: 'completed',
      finalText: 'The agent reached the 100-round limit.',
      qwenUsage: usage,
    };
  } catch (error) {
    if (signal.aborted)
      return {
        status: 'timed_out',
        finalText: '',
        qwenUsage: usage,
        error: 'Qwen minimal arm timed out.',
      };
    return {
      status: 'failed',
      finalText: '',
      qwenUsage: usage,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

export async function runQwenForge(
  endpoint: string,
  modelName: string,
  problem: string,
  host: BenchmarkToolHost,
  signal: AbortSignal,
  callbacks: ArmCallbacks,
  configuredModel?: ModelConfig,
): Promise<AgentExecution> {
  const messages: ChatMessage[] = [{ role: 'user', content: problem }];
  const usage: QwenUsage = { rounds: 0, prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 };
  const model: ModelConfig = {
    ...configuredModel,
    name: modelName,
    provider: 'llama.cpp',
    // These are resolved from the live Qwen config by the lifecycle owner.
    think: configuredModel?.think ?? true,
    reasoning_effort: configuredModel?.reasoning_effort ?? 'low',
    strip_thinking_channels: configuredModel?.strip_thinking_channels ?? true,
    capabilities: ['tool-call'],
    sampling: { ...(configuredModel?.sampling ?? {}) },
  };
  // scripts/forge-bench.mjs bundles this file into a temp folder, so the
  // template folder is injected at build time instead of found from __dirname.
  const templateDir = process.env.FORGE_BENCH_TEMPLATE_DIR;
  if (!templateDir) {
    throw new Error(
      'FORGE_BENCH_TEMPLATE_DIR is not set; run the benchmark via scripts/forge-bench.mjs.',
    );
  }
  const templateEngine = new TemplateEngine(templateDir);
  try {
    const result = await runToolCallingLoop({
      resolveBaseUrl: async () => endpoint,
      model,
      messages,
      getToolDefinitions: host.definitions,
      signal,
      maxRounds: model.max_tool_rounds ?? 500,
      ...(model.sampling?.max_tokens !== undefined
        ? { maxOutputTokens: model.sampling.max_tokens }
        : {}),
      nativeTools: true,
      canUseThinkingKwargs: true,
      stripThinkingChannels: model.strip_thinking_channels ?? true,
      includeUsage: true,
      prepareMessages: (current) =>
        injectSystemPrompt(
          current,
          templateEngine,
          undefined,
          model.system_prompt,
          model.system_prompt_mode,
        ),
      onToken: (text) => {
        callbacks.stdout(text);
        callbacks.event('text', text);
      },
      onReasoning: (text) => callbacks.event('reasoning', text),
      onUsage: (value) => {
        const exact = {
          prompt_tokens: value.prompt_tokens,
          completion_tokens: value.completion_tokens,
          total_tokens: value.total_tokens,
        };
        addUsage(usage, exact);
        callbacks.usage?.(exact);
      },
      dispatchToolCalls: async (calls, current) =>
        dispatchCalls(calls, current, host, signal, callbacks),
      onMessagesChanged: () => undefined,
    });
    return { status: 'completed', finalText: result.finalText, qwenUsage: usage };
  } catch (error) {
    if (signal.aborted)
      return {
        status: 'timed_out',
        finalText: '',
        qwenUsage: usage,
        error: 'Qwen Forge arm timed out.',
      };
    return {
      status: 'failed',
      finalText: '',
      qwenUsage: usage,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

export async function runCliArm(
  cliName: CliAgentName,
  executable: string,
  problem: string,
  workspace: string,
  timeoutMs: number,
  signal: AbortSignal,
  callbacks: ArmCallbacks,
): Promise<AgentExecution> {
  const driver = new CliAgentDriver();
  const result = await driver.run({
    cliName,
    executable,
    task: problem,
    cwd: workspace,
    timeoutMs,
    signal,
    onEvent: (event) => callbacks.event(event.kind, event.text),
    onStdoutLine: (line) => callbacks.stdout(`${line}\n`),
    onStderr: (text) => callbacks.stderr(text),
  });
  return {
    status:
      result.status === 'completed'
        ? 'completed'
        : result.status === 'timed_out'
          ? 'timed_out'
          : result.status,
    finalText: result.finalText,
    ...(result.error ? { error: result.error } : {}),
    ...(result.sessionId ? { sessionId: result.sessionId } : {}),
    cliStatus: result.status,
  };
}
