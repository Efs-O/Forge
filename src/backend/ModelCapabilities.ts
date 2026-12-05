import type { ModelConfig } from '../config/types';
import { z } from 'zod';
import { readResponseJson } from '../tools/jsonInput';

export interface RuntimeModelCapabilities {
  source: 'runtime' | 'heuristic' | 'unknown';
  hasChatTemplate: boolean | null;
  likelySupportsTools: boolean | null;
  likelySupportsThinking: boolean | null;
  chatTemplate: string | null;
}

/**
 * `GET /props`, narrowed to the two fields the capability read looks at.
 * Their types stay `unknown` on purpose: the hints below walk whatever the
 * server put there, so the schema's job is only to prove the reply is an object.
 */
export const propsPayloadSchema = z.object({
  chat_template: z.unknown().exactOptional(),
  chat_template_caps: z.unknown().exactOptional(),
});

type PropsPayload = z.infer<typeof propsPayloadSchema>;

const TOOL_HINTS = ['tool', 'function', 'parallel_tool_calls'] as const;

const THINKING_HINTS = [
  'think',
  'reason',
  'preserve_thinking',
  'enable_thinking',
  '<think>',
  '<|thinking|>',
  'thought<|channel>',
  'reasoning_content',
  'reasoning_format',
  'bailing-think',
  'gpt-oss',
  'qwen3',
  'deepseek',
] as const;

const TOOL_TEMPLATE_HINTS = [
  'tool',
  'function',
  'command-r',
  'hermes',
  'firefunction',
  'functionary',
  'qwen',
  'mistral',
  'gpt-oss',
  'phi',
  'gemma',
  'llama-3',
  'llama3',
  'llama-4',
  'llama4',
  'deepseek',
] as const;

function asNonEmptyString(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value : null;
}

function containsHint(value: unknown, hints: readonly string[]): boolean {
  if (typeof value === 'string') {
    const lower = value.toLowerCase();
    return hints.some((hint) => lower.includes(hint));
  }
  if (typeof value === 'boolean') return value;
  if (Array.isArray(value)) return value.some((entry) => containsHint(entry, hints));
  if (value && typeof value === 'object') {
    return Object.entries(value as Record<string, unknown>).some(([key, entry]) => {
      const lowerKey = key.toLowerCase();
      return hints.some((hint) => lowerKey.includes(hint))
        ? Boolean(entry ?? true)
        : containsHint(entry, hints);
    });
  }
  return false;
}

function mergeCapabilityValues(
  runtimeValue: boolean | null,
  heuristicValue: boolean | null,
): boolean | null {
  return runtimeValue ?? heuristicValue;
}

function deriveHeuristicCapabilities(model?: ModelConfig): RuntimeModelCapabilities {
  const probe = [model?.name, model?.gguf_path, model?.endpoint]
    .filter(Boolean)
    .join(' ')
    .toLowerCase();
  if (!probe) {
    return {
      source: 'unknown',
      hasChatTemplate: null,
      likelySupportsTools: null,
      likelySupportsThinking: null,
      chatTemplate: null,
    };
  }

  const explicitTools = model?.capabilities?.includes('tool-call') ? true : null;
  const likelySupportsTools =
    explicitTools ?? (TOOL_TEMPLATE_HINTS.some((hint) => probe.includes(hint)) ? true : null);
  const likelySupportsThinking = THINKING_HINTS.some((hint) => probe.includes(hint)) ? true : null;

  return {
    source: 'heuristic',
    hasChatTemplate: null,
    likelySupportsTools,
    likelySupportsThinking,
    chatTemplate: null,
  };
}

function deriveRuntimeCapabilities(
  props: PropsPayload,
  heuristic: RuntimeModelCapabilities,
): RuntimeModelCapabilities {
  const chatTemplate = asNonEmptyString(props.chat_template);
  const caps = props.chat_template_caps;
  const runtimeTools =
    containsHint(caps, TOOL_HINTS) || containsHint(chatTemplate, TOOL_HINTS)
      ? true
      : chatTemplate === null && props.chat_template !== ''
        ? null
        : false;
  const runtimeThinking =
    containsHint(caps, THINKING_HINTS) || containsHint(chatTemplate, THINKING_HINTS)
      ? true
      : chatTemplate === null && props.chat_template !== ''
        ? null
        : false;

  return {
    source: 'runtime',
    hasChatTemplate:
      typeof props.chat_template === 'string' ? chatTemplate !== null : heuristic.hasChatTemplate,
    likelySupportsTools: mergeCapabilityValues(runtimeTools, heuristic.likelySupportsTools),
    likelySupportsThinking: mergeCapabilityValues(
      runtimeThinking,
      heuristic.likelySupportsThinking,
    ),
    chatTemplate,
  };
}

async function fetchProps(baseUrl: string): Promise<PropsPayload | null> {
  const response = await fetch(`${baseUrl}/props`);
  if (!response.ok) return null;
  const parsed = propsPayloadSchema.safeParse(await readResponseJson(response));
  return parsed.success ? parsed.data : null;
}

export async function inspectRuntimeModelCapabilities(
  baseUrl: string,
  model?: ModelConfig,
): Promise<RuntimeModelCapabilities> {
  const heuristic = deriveHeuristicCapabilities(model);
  try {
    const props = await fetchProps(baseUrl);
    if (!props) return heuristic;
    return deriveRuntimeCapabilities(props, heuristic);
  } catch {
    return heuristic;
  }
}
