import type { CliAdapter, StreamJsonProtocol } from '../types';
import { isJsonObject, parseJson } from '../../util/jsonInput';

/**
 * The Claude Code VS Code extension hides every transcript tagged with an SDK
 * entrypoint (`sdk-cli`, which `claude -p` gets by default) from its session
 * history. Tagging Forge's runs `claude-vscode` makes the Forge <-> Claude
 * exchange openable there, as Codex's already is. `cli` is not honoured under
 * `-p` (verified against CLI 2.1.270); `claude-vscode` is. Undocumented — if a
 * CLI update ignores it, sessions merely go back to being hidden.
 */
const CLAUDE_SPAWN_ENV: Readonly<Record<string, string>> = {
  CLAUDE_CODE_ENTRYPOINT: 'claude-vscode',
};
function summarizeToolInput(name: string, input: unknown): string {
  if (isJsonObject(input)) {
    const target = input['file_path'] ?? input['path'] ?? input['command'];
    if (typeof target === 'string') return `${name} ${target}`;
  }
  return name;
}

/** Read failed-result text from `errors` when `result` is absent, so missing sessions can be detected.
 */
function errorTextFor(obj: Record<string, unknown>): string {
  const result = typeof obj['result'] === 'string' ? obj['result'] : '';
  if (result.trim()) return result;
  const errors = Array.isArray(obj['errors']) ? obj['errors'] : [];
  const joined = errors.filter((entry): entry is string => typeof entry === 'string').join('; ');
  return joined.trim() ? joined : 'claude CLI reported an error result.';
}

/**
 * Parses `claude -p <task> --output-format stream-json --verbose` NDJSON:
 * - {"type":"assistant","message":{"content":[{"type":"text","text":...}]}}
 * - {"type":"assistant","message":{"content":[{"type":"tool_use","name":...,"input":...}]}}
 * - {"type":"result","is_error":bool,"result":"final text"}
 * `system`/`user` (tool_result) lines are intentionally ignored — Forge does
 * not run its own tool loop for this agent, it only relays progress.
 */
export const claudeAdapter: CliAdapter = {
  name: 'claude',
  spawnEnv: CLAUDE_SPAWN_ENV,
  buildArgs(task, options) {
    const args = [
      '-p',
      task,
      '--output-format',
      'stream-json',
      '--verbose',
      '--permission-mode',
      'bypassPermissions',
    ];
    if (options?.sessionId) args.push('--resume', options.sessionId);
    else if (options?.createSessionId) args.push('--session-id', options.createSessionId);
    if (!options?.sessionId && options?.sessionTitle) args.push('-n', options.sessionTitle);
    if (options?.model) args.push('--model', options.model);
    return args;
  },
  handleLine(line, ctx) {
    const trimmed = line.trim();
    if (!trimmed) return;
    const event = parseJson(trimmed);
    if (!event.ok) return; // non-JSON noise (banners, warnings) — ignore rather than fail the run
    if (!isJsonObject(event.value)) return;
    const obj = event.value;
    if (typeof obj['session_id'] === 'string') ctx.setSessionId(obj['session_id']);

    if (obj['type'] === 'assistant') {
      const message = isJsonObject(obj['message']) ? obj['message'] : undefined;
      const content = message?.['content'];
      if (!Array.isArray(content)) return;
      for (const block of content) {
        if (!isJsonObject(block)) continue;
        if (block['type'] === 'text' && typeof block['text'] === 'string') {
          ctx.emitText(block['text']);
        } else if (block['type'] === 'tool_use' && typeof block['name'] === 'string') {
          ctx.emitStatus(`[claude: ${summarizeToolInput(block['name'], block['input'])}]`);
        }
      }
      return;
    }

    if (obj['type'] === 'result') {
      const result = typeof obj['result'] === 'string' ? obj['result'] : '';
      if (obj['is_error'] === true) ctx.setError(errorTextFor(obj));
      else ctx.setFinal(result);
    }
  },
};

/**
 * The Claude half of a warm stream-json session (`CliAgentSession`): the argv
 * it spawns with, the entrypoint tag its child needs, the shape of one stdin
 * line, and the parser it shares with the one-shot adapter above. Built per
 * session. It lives here rather than in its own file because this file already
 * owns Claude's stream-json contract — splitting one CLI's argv, environment
 * and parser across two files would leave neither readable on its own.
 */
export function createClaudeStreamProtocol(): StreamJsonProtocol {
  return {
    label: 'Claude',
    logName: 'claude',
    env: CLAUDE_SPAWN_ENV,
    buildArgs({ confirmedId, requestedId, model }) {
      const args = [
        '-p',
        '--input-format',
        'stream-json',
        '--output-format',
        'stream-json',
        '--verbose',
        '--permission-mode',
        'bypassPermissions',
        ...(confirmedId ? ['--resume', confirmedId] : ['--session-id', requestedId]),
      ];
      if (model) args.push('--model', model);
      return args;
    },
    encodeUserMessage(text) {
      return JSON.stringify({
        type: 'user',
        message: { role: 'user', content: [{ type: 'text', text }] },
      });
    },
    handleLine: (line, ctx) => claudeAdapter.handleLine(line, ctx),
  };
}
