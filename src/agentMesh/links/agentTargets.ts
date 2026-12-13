import { randomUUID } from 'crypto';
import * as path from 'path';
import { CodexDiscovery } from '../state/codexDiscovery';
import { readClaudeSessions } from '../bus/claudePeer';
import { resolveCliExecutable } from '../../cliAgents/resolveCliExecutable';
import type { ForgeConfig } from '../../config/types';
import type { AgentKind } from './chatAgentLinks';

export interface AgentTarget {
  targetId: string;
  agent: AgentKind;
  kind: 'new_task' | 'existing_session';
  title: string;
  cwd: string;
  sessionId?: string;
  /** Existing sessions have unknown model/effort; never infer them from a title. */
  model?: string;
  effort?: string;
}

const TTL_MS = 10 * 60_000;
const MAX_CHATS = 128;
const MAX_TARGETS = 2048;
interface Snapshot {
  cwd: string;
  expiresAt: number;
  targets: readonly AgentTarget[];
}

/** Memory-only capabilities: a target belongs to one chat, folder and discovery. */
export class AgentTargetCatalog {
  private readonly snapshots = new Map<string, Snapshot>();
  private readonly pinned = new WeakMap<
    object,
    { chatId: string; cwd: string; target: AgentTarget }
  >();

  constructor(private readonly now: () => number = Date.now) {}

  publish(
    chatId: string,
    cwd: string,
    targets: readonly Omit<AgentTarget, 'targetId'>[],
  ): AgentTarget[] {
    this.prune();
    this.snapshots.delete(chatId);
    if (targets.length > MAX_TARGETS)
      throw new Error('Too many CLI targets; discovery was refused.');
    while (this.snapshots.size >= MAX_CHATS) {
      const oldest = this.snapshots.keys().next().value;
      if (oldest === undefined) break;
      this.snapshots.delete(oldest);
    }
    const listed = targets.map((target) => ({ ...target, targetId: randomUUID() }));
    this.snapshots.set(chatId, { cwd, expiresAt: this.now() + TTL_MS, targets: listed });
    return listed.map((target) => ({ ...target }));
  }

  /** Capture an accepted ask before queueing; later discovery/TTL cannot retarget it. */
  pin(request: object, chatId: string, cwd: string, targetId: string): AgentTarget {
    const target = this.resolve(chatId, cwd, targetId);
    this.pinned.set(request, { chatId, cwd, target });
    return { ...target };
  }

  resolve(chatId: string, cwd: string, targetId: string, request?: object): AgentTarget {
    const pinned = request ? this.pinned.get(request) : undefined;
    if (
      pinned &&
      pinned.chatId === chatId &&
      pinned.cwd === cwd &&
      pinned.target.targetId === targetId
    )
      return { ...pinned.target };
    this.prune();
    const snapshot = this.snapshots.get(chatId);
    const target =
      snapshot?.cwd === cwd ? snapshot.targets.find((t) => t.targetId === targetId) : undefined;
    if (!target)
      throw new Error(
        'CLI target is unknown or expired. Call list_agent_targets again; nothing was sent.',
      );
    return { ...target };
  }

  private prune(): void {
    for (const [id, entry] of this.snapshots)
      if (entry.expiresAt <= this.now()) this.snapshots.delete(id);
  }
}

/** Opaque ids change on rediscovery; pending-ask deduplication uses identity. */
export function agentTargetIdentity(target: AgentTarget): string {
  return JSON.stringify([
    target.agent,
    target.kind,
    target.cwd,
    target.sessionId,
    target.model,
    target.effort,
  ]);
}

export const agentTargetCatalog = new AgentTargetCatalog();

/** The shared failure line: a discovery source names itself, then the cause. */
function discoveryFailure(prefix: string, error: unknown): string {
  return `${prefix}: ${error instanceof Error ? error.message : String(error)}`;
}

/** The bus agents that have no discovery command of their own — no model list, no
 *  thread listing — so each is advertised by one row whenever its CLI resolves. A
 *  row for an agent that never appears in an `existing_session` listing is dropped,
 *  because a session it does not know about cannot be selected. */
async function appendFreshSessions(
  bus: NonNullable<ForgeConfig['agent_bus']>,
  cwd: string,
  signal: AbortSignal | undefined,
  targets: Omit<AgentTarget, 'targetId'>[],
  errors: string[],
  kind: 'new_task' | 'existing_session' | undefined,
): Promise<void> {
  if (kind === 'existing_session') return;
  // Claude names its own session: the runtime mints the id, so the row carries no
  // model or effort pair.
  try {
    await resolveCliExecutable(bus.claude_cli, 'claude');
    targets.push({ agent: 'claude', kind: 'new_task', cwd, title: 'Claude Code (new session)' });
  } catch (error) {
    signal?.throwIfAborted();
    errors.push(discoveryFailure('Claude discovery failed', error));
  }
  // Antigravity's model and effort come from `agent_bus`, which the runtime already
  // reads, so the row carries them only when configured and never demands a pair
  // the owner did not pick.
  try {
    await resolveCliExecutable(bus.antigravity_cli, 'antigravity');
    const model = bus.antigravity_model;
    const effort = bus.antigravity_effort;
    targets.push({
      agent: 'antigravity',
      kind: 'new_task',
      cwd,
      title: model ? `Antigravity (${model})` : 'Antigravity (new session)',
      ...(model ? { model } : {}),
      ...(effort ? { effort } : {}),
    });
  } catch (error) {
    signal?.throwIfAborted();
    errors.push(discoveryFailure('Antigravity discovery failed', error));
  }
}

export async function discoverAgentTargets(
  config: ForgeConfig,
  cwd: string,
  signal?: AbortSignal,
  kind?: 'new_task' | 'existing_session',
) {
  if (!config.agent_bus?.enabled) throw new Error('CLI agent messaging is disabled.');
  const targets: Omit<AgentTarget, 'targetId'>[] = [];
  const errors: string[] = [];
  const sameFolder = (folder: string): boolean => {
    const normalize = (value: string): string => {
      const resolved = path.resolve(value);
      return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
    };
    return normalize(folder) === normalize(cwd);
  };
  for (const session of readClaudeSessions()) {
    if (kind === 'new_task' || !session.sessionId || session.sdk || !sameFolder(session.cwd))
      continue;
    targets.push({
      agent: 'claude',
      kind: 'existing_session',
      title: session.name,
      cwd,
      sessionId: session.sessionId,
    });
  }
  try {
    const executable = await resolveCliExecutable(config.agent_bus.codex_cli, 'codex');
    const found = await new CodexDiscovery({
      executable,
      cwd,
      timeoutMs: 15_000,
      ...(signal ? { signal } : {}),
    }).discoverTargets(kind);
    for (const model of found.models) {
      for (const effort of model.supportedReasoningEfforts) {
        targets.push({
          agent: 'codex',
          kind: 'new_task',
          cwd,
          model: model.model,
          effort: effort.reasoningEffort,
          title: `${model.displayName} / ${effort.reasoningEffort}`,
        });
      }
    }
    for (const thread of found.threads.filter((thread) => sameFolder(thread.cwd))) {
      targets.push({
        agent: 'codex',
        kind: 'existing_session',
        cwd,
        sessionId: thread.id,
        title: thread.name ?? thread.preview ?? thread.id,
      });
    }
  } catch (error) {
    signal?.throwIfAborted();
    errors.push(discoveryFailure('Codex discovery failed', error));
  }
  await appendFreshSessions(config.agent_bus, cwd, signal, targets, errors, kind);
  return { targets, errors };
}
