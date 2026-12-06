import type { CliAdapter } from '../types';
import { isJsonObject, parseJson } from '../../util/jsonInput';

function handleCodexItemEvent(
  eventType: unknown,
  item: Record<string, unknown>,
  ctx: Parameters<CliAdapter['handleLine']>[1],
): boolean {
  if (eventType === 'item.started' && item['type'] === 'command_execution') {
    ctx.emitStatus(`[codex: exec ${String(item['command'] ?? '')}]`);
    return true;
  }
  if (eventType === 'item.completed' && item['type'] === 'file_change') {
    const changes = item['changes'];
    const paths = Array.isArray(changes)
      ? changes.flatMap((change) =>
          isJsonObject(change) && typeof change['path'] === 'string' ? [change['path']] : [],
        )
      : [];
    ctx.emitStatus(`[codex: edit ${paths.join(', ') || '?'}]`);
    return true;
  }
  if (eventType === 'item.completed' && item['type'] === 'agent_message') {
    const text = typeof item['text'] === 'string' ? item['text'] : '';
    if (text) ctx.emitText(text);
    ctx.setFinal(text);
    return true;
  }
  return false;
}

function handleModernCodexEvent(
  obj: Record<string, unknown>,
  ctx: Parameters<CliAdapter['handleLine']>[1],
): boolean {
  const eventType = obj['type'];
  if (eventType === 'thread.started' && typeof obj['thread_id'] === 'string') {
    ctx.setSessionId(obj['thread_id']);
    return true;
  }
  const item = isJsonObject(obj['item']) ? obj['item'] : undefined;
  if (item && handleCodexItemEvent(eventType, item, ctx)) return true;
  if (eventType === 'turn.failed') {
    const failure = isJsonObject(obj['error']) ? obj['error'] : undefined;
    const message = failure?.['message'];
    ctx.setError(typeof message === 'string' ? message : 'codex CLI turn failed.');
    return true;
  }
  return false;
}

function handleLegacyCodexEvent(
  obj: Record<string, unknown>,
  ctx: Parameters<CliAdapter['handleLine']>[1],
): void {
  const msg = isJsonObject(obj['msg']) ? obj['msg'] : obj;
  const type = msg['type'];
  if (type === 'agent_message_delta' && typeof msg['delta'] === 'string') {
    ctx.emitText(msg['delta']);
    return;
  }
  if (type === 'exec_command_begin') {
    const command = msg['command'];
    const label = Array.isArray(command) ? command.join(' ') : String(command ?? '');
    ctx.emitStatus(`[codex: exec ${label}]`);
    return;
  }
  if (type === 'patch_apply_begin') {
    const changes = msg['changes'];
    const files = changes && typeof changes === 'object' ? Object.keys(changes) : [];
    ctx.emitStatus(`[codex: edit ${files.join(', ') || '?'}]`);
    return;
  }
  if (type === 'task_complete') {
    ctx.setFinal(typeof msg['last_agent_message'] === 'string' ? msg['last_agent_message'] : '');
    return;
  }
  if (type === 'error') {
    ctx.setError(
      typeof msg['message'] === 'string' ? msg['message'] : 'codex CLI reported an error.',
    );
  }
}

/**
 * Parses `codex exec <task> --json` JSONL protocol events (codex-rs
 * `msg.type`): agent_message_delta (text), exec_command_begin (status),
 * patch_apply_begin (status), task_complete (final), error.
 */
export const codexAdapter: CliAdapter = {
  name: 'codex',
  buildArgs(task, options) {
    // `--skip-git-repo-check`: codex exec refuses to start outside a trusted git
    // repository, which fails every delegation in a non-git workspace regardless
    // of sandbox level. That check is an interactive-CLI guardrail; blast radius
    // here is governed by --sandbox, which we always pass.
    const args = options?.sessionId
      ? ['exec', 'resume', options.sessionId, task, '--json', '--skip-git-repo-check']
      : ['exec', task, '--json', '--skip-git-repo-check', '--sandbox', 'danger-full-access'];
    if (options?.model) args.push('--model', options.model);
    if (options?.effort)
      args.push('-c', `model_reasoning_effort=${JSON.stringify(options.effort)}`);
    return args;
  },
  handleLine(line, ctx) {
    const trimmed = line.trim();
    if (!trimmed) return;
    const event = parseJson(trimmed);
    if (!event.ok) return; // non-JSON noise — ignore rather than fail the run
    if (!isJsonObject(event.value)) return;
    // Current codex exec JSONL protocol (0.144.x): lifecycle events are
    // top-level and useful payloads live under `item`.
    if (handleModernCodexEvent(event.value, ctx)) return;
    // Legacy codex-rs JSONL protocol retained for older installed CLIs.
    handleLegacyCodexEvent(event.value, ctx);
  },
};
