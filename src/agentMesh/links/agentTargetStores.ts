import { promises as fsp } from 'fs';
import * as os from 'os';
import * as path from 'path';
import { DEFAULT_ANTIGRAVITY_IDE_STORE } from '../../config/agentBusSchema';
import { CodexDiscovery } from '../state/codexDiscovery';
import {
  AntigravityDiscovery,
  type DiscoveredAntigravitySession,
} from '../state/antigravityDiscovery';
import { findCopilotSessionInStore, listCopilotSessions } from '../state/copilotSessionStore';
import { readClaudeSessions } from '../bus/claudePeer';
import {
  findClaudeTranscriptInStore,
  listClaudeTranscriptsForCwd,
  readClaudeTranscriptMeta,
} from '../bus/claudeSessionStore';
import { resolveCliExecutable } from '../../cliAgents/resolveCliExecutable';
import { describeError } from '../../util/describeError';
import { isMissingPath } from '../../util/errorCode';
import type { ForgeConfig } from '../../config/types';
import type { AgentKind } from './chatAgentLinks';

const ANTIGRAVITY_CLI_STORE = 'antigravity-cli';
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface ExistingCandidate {
  agent: AgentKind;
  sessionId: string;
  title: string;
  state: 'live' | 'idle' | 'resumable';
  lastActivityMs: number;
  folderUnknown?: true;
  ideStore?: true;
  filePath?: string;
}

export interface StoreLookupHit {
  sessionId: string;
  cwd?: string;
  title: string;
  ideStore?: true;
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

function toAntigravityCandidates(
  sessions: readonly DiscoveredAntigravitySession[],
  cwd: string,
  ideStore?: true,
): ExistingCandidate[] {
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
      ...(ideStore ? { ideStore: true } : {}),
    });
  }
  return candidates;
}

export async function collectCopilotExisting(
  cwd: string,
  errors: string[],
  home?: string,
): Promise<ExistingCandidate[]> {
  try {
    const listed = await listCopilotSessions(home);
    errors.push(...listed.errors);
    const candidates: ExistingCandidate[] = [];
    for (const session of listed.sessions) {
      if (!sameFolder(session.cwd, cwd)) continue;
      candidates.push({
        agent: 'copilot',
        sessionId: session.sessionId,
        title: session.title,
        state: 'resumable',
        lastActivityMs: session.updatedAtMs,
      });
    }
    return candidates;
  } catch (error) {
    errors.push(`Copilot discovery failed: ${describeError(error)}`);
    return [];
  }
}

export async function collectAntigravityExisting(
  executable: string,
  cwd: string,
  signal: AbortSignal | undefined,
  errors: string[],
  ideStore: string = DEFAULT_ANTIGRAVITY_IDE_STORE,
): Promise<ExistingCandidate[]> {
  const [cliResult, ideResult] = await Promise.allSettled([
    new AntigravityDiscovery({
      executable,
      cwd,
      timeoutMs: 15_000,
      ...(signal ? { signal } : {}),
    }).discoverSessions(),
    new AntigravityDiscovery({
      executable,
      cwd,
      appDataDir: ideStore,
      timeoutMs: 15_000,
      ...(signal ? { signal } : {}),
    }).discoverSessions(),
  ]);

  const byId = new Map<string, ExistingCandidate>();
  if (cliResult.status === 'fulfilled') {
    for (const candidate of toAntigravityCandidates(cliResult.value, cwd)) {
      byId.set(candidate.sessionId, candidate);
    }
  } else {
    signal?.throwIfAborted();
    const detail =
      cliResult.reason instanceof Error ? cliResult.reason.message : String(cliResult.reason);
    errors.push(`Antigravity discovery failed: ${detail}`);
  }

  if (ideResult.status === 'fulfilled') {
    for (const candidate of toAntigravityCandidates(ideResult.value, cwd, true)) {
      if (!byId.has(candidate.sessionId)) byId.set(candidate.sessionId, candidate);
    }
  } else {
    signal?.throwIfAborted();
    const detail =
      ideResult.reason instanceof Error ? ideResult.reason.message : String(ideResult.reason);
    errors.push(`Antigravity IDE discovery failed: ${detail}`);
  }
  return [...byId.values()];
}

async function hasAntigravityConversationFile(
  storeName: string,
  sessionId: string,
  home: string = os.homedir(),
): Promise<boolean> {
  if (!UUID_RE.test(sessionId)) return false;
  const dir = path.join(home, '.gemini', storeName, 'conversations');
  try {
    const entries = await fsp.readdir(dir);
    const prefix = `${sessionId.toLowerCase()}.`;
    return entries.some((name) => name.toLowerCase().startsWith(prefix));
  } catch (error) {
    if (isMissingPath(error)) return false;
    throw new Error(`Could not read Antigravity store "${dir}": ${describeError(error)}`, {
      cause: error,
    });
  }
}

async function findAntigravityInStore(
  config: ForgeConfig,
  sessionId: string,
  cwd: string,
  signal: AbortSignal | undefined,
  home?: string,
): Promise<StoreLookupHit | undefined> {
  const executable = await resolveCliExecutable(
    config.agent_bus?.antigravity_cli ?? '',
    'antigravity',
  );
  const ideStore = config.agent_bus?.antigravity_ide_store ?? DEFAULT_ANTIGRAVITY_IDE_STORE;
  let firstError: unknown;

  try {
    const cliSessions = await new AntigravityDiscovery({
      executable,
      cwd,
      timeoutMs: 15_000,
      ...(signal ? { signal } : {}),
    }).discoverSessions();
    const match = cliSessions.find((s) => s.sessionId === sessionId);
    if (match) {
      return {
        sessionId: match.sessionId,
        ...(match.cwd ? { cwd: match.cwd } : {}),
        title: match.title,
      };
    }
  } catch (error) {
    signal?.throwIfAborted();
    firstError = error;
  }

  try {
    const ideSessions = await new AntigravityDiscovery({
      executable,
      cwd,
      appDataDir: ideStore,
      timeoutMs: 15_000,
      ...(signal ? { signal } : {}),
    }).discoverSessions();
    const match = ideSessions.find((s) => s.sessionId === sessionId);
    if (match) {
      return {
        sessionId: match.sessionId,
        ...(match.cwd ? { cwd: match.cwd } : {}),
        title: match.title,
        ideStore: true,
      };
    }
  } catch (error) {
    signal?.throwIfAborted();
    firstError = firstError ?? error;
  }

  if (await hasAntigravityConversationFile(ANTIGRAVITY_CLI_STORE, sessionId, home)) {
    return { sessionId, title: sessionId };
  }
  if (await hasAntigravityConversationFile(ideStore, sessionId, home)) {
    return { sessionId, title: sessionId, ideStore: true };
  }
  if (firstError !== undefined) throw firstError;
  return undefined;
}

/** Uncapped lookup of a single session id in the agent's own store (`cwd` undefined means folder unknown). */
export async function findInStore(
  config: ForgeConfig,
  agent: AgentKind,
  sessionId: string,
  cwd: string,
  signal?: AbortSignal,
  home?: string,
): Promise<StoreLookupHit | undefined> {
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
    return findAntigravityInStore(config, sessionId, cwd, signal, home);
  }
  const copilot = await findCopilotSessionInStore(sessionId, home);
  return copilot
    ? { sessionId: copilot.sessionId, cwd: copilot.cwd, title: copilot.title }
    : undefined;
}
