import type { ToolCall, ToolDefinition } from '../llm/types';
import { parseJson } from '../util/jsonInput';
import {
  ALL_FORMS,
  parseStructuredOutput,
  type StructuredOutputForms,
} from './StructuredOutputParser';

/**
 * Converts JSON-fenced fallback tool blocks into synthetic OpenAI-style tool calls.
 * This allows models without native function-calling support to request tools.
 * XML `<parameter>` values arrive as strings; `definitions` types them the way
 * llama-server's own parser would (a string-typed parameter stays a string).
 */
export function extractFallbackToolCalls(
  text: string,
  definitions: readonly ToolDefinition[] = [],
  forms: StructuredOutputForms = ALL_FORMS,
): ToolCall[] | null {
  // No definitions (tests, legacy callers): any ```json block may be a call.
  const toolNames = definitions.length
    ? new Set(definitions.map((d) => d.function.name))
    : undefined;
  const parsed = parseStructuredOutput(text, toolNames, forms);
  if (!parsed.length) return null;

  return parsed.map((call, index) => ({
    id: `fallback-tool-${Date.now()}-${index}`,
    type: 'function',
    function: {
      name: call.name,
      arguments: JSON.stringify(
        call.error !== undefined
          ? { __error: call.error }
          : typeArguments(call.name, call.arguments, definitions),
      ),
    },
  }));
}

function typeArguments(
  name: string,
  args: Record<string, unknown>,
  definitions: readonly ToolDefinition[],
): Record<string, unknown> {
  const properties = definitions.find((d) => d.function.name === name)?.function.parameters
    .properties;
  if (typeof properties !== 'object' || properties === null) return args;
  const typed: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(args)) {
    const prop = Object.getOwnPropertyDescriptor(properties, key)?.value;
    const type =
      typeof prop === 'object' && prop !== null && 'type' in prop ? prop.type : undefined;
    typed[key] =
      typeof value === 'string' && type !== undefined && type !== 'string'
        ? parseOrKeep(value)
        : value;
  }
  return typed;
}

/** A non-string parameter as JSON; unparseable text is left for the tool's validator to name. */
function parseOrKeep(value: string): unknown {
  const parsed = parseJson(value.trim());
  return parsed.ok ? parsed.value : value;
}
