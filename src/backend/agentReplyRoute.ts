/** Handle replies only while the matching question is still waiting for them. */

import {
  BUS_ID_PATTERN,
  questionIsWaiting,
  writeReply,
  type BusPaths,
} from '../agentMesh/bus/agentBus';
import { AgentRouteHttpError, requireText, type AgentRouteFields } from './agentRouteFields';

/** An answer may be longer than a new message: it is what Forge asked for. */
const MAX_REPLY_CHARS = 32_000;

/** Report delivered only when the question is pending; accept stale replies without writing them. */
export function handleAgentReplyRoute(options: { fields: AgentRouteFields; paths: BusPaths }): {
  status: number;
  body: Record<string, unknown>;
} {
  const { fields, paths } = options;
  const id = typeof fields['id'] === 'string' ? fields['id'] : '';
  if (!BUS_ID_PATTERN.test(id)) throw new AgentRouteHttpError(400, 'id must be the question id');
  const text = requireText(fields, MAX_REPLY_CHARS);
  if (!questionIsWaiting(paths, id)) {
    return {
      status: 200,
      body: {
        accepted: true,
        live: false,
        note: `Forge is not waiting on "${id}": that question was answered, withdrawn, or swept after 24 h. Nothing will read this reply - send it again as a message.`,
      },
    };
  }
  writeReply(paths, id, text);
  return { status: 200, body: { delivered: true } };
}
