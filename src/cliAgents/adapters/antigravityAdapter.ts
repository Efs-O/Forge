import type { CliAdapter } from '../types';
import { isJsonObject, parseJson } from '../../tools/jsonInput';

function errorDetailFor(obj: Record<string, unknown>, status: unknown): string {
  for (const key of ['error', 'message', 'response'] as const) {
    const value = obj[key];
    if (typeof value === 'string' && value.trim()) return value.trim();
  }
  return `Antigravity CLI returned status "${typeof status === 'string' && status.trim() ? status : 'unknown'}".`;
}

/**
 * One-shot Antigravity CLI (`agy`) adapter used to create or resume a linked
 * session. Invokes `agy -p <task> --output-format json` (plus `--resume`,
 * `--model`, `--effort` when configured) and parses the single JSON object:
 * `{"conversation_id":"<uuid>","status":"SUCCESS","response":"..."}`.
 */
export const antigravityAdapter: CliAdapter = {
  name: 'antigravity',
  buildArgs(task, options) {
    const args = ['-p', task, '--output-format', 'json'];
    if (options?.sessionId) args.push('--resume', options.sessionId);
    if (options?.model) args.push('--model', options.model);
    if (options?.effort) args.push('--effort', options.effort);
    return args;
  },
  handleLine(line, ctx) {
    const trimmed = line.trim();
    if (!trimmed) return;
    const parsed = parseJson(trimmed);
    if (!parsed.ok) {
      ctx.setError('Antigravity CLI emitted invalid JSON output.');
      return;
    }
    // An array or a scalar carries no fields to read: the same refusal as a
    // body that is not JSON at all.
    if (!isJsonObject(parsed.value)) {
      ctx.setError('Antigravity CLI emitted invalid JSON output.');
      return;
    }
    const obj = parsed.value;
    const conversationId = obj['conversation_id'];
    if (typeof conversationId === 'string' && conversationId.trim()) {
      ctx.setSessionId(conversationId.trim());
    }
    const status = obj['status'];
    if (status !== 'SUCCESS') {
      ctx.setError(errorDetailFor(obj, status));
      return;
    }
    const response = obj['response'];
    if (typeof response !== 'string') {
      ctx.setError('Antigravity CLI JSON output is missing a string response.');
      return;
    }
    if (response) ctx.emitText(response);
    ctx.setFinal(response);
  },
};
