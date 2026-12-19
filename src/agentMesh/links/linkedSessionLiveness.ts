import * as os from 'os';
import { claudeSessionsDir, readClaudeSessions } from '../bus/claudePeer';
import { findClaudeTranscriptInStore } from '../bus/claudeSessionStore';
import { agentDisplayName, type AgentKind, type AgentLink } from './chatAgentLinks';

/**
 * How old a linked Claude session's last transcript write may be before, with
 * no process registered for the session, the line reports it `stale`: the ask
 * resumes it headlessly and nothing is lost. One hour is a session that has
 * stopped working; the live cases (a turn writing minutes earlier) and the dead
 * ones (days old) sit far from it, so no line depends on the exact value. One
 * named constant, no config knob: the threshold is a fact about sessions, not a
 * setting the owner tunes.
 */
export const LINKED_SESSION_STALE_MS = 60 * 60_000;

type LinkedSessionLivenessState = 'live' | 'stale' | 'missing' | 'unknown';

export interface LinkedSessionLiveness {
  state: LinkedSessionLivenessState;
  /** The one line a chat reads before it asks. The stale and missing lines name
   *  what to do next, so no chat goes looking for the session on disk. */
  line: string;
}

/** How the last write reads at `now`: relative while recent, a date once old.
 *  A file stamped ahead of the clock (Windows mtime skew) reads as `just now`,
 *  never as a negative age. */
function describeLastWrite(updatedAtMs: number, now: number): string {
  const age = Math.max(0, now - updatedAtMs);
  if (age < 90_000) return 'just now';
  const minutes = Math.floor(age / 60_000);
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours} h ago`;
  return new Date(updatedAtMs).toISOString().slice(0, 10);
}

/**
 * Whether a linked session is reachable now, answered from what Forge already
 * keeps on this machine: Claude's process registry (`~/.claude/sessions`) and
 * its transcript store (`~/.claude/projects`), both read through their existing
 * lookups. Only Claude has both, so every other agent gets `unknown` and never
 * a guess: the ask itself probes a Codex thread when it runs.
 */
export async function describeLinkedSessionLiveness(
  agent: AgentKind,
  link: AgentLink,
  options?: { home?: string; now?: number },
): Promise<LinkedSessionLiveness> {
  if (agent !== 'claude') {
    return {
      state: 'unknown',
      line: `liveness unknown — Forge has no local store to check for ${agentDisplayName(agent)}; do not search the disk for it`,
    };
  }
  const home = options?.home ?? os.homedir();
  const now = options?.now ?? Date.now();
  const running = readClaudeSessions(claudeSessionsDir(home)).some(
    (session) => session.sessionId === link.sessionId,
  );
  const transcript = await findClaudeTranscriptInStore(link.sessionId, home);
  if (!transcript) {
    if (running)
      return {
        state: 'live',
        line: 'live: session process running; no transcript found under ~/.claude/projects',
      };
    return {
      state: 'missing',
      line: 'No transcript found under ~/.claude/projects — this machine never ran it; ask the owner to re-link; do not search the filesystem',
    };
  }
  const when = describeLastWrite(transcript.updatedAtMs, now);
  if (running)
    return {
      state: 'live',
      line: `live: session process running; transcript written ${when}`,
    };
  if (now - transcript.updatedAtMs <= LINKED_SESSION_STALE_MS)
    return {
      state: 'live',
      line: `live: transcript written ${when}; no process is registered for it, so asking resumes it headlessly`,
    };
  return {
    state: 'stale',
    line: `stale: last written ${when}; no process is registered for it; asking resumes it headlessly; do not search the filesystem`,
  };
}
