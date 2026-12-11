import { isJsonObject, parseJson } from '../../util/jsonInput';
import type { CliParseContext, StreamJsonProtocol } from '../types';

/**
 * The one owner of the pattern that says an agy conversation is gone:
 * `conversation "<id>" not found`. agy writes it twice — in the `error` field
 * of the `result` payload on stdout and as `error: …` on stderr (probes P1(a),
 * P5, P6). `isGoneMessage` in `askAgentRuntime.ts` does not match it (it wants
 * "session" or "thread" before "not found"), and widening that would change
 * the Claude and Codex paths that call it, so Antigravity owns its own pattern
 * here and phase 2's IDE route calls this same function.
 */
export function isAntigravityConversationNotFound(text: string): boolean {
  return /conversation "[^"]+" not found/.test(text);
}

/** The `state` values agy was measured emitting (P0-P4). Anything else is
 *  ignored, so a new agy state cannot fail a turn. */
const MEASURED_STATES: ReadonlySet<string> = new Set(['ACTIVE', 'DONE']);

/** The detail a non-`SUCCESS` result reports: agy's own `error` text, and only
 *  when it carried none, the status it answered with. */
function resultDetail(result: Record<string, unknown>): string {
  const error = result['error'];
  if (typeof error === 'string' && error.trim()) return error.trim();
  const status = result['status'];
  return `Antigravity CLI returned status "${typeof status === 'string' && status.trim() ? status : 'unknown'}".`;
}

/**
 * The Antigravity (`agy`) half of a warm stream-json session, measured on agy
 * 1.5.28: one process answers turn after turn, each stdin line
 * `{"event":"user","message":{"content":"<text>"}}` running one turn, and
 * `--resume <id>` rejoins the conversation. Every payload is nested under a key
 * named after its event.
 *
 * Built per session, so the protocol can remember the id it was resumed from
 * `buildArgs` and tell a rejoin from a conversation switch — the second way a
 * stored id goes dead. `--dangerously-skip-permissions` and never `--sandbox`:
 * with `--sandbox`, or with neither flag, agy's terminal cannot start a shell
 * (measured 2026-12-07), and a warm session has nobody to answer a permission
 * prompt.
 */
export function createAntigravityStreamProtocol(): StreamJsonProtocol {
  /** The id this session's process was spawned to resume, if any. */
  let resumedId: string | undefined;

  /** Adopt a reported `conversation_id`, and report the conversation gone when
   *  a resumed process answered as a different one. Never seen in the probes
   *  (agy fails rather than switches), so this is the guard. Returns false when
   *  it ended the turn instead, so the caller stops. */
  function adoptConversationId(id: string, ctx: CliParseContext): boolean {
    if (resumedId && id !== resumedId) {
      ctx.markSessionGone();
      ctx.setError(
        `Antigravity resumed conversation "${resumedId}" but answered as "${id}"; the stored id was dropped.`,
      );
      return false;
    }
    ctx.setSessionId(id);
    return true;
  }

  /** `step_update` progress: text pieces, and one status line per tool call. */
  function handleStep(raw: unknown, ctx: CliParseContext): void {
    if (!isJsonObject(raw)) return;
    const state = raw['state'];
    if (typeof state !== 'string' || !MEASURED_STATES.has(state)) return;
    const stepType = raw['step_type'];
    if (stepType === 'tool') {
      // The ACTIVE event carries `tool_name`; the DONE one of the same step
      // carries `tool_info.output`, which this chat does not show.
      if (state !== 'ACTIVE') return;
      const toolName = raw['tool_name'];
      if (typeof toolName === 'string' && toolName.trim()) {
        ctx.emitStatus(`[antigravity: ${toolName.trim()}]`);
      }
      return;
    }
    // `user_input`, the `system_message` a resume emits, and any step type agy
    // adds later carry no text for this chat.
    if (stepType !== 'agent_response') return;
    // Text arrives in either state. Every final DONE step of a reply carries
    // `text_delta: "\n"` (P0, P2, P3, P4); the DONE step before a tool call
    // carries none (P3), and there is nothing to emit for that one.
    const delta = raw['text_delta'];
    if (typeof delta === 'string' && delta) ctx.emitText(delta);
  }

  /** The terminal event of every turn. The result ends the turn, not the
   *  process: agy keeps answering on the same stdin. */
  function handleResult(raw: unknown, ctx: CliParseContext): void {
    const result = isJsonObject(raw) ? raw : {};
    if (result['status'] !== 'SUCCESS') {
      const detail = resultDetail(result);
      // P1(a): a resume of a conversation that no longer exists answers
      // `status: "ERROR"` with the id echoed back, and agy then exits by
      // itself (code 1, P6). The exit watcher must not overwrite this error.
      if (isAntigravityConversationNotFound(detail)) ctx.markSessionGone();
      ctx.setError(detail);
      return;
    }
    const conversationId = result['conversation_id'];
    if (typeof conversationId === 'string' && conversationId.trim()) {
      if (!adoptConversationId(conversationId.trim(), ctx)) return;
    }
    const response = result['response'];
    if (typeof response !== 'string') {
      // A `SUCCESS` with no text is not an empty answer to hand the user.
      ctx.setError('Antigravity CLI reported SUCCESS without a string response.');
      return;
    }
    // The reply already streamed as `text_delta` pieces; this only closes the
    // turn, so the text is not emitted a second time.
    ctx.setFinal(response);
  }

  return {
    label: 'Antigravity',
    logName: 'antigravity',
    env: {},
    buildArgs({ confirmedId, model }) {
      resumedId = confirmedId;
      const args = [
        '--input-format',
        'stream-json',
        '--output-format',
        'stream-json',
        '--dangerously-skip-permissions',
      ];
      // `requestedId` is ignored on purpose: agy cannot be handed an id up
      // front, it reports the one it created in its `init` event.
      if (confirmedId) args.push('--resume', confirmedId);
      if (model) args.push('--model', model);
      // `-p=` (empty prompt) is what puts agy in streaming print mode; a bare
      // `-p` waits for a task argument.
      args.push('-p=');
      return args;
    },
    encodeUserMessage(text) {
      return JSON.stringify({ event: 'user', message: { content: text } });
    },
    handleLine(line, ctx) {
      const trimmed = line.trim();
      if (!trimmed) return;
      const parsed = parseJson(trimmed);
      // A banner or warning line on stdout: P0-P5 saw none, and one must not
      // fail a turn. Same rule as Claude's adapter.
      if (!parsed.ok) return;
      if (!isJsonObject(parsed.value)) return;
      const event = parsed.value['event'];
      // JSON with no `event` field is as much noise as a line that is not JSON.
      if (typeof event !== 'string') return;

      if (event === 'init') {
        // Sent once per process, and again on a resume, with the conversation
        // id at the top level.
        const conversationId = parsed.value['conversation_id'];
        if (typeof conversationId === 'string' && conversationId.trim()) {
          adoptConversationId(conversationId.trim(), ctx);
        }
        return;
      }
      if (event === 'step_update') {
        handleStep(parsed.value['step_update'], ctx);
        return;
      }
      if (event === 'result') handleResult(parsed.value['result'], ctx);
      // `num_turns`, `usage`, `duration_seconds` and `finished_reason` are
      // cumulative over the conversation, not this turn or process (P2, P5),
      // so nothing here reads them.
    },
  };
}
