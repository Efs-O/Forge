import type { ToolHandlerResult } from '../../src/tools/toolContract';

/** Narrow a tool result when a test specifically expects the text result variant. */
export function expectText(result: ToolHandlerResult): string {
  if (typeof result !== 'string') {
    throw new Error('Expected tool handler to return a text result');
  }
  return result;
}
