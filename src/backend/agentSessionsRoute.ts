/**
 * `GET /agent/sessions?agent=&folder=` — list known sessions across the four
 * agent stores for one folder, newest first, up to 20 per agent.
 *
 * Collectors run in parallel; one failing store adds an entry to `errors` and
 * the remaining stores are still returned.
 */
import type * as http from 'http';
import { DEFAULT_ANTIGRAVITY_IDE_STORE } from '../config/agentBusSchema';
import { resolveCliExecutable } from '../cliAgents/resolveCliExecutable';
import type { ForgeConfig } from '../config/types';
import { describeError } from '../util/describeError';
import {
  collectAntigravityExisting,
  collectClaudeExisting,
  collectCopilotExisting,
  resolveCandidateForCwd,
  sameFolder,
  type ExistingCandidate,
} from '../agentMesh/links/agentTargetStores';
import { agentKindSchema, type AgentKind } from '../agentMesh/links/chatAgentLinks';
import { CodexDiscovery } from '../agentMesh/state/codexDiscovery';
import { sendJson } from './controlHttp';

const ALL_AGENTS: readonly AgentKind[] = ['claude', 'codex', 'copilot', 'antigravity'];
const MAX_SESSIONS_PER_AGENT = 20;

interface AgentSessionRow {
  agent: AgentKind;
  sessionId: string;
  state: 'live' | 'idle' | 'resumable';
  store: 'cli' | 'ide';
  lastActivityMs: number;
  title: string;
  isCaller?: true;
}

export interface AgentSessionsReport {
  sessions: AgentSessionRow[];
  errors: string[];
}

export interface AgentSessionsQuery {
  agent?: AgentKind;
  folder: string;
  callerKind?: string;
  callerSessionId?: string;
}

/** The one role `AgentRoutesDeps` takes for `GET /agent/sessions`: known
 *  sessions across the four agent stores for a folder. Absent means 404. */
export interface AgentSessionDirectory {
  sessions?: (query: AgentSessionsQuery) => Promise<AgentSessionsReport> | AgentSessionsReport;
}

async function collectCodexForFolder(
  config: ForgeConfig,
  folder: string,
  errors: string[],
  signal?: AbortSignal,
): Promise<ExistingCandidate[]> {
  try {
    const executable = await resolveCliExecutable(config.agent_bus?.codex_cli ?? '', 'codex');
    const { threads } = await new CodexDiscovery({
      executable,
      cwd: folder,
      timeoutMs: 15_000,
      ...(signal ? { signal } : {}),
    }).discover();
    const candidates: ExistingCandidate[] = [];
    for (const thread of threads) {
      if (!sameFolder(thread.cwd, folder)) continue;
      candidates.push({
        agent: 'codex',
        sessionId: thread.id,
        title: thread.name ?? thread.preview ?? thread.id,
        state: 'resumable',
        lastActivityMs: thread.updatedAt ? thread.updatedAt * 1000 : 0,
      });
    }
    return candidates;
  } catch (error) {
    signal?.throwIfAborted();
    errors.push(`Codex discovery failed: ${describeError(error)}`);
    return [];
  }
}

async function collectClaudeForFolder(
  folder: string,
  errors: string[],
): Promise<ExistingCandidate[]> {
  try {
    const raw = await collectClaudeExisting(folder);
    const resolved = await Promise.all(raw.map((item) => resolveCandidateForCwd(item, folder)));
    return resolved.filter((item): item is ExistingCandidate => item !== undefined);
  } catch (error) {
    errors.push(`Claude discovery failed: ${describeError(error)}`);
    return [];
  }
}

async function collectAntigravityForFolder(
  config: ForgeConfig,
  folder: string,
  errors: string[],
  signal?: AbortSignal,
): Promise<ExistingCandidate[]> {
  try {
    const executable = await resolveCliExecutable(
      config.agent_bus?.antigravity_cli ?? '',
      'antigravity',
    );
    const ideStore = config.agent_bus?.antigravity_ide_store ?? DEFAULT_ANTIGRAVITY_IDE_STORE;
    return await collectAntigravityExisting(executable, folder, signal, errors, ideStore);
  } catch (error) {
    signal?.throwIfAborted();
    errors.push(`Antigravity discovery failed: ${describeError(error)}`);
    return [];
  }
}

