import * as path from 'path';
import { CodexDiscovery } from '../state/codexDiscovery';
import { AntigravityDiscovery } from '../state/antigravityDiscovery';
import { readClaudeSessions } from '../bus/claudePeer';
import {
  findClaudeTranscriptInStore,
  listClaudeTranscriptsForCwd,
  readClaudeTranscriptMeta,
} from '../bus/claudeSessionStore';
import { resolveCliExecutable } from '../../cliAgents/resolveCliExecutable';
import type { ForgeConfig } from '../../config/types';
import type { AgentKind } from './chatAgentLinks';

export interface ExistingCandidate {
  agent: AgentKind;
  sessionId: string;
  title: string;
  state: 'live' | 'idle' | 'resumable';
  lastActivityMs: number;
  folderUnknown?: true;
  filePath?: string;
}

export function sameFolder(a: string, b: string): boolean {
  if (!a.trim() || !b.trim()) return false;
  const normalize = (value: string): string => {
    const resolved = path.resolve(value);
    return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
  };
  return normalize(a) === normalize(b);
}

export async function resolveCandidateForCwd(
  item: ExistingCandidate,
  cwd: string,
): Promise<ExistingCandidate | undefined> {
  if (!item.filePath) return item;
  try {
    const meta = await readClaudeTranscriptMeta(item.filePath, item.sessionId);
    if (meta.cwd !== undefined && !sameFolder(meta.cwd, cwd)) return undefined;
    return { ...item, title: meta.title };
  } catch {
    return item;
  }
}

export async function collectClaudeExisting(cwd: string): Promise<ExistingCandidate[]> {
  const byId = new Map<string, ExistingCandidate>();
  for (const session of readClaudeSessions()) {
    if (!session.sessionId || !sameFolder(session.cwd, cwd)) continue;
    byId.set(session.sessionId, {
      agent: 'claude',
      sessionId: session.sessionId,
      title: session.name,
      state: session.status === 'idle' ? 'idle' : 'live',
      lastActivityMs: session.startedAt ?? 0,
    });
  }
  for (const transcript of await listClaudeTranscriptsForCwd(cwd)) {
    if (byId.has(transcript.sessionId)) continue;
    byId.set(transcript.sessionId, {
      agent: 'claude',
      sessionId: transcript.sessionId,
      title: transcript.sessionId,
      state: 'resumable',
      lastActivityMs: transcript.updatedAtMs,
      filePath: transcript.filePath,
    });
  }
  return [...byId.values()];
}

export async function collectAntigravityExisting(
  executable: string,
  cwd: string,
  signal: AbortSignal | undefined,
  errors: string[],
): Promise<ExistingCandidate[]> {
  try {
    const sessions = await new AntigravityDiscovery({
      executable,
      cwd,
      timeoutMs: 15_000,
      ...(signal ? { signal } : {}),
    }).discoverSessions();
    const candidates: ExistingCandidate[] = [];
    for (const session of sessions) {
      if (session.cwd !== undefined && !sameFolder(session.cwd, cwd)) continue;
      candidates.push({
        agent: 'antigravity',
        sessionId: session.sessionId,
        title: session.title,
        state: 'resumable',
        lastActivityMs: session.updatedAt ? Date.parse(session.updatedAt) || 0 : 0,
        ...(session.cwd === undefined ? { folderUnknown: true } : {}),
      });
    }
    return candidates;
  } catch (error) {
    signal?.throwIfAborted();
    const detail = error instanceof Error ? error.message : String(error);
    errors.push(`Antigravity discovery failed: ${detail}`);
    return [];
  }
}

/** Uncapped lookup of a single session id in the agent's own store (`cwd` undefined means folder unknown). */
export async function findInStore(
  config: ForgeConfig,
  agent: AgentKind,
  sessionId: string,
  cwd: string,
  signal?: AbortSignal,
): Promise<{ sessionId: string; cwd?: string; title: string } | undefined> {
  if (agent === 'claude') {
    const live = readClaudeSessions().find((s) => s.sessionId === sessionId);
    if (live) return { sessionId, ...(live.cwd ? { cwd: live.cwd } : {}), title: live.name };
    const transcript = await findClaudeTranscriptInStore(sessionId);
    if (!transcript) return undefined;
    return {
      sessionId: transcript.sessionId,
      ...(transcript.cwd ? { cwd: transcript.cwd } : {}),
      title: transcript.title,
    };
  }
  if (agent === 'codex') {
    const executable = await resolveCliExecutable(config.agent_bus?.codex_cli ?? '', 'codex');
    const { threads } = await new CodexDiscovery({
      executable,
      cwd,
      timeoutMs: 15_000,
      ...(signal ? { signal } : {}),
    }).discover();
    const match = threads.find((t) => t.id === sessionId);
    return match
      ? { sessionId: match.id, cwd: match.cwd, title: match.name ?? match.preview ?? match.id }
      : undefined;
  }
  if (agent === 'antigravity') {
    const executable = await resolveCliExecutable(
      config.agent_bus?.antigravity_cli ?? '',
      'antigravity',
    );
    const sessions = await new AntigravityDiscovery({
      executable,
      cwd,
      timeoutMs: 15_000,
      ...(signal ? { signal } : {}),
    }).discoverSessions();
    const match = sessions.find((s) => s.sessionId === sessionId);
    return match
      ? { sessionId: match.sessionId, ...(match.cwd ? { cwd: match.cwd } : {}), title: match.title }
      : undefined;
  }
  return undefined;
}
