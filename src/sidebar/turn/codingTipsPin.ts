/** Pin the rendered tips block for a chat until compaction moves the window start.
 * This keeps the prompt prefix stable when the tips table changes mid-turn.
 * Tool descriptions read the same pin so both representations renew together.
 */

import { z } from 'zod';

import type { ConversationRuntime } from '../conversation/sessionTypes';
import { compactionWindowStart } from '../compaction/compactionWindow';
import { codingTipsPinSchema } from '../pinSchemas';
import { loadCodingTips } from '../../llm/codingTips';
import { splitToolTips, withToolTips } from '../../llm/toolTips';
import type { ToolDefinition } from '../../llm/types';

export type CodingTipsPin = z.infer<typeof codingTipsPinSchema>;

type TipsPinConversation = Pick<ConversationRuntime, 'compaction'> & {
  codingTipsPin?: CodingTipsPin;
};

/**
 * Called once per ROUND, from both `ModelTurn.ts`'s message preparation and its
 * tool-list builder: compaction can move the window mid-turn, and the request
 * that follows it must carry the renewed block rather than the stale one. The
 * tool list is built before the messages (`ToolCallingLoop.ts`), so this is what
 * creates the pin on a chat's first request. Mutates `conv`'s pin; the caller's
 * normal persist writes it. Returns the pinned block text ('' when there is none).
 */
export function ensureCodingTipsPin(
  conv: TipsPinConversation,
  workspaceRoot: string | undefined,
): string {
  const current = loadCodingTips(workspaceRoot)?.text ?? '';
  const windowStart = compactionWindowStart(conv.compaction);
  const pin = conv.codingTipsPin;
  if (!pin || pin.windowStart !== windowStart) {
    conv.codingTipsPin = { text: current, windowStart };
    return current;
  }
  return pin.text;
}

/**
 * What the system prompt must render: the pinned block, minus the rows that
 * belong inside a tool's description instead (`src/llm/toolTips.ts`).
 */
export function pinCodingTips(
  conv: TipsPinConversation,
  workspaceRoot: string | undefined,
): string | undefined {
  return splitToolTips(ensureCodingTipsPin(conv, workspaceRoot)).table || undefined;
}

/**
 * The advertised tools, with each one's tips appended to its description. Reads
 * the same pin as `pinCodingTips`, so tools and table renew together.
 */
export function withPinnedToolTips(
  conv: TipsPinConversation,
  workspaceRoot: string | undefined,
  defs: ToolDefinition[],
): ToolDefinition[] {
  return withToolTips(defs, splitToolTips(ensureCodingTipsPin(conv, workspaceRoot)).byTool);
}