function toSessionRows(
  candidates: readonly ExistingCandidate[],
  query: AgentSessionsQuery,
): AgentSessionRow[] {
  const sorted = [...candidates]
    .sort((a, b) => b.lastActivityMs - a.lastActivityMs)
    .slice(0, MAX_SESSIONS_PER_AGENT);
  return sorted.map((item) => {
    const isCaller =
      query.callerKind === item.agent &&
      query.callerSessionId !== undefined &&
      query.callerSessionId === item.sessionId;
    return {
      agent: item.agent,
      sessionId: item.sessionId,
      state: item.state,
      store: item.ideStore ? 'ide' : 'cli',
      lastActivityMs: item.lastActivityMs,
      title: item.title,
      ...(isCaller ? { isCaller: true as const } : {}),
    };
  });
}

/** Collect sessions across the requested agent(s) in parallel for `query.folder`. */
export async function collectAgentSessions(
  config: ForgeConfig,
  query: AgentSessionsQuery,
  options: { signal?: AbortSignal; home?: string } = {},
): Promise<AgentSessionsReport> {
  const targets = query.agent ? [query.agent] : ALL_AGENTS;
  const errors: string[] = [];
  const tasks = targets.map(async (agent): Promise<AgentSessionRow[]> => {
    const storeErrors: string[] = [];
    let candidates: ExistingCandidate[];
    switch (agent) {
      case 'claude':
        candidates = await collectClaudeForFolder(query.folder, storeErrors);
        break;
      case 'codex':
        candidates = await collectCodexForFolder(config, query.folder, storeErrors, options.signal);
        break;
      case 'copilot':
        candidates = await collectCopilotExisting(query.folder, storeErrors, options.home);
        break;
      case 'antigravity':
        candidates = await collectAntigravityForFolder(
          config,
          query.folder,
          storeErrors,
          options.signal,
        );
        break;
    }
    errors.push(...storeErrors);
    return toSessionRows(candidates, query);
  });
  const settled = await Promise.allSettled(tasks);
  const sessions: AgentSessionRow[] = [];
  for (const result of settled) {
    if (result.status === 'fulfilled') sessions.push(...result.value);
    else errors.push(`Session discovery failed: ${describeError(result.reason)}`);
  }
  return { sessions, errors };
}

/** Handle `GET /agent/sessions?agent=&folder=`. */
export async function handleAgentSessionsRoute(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  url: URL,
  deps: AgentSessionDirectory & { workspaceRoot?: string },
): Promise<void> {
  if (req.method !== 'GET') return sendJson(res, 405, { error: 'GET only' });
  const rawAgent = (url.searchParams.get('agent') ?? '').trim().toLowerCase();
  let agent: AgentKind | undefined;
  if (rawAgent) {
    const parsed = agentKindSchema.safeParse(rawAgent);
    if (!parsed.success) {
      return sendJson(res, 400, {
        error: `agent must be one of: ${ALL_AGENTS.join(', ')} (got "${rawAgent}")`,
      });
    }
    agent = parsed.data;
  }
  const folder = (url.searchParams.get('folder') ?? deps.workspaceRoot ?? '').trim();
  if (!folder) {
    return sendJson(res, 400, { error: 'folder is required (no workspace folder is open)' });
  }
  const callerKind = (url.searchParams.get('kind') ?? '').trim() || undefined;
  const callerSessionId = (url.searchParams.get('sessionId') ?? '').trim() || undefined;
  if (!deps.sessions) {
    return sendJson(res, 404, { error: 'sessions route is not wired' });
  }
  const report = await deps.sessions({
    ...(agent ? { agent } : {}),
    folder,
    ...(callerKind ? { callerKind } : {}),
    ...(callerSessionId ? { callerSessionId } : {}),
  });
  return sendJson(res, 200, report);
}
