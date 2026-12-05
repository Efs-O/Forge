/**
 * The host-side schema for `AgentBoardPanelToHost`: what a board-panel message
 * must look like before `handleMessage` posts to the bus on its behalf.
 *
 * The union in `AgentBoardPanelMessages.ts` stays what the board webview
 * imports; this is the runtime half, pinned to it both ways like the sidebar's.
 */
import { z } from 'zod';
import type { UnionMatchesSchema } from '../../util/webviewMessageBoundary';
import type { AgentBoardPanelToHost } from './AgentBoardPanelMessages';

export const agentBoardPanelToHostSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('ready') }),
  z.object({ type: z.literal('start'), title: z.string(), body: z.string() }),
  z.object({
    type: z.literal('post'),
    threadId: z.string(),
    body: z.string(),
    to: z.string().exactOptional(),
  }),
  z.object({ type: z.literal('close'), threadId: z.string() }),
]) satisfies z.ZodType<AgentBoardPanelToHost>;

/**
 * Compile-time assertion, not a value anyone reads: assigning `true` fails to
 * type-check the moment the schema stops matching the hand-written type.
 *
 * @public knip: kept exported so `noUnusedLocals` does not delete the check.
 */
export const agentBoardPanelToHostMatchesSchema: UnionMatchesSchema<
  AgentBoardPanelToHost,
  z.infer<typeof agentBoardPanelToHostSchema>
> = true;
