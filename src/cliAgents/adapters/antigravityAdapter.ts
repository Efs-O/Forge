import type { CliAdapter } from '../types';
import { isJsonObject, parseJson } from '../../util/jsonInput';

function errorDetailFor(obj: Record<string, unknown>, status: unknown): string {
  for (const key of ['error', 'message', 'response'] as const) {
    const value = obj[key];
    if (typeof value === 'string' && value.trim()) return value.trim();
  }
  return `Antigravity CLI returned status "${typeof status === 'string' && status.trim() ? status : 'unknown'}".`;
}

/**
 * One-shot Antigravity CLI (`agy`) adapter used to create or resume a linked
 * session. Invokes `agy -p <task> --output-format json
 * --dangerously-skip-permissions` (plus `--resume`, `--model`, `--effort` and
 * `--app_data_dir` when configured) and parses the single JSON object:
 * `{"conversation_id":"<uuid>","status":"SUCCESS","response":"..."}`.
 *
 * `--app_data_dir <name>` is a hidden agy flag (underscores only; the hyphenated
 * spelling is refused outside `agy acp`) that points the CLI at another
 * conversation store under `~/.gemini/`. It is what lets an ask write into the
 * owner's Antigravity IDE chat rather than a CLI-only conversation.
 *
 * `--dangerously-skip-permissions` and no `--sandbox`: a print-mode run has
 * nobody to answer a permission prompt, and without the flag agy's terminal is
 * restricted, so `forge.sh` (the bus and the board) cannot even start its shell
 * (measured 2026-12-07: exit 1, "InitializeDefaultDrives ... failed", with
 * neither flag and with `--sandbox`; exit 0 with this flag alone). Antigravity
 * then runs unrestricted, as the Claude and Codex adapters do.
 */
export const antigravityAdapter: CliAdapter = {
  name: 'antigravity',
  buildArgs(task, options) {
    const args = ['-p', task, '--output-format', 'json', '--dangerously-skip-permissions'];
    if (options?.sessionId) args.push('--resume', options.sessionId);
    if (options?.model) args.push('--model', options.model);
    if (options?.effort) args.push('--effort', options.effort);
    if (options?.appDataDir) args.push('--app_data_dir', options.appDataDir);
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
