/** Visible, conversation-addressed progress that may be mirrored to an authorized surface. */
export type AgentProgressEvent =
  /**
   * A turn began. Emitted once per turn, before anything the turn says, and
   * the only signal that separates one turn from the next: a model-only turn
   * emits nothing else until it ends, so a sink that times turns had to build
   * its record from the closing event and reported every such turn as lasting
   * 0 s (audit F4). Mirrored surfaces ignore it - it carries no text, and
   * opening a progress message here would open one for every turn.
   */
  | { conversationId: string; kind: 'start' }
  /** Activity only. Reasoning text must never cross this event boundary. */
  | { conversationId: string; kind: 'reasoning' }
  | { conversationId: string; kind: 'commentary'; text: string }
  /** One completed mid-turn thought, emitted as its own message rather than edited commentary.
   * Remote chat clients can notify on new messages but may not notify on edits.
   */
  | { conversationId: string; kind: 'narration'; text: string }
  | { conversationId: string; kind: 'tool'; toolName: string }
  | { conversationId: string; kind: 'status'; text: string }
  /**
   * Replaces the headline of a mirrored progress message while the turn is
   * stuck on something that is not the model thinking — a cold `llama-server`
   * spawn, say. `text: undefined` restores the default headline.
   */
  | { conversationId: string; kind: 'phase'; text: string | undefined }
  /** Status event that is neither model output nor a tool, such as compaction or a mid-turn error.
   * Warnings latch in the mirrored message; info milestones may replace them.
   */
  | { conversationId: string; kind: 'notice'; text: string; severity: 'info' | 'warning' }
  /**
   * The turn is over. The only terminal signal this channel has, and the reason
   * it needs one: a progress message opened for a turn nobody queued has no
   * request to close it, so without this it would stay on "working…" and the
   * next turn would inherit the stale message.
   *
   * Outcome is decided by the turn lifecycle and says nothing about the
   * answer -- that arrives on its own through the mirror.
   */
  | { conversationId: string; kind: 'end'; outcome: 'ok' | 'error' | 'stopped' };

export type AgentProgressListener = (event: AgentProgressEvent) => void;

/** Redacts CLI tool arguments while retaining a useful user-facing milestone. */
export function summarizeCliProgress(cliName: string, detail: string): string {
  const action = /^\[[^:\]]+:\s*([a-zA-Z_][a-zA-Z0-9_-]*)/.exec(detail)?.[1]?.toLowerCase();
  // `run_command` is what agy names its shell tool (measured 2026-12-10); the
  // others are the Claude and Codex spellings.
  if (action === 'exec' || action === 'bash' || action === 'run_command') {
    return `${cliName}: running a command…`;
  }
  if (action === 'edit' || action === 'write') return `${cliName}: editing files…`;
  if (action === 'read') return `${cliName}: reading files…`;
  if (action === 'grep' || action === 'glob') return `${cliName}: searching files…`;
  return `${cliName}: working…`;
}
