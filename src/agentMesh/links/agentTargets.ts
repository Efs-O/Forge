import { createHash } from 'crypto';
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

/** How long a listed target id stays addressable; list_agent_targets reports it. */
export const TARGET_TTL_MS = 50 * 60_000;
const RETIRED_TTL_MS = 24 * 60 * 60_000;
const MAX_CHATS = 128;
const MAX_RETIRED = 64;
const MAX_TARGETS = 2048;
interface Snapshot {
  cwd: string;
  expiresAt: number;
  targets: readonly AgentTarget[];
}

interface RetiredEntry extends Omit<AgentTarget, 'targetId'> {
  chatId: string;
  retiredAt: number;
}

/** Memory-only capabilities: a target belongs to one chat, folder and discovery. */
export class AgentTargetCatalog {
  private readonly snapshots = new Map<string, Snapshot>();
  private readonly retired = new Map<string, RetiredEntry>();
  private readonly pinned = new WeakMap<
    object,
    { chatId: string; cwd: string; target: AgentTarget }
  >();

  constructor(private readonly now: () => number = () => Date.now()) {}

  publish(
    chatId: string,
    cwd: string,
    targets: readonly Omit<AgentTarget, 'targetId'>[],
  ): AgentTarget[] {
    this.prune();
    const previous = this.snapshots.get(chatId);
    if (previous) {
      this.retireSnapshot(chatId, previous);
      this.snapshots.delete(chatId);
    }
    const seen = new Set<string>();
    const unique: Omit<AgentTarget, 'targetId'>[] = [];
    for (const target of targets) {
      const identity = agentTargetIdentity({ ...target, targetId: '' });
      if (seen.has(identity)) continue;
      seen.add(identity);
      unique.push(target);
    }
    if (unique.length > MAX_TARGETS)
      throw new Error('Too many CLI targets; discovery was refused.');
    while (this.snapshots.size >= MAX_CHATS) {
      const oldest = this.snapshots.keys().next().value;
      if (oldest === undefined) break;
      const evicted = this.snapshots.get(oldest);
      if (evicted) this.retireSnapshot(oldest, evicted);
      this.snapshots.delete(oldest);
    }
    const listed = unique.map((target) => ({
      ...target,
      targetId: stableTargetId(chatId, cwd, target),
    }));
    this.snapshots.set(chatId, { cwd, expiresAt: this.now() + TARGET_TTL_MS, targets: listed });
    return listed.map((target) => ({ ...target }));
  }

  /** Capture an accepted ask before queueing; later discovery/TTL cannot retarget it. */
  pin(request: object, chatId: string, cwd: string, targetId: string): AgentTarget {
    const target = this.resolve(chatId, cwd, targetId);
    return this.pinTarget(request, chatId, cwd, target);
  }

  /** Pin an already-validated target (e.g. from rediscovery) without a snapshot entry. */
  pinTarget(request: object, chatId: string, cwd: string, target: AgentTarget): AgentTarget {
    const copy = { ...target };
    this.pinned.set(request, { chatId, cwd, target: copy });
    return { ...copy };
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

  /** Look up an expired or replaced targetId for the same chat and folder. */
  findRetired(
    chatId: string,
    cwd: string,
    targetId: string,
  ): Omit<AgentTarget, 'targetId'> | undefined {
    this.prune();
    const entry = this.retired.get(targetId);
    if (!entry || entry.chatId !== chatId || entry.cwd !== cwd) return undefined;
    return {
      agent: entry.agent,
      kind: entry.kind,
      cwd: entry.cwd,
      title: entry.title,
      ...(entry.sessionId ? { sessionId: entry.sessionId } : {}),
      ...(entry.model ? { model: entry.model } : {}),
      ...(entry.effort ? { effort: entry.effort } : {}),
    };
  }

  /** Find an active target in the current snapshot matching the given identity. */
  findActiveByIdentity(
    chatId: string,
    cwd: string,
    candidate: Omit<AgentTarget, 'targetId'>,
  ): AgentTarget | undefined {
    this.prune();
    const snapshot = this.snapshots.get(chatId);
    if (!snapshot || snapshot.cwd !== cwd) return undefined;
    const identity = agentTargetIdentity({ ...candidate, targetId: '' });
    const match = snapshot.targets.find((t) => agentTargetIdentity(t) === identity);
    return match ? { ...match } : undefined;
  }

  private retireSnapshot(chatId: string, snapshot: Snapshot): void {
    const retiredAt = this.now();
    for (const target of snapshot.targets) {
      this.retired.delete(target.targetId);
      while (this.retired.size >= MAX_RETIRED) {
        const oldest = this.retired.keys().next().value;
        if (oldest === undefined) break;
        this.retired.delete(oldest);
      }
      this.retired.set(target.targetId, {
        chatId,
        agent: target.agent,
        kind: target.kind,
        cwd: target.cwd,
        title: target.title,
        ...(target.sessionId ? { sessionId: target.sessionId } : {}),
        ...(target.model ? { model: target.model } : {}),
        ...(target.effort ? { effort: target.effort } : {}),
        retiredAt,
      });
    }
  }

  private prune(): void {
    const now = this.now();
    for (const [id, entry] of this.snapshots) {
      if (entry.expiresAt <= now) {
        this.retireSnapshot(id, entry);
        this.snapshots.delete(id);
      }
    }
    for (const [targetId, entry] of this.retired) {
      if (entry.retiredAt + RETIRED_TTL_MS <= now) this.retired.delete(targetId);
    }
  }
}

/** Deterministic UUIDv8 scoped to chat, folder, and target identity so ids survive reloads. */
export function stableTargetId(
  chatId: string,
  cwd: string,
  target: Omit<AgentTarget, 'targetId'>,
): string {
  const hex = createHash('sha256')
    .update(JSON.stringify([chatId, cwd, agentTargetIdentity({ ...target, targetId: '' })]))
    .digest('hex');
  const variant = ((parseInt(hex.slice(16, 17), 16) & 0x3) | 0x8).toString(16);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-8${hex.slice(13, 16)}-${variant}${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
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
  agent: AgentKind | undefined,
): Promise<void> {
  if (kind === 'existing_session') return;
  if (!agent || agent === 'claude') {
    // Claude names its own session: the runtime mints the id, so the row carries no
    // model or effort pair.
    try {
      await resolveCliExecutable(bus.claude_cli, 'claude');
      targets.push({ agent: 'claude', kind: 'new_task', cwd, title: 'Claude Code (new session)' });
    } catch (error) {
      signal?.throwIfAborted();
      errors.push(discoveryFailure('Claude discovery failed', error));
    }
  }
  if (!agent || agent === 'antigravity') {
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
}

export async function discoverAgentTargets(
  config: ForgeConfig,
  cwd: string,
  signal?: AbortSignal,
  kind?: 'new_task' | 'existing_session',
  agent?: AgentKind,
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
  if (!agent || agent === 'claude') {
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
  }
  if (!agent || agent === 'codex') {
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
  }
  await appendFreshSessions(config.agent_bus, cwd, signal, targets, errors, kind, agent);
  return { targets, errors };
}

export interface RediscoverTargetResult {
  target?: AgentTarget;
  errors: string[];
}

/** Append rediscovery errors to the original miss message only when discovery failed. */
export function formatRediscoveryMiss(original: unknown, errors: readonly string[]): string {
  const base = original instanceof Error ? original.message : String(original);
  return errors.length === 0 ? base : `${base} Rediscovery: ${errors.join('; ')}`;
}

/** Re-discover a single agent's targets and return the one matching `targetId`, plus any errors. */
export async function rediscoverTarget(
  config: ForgeConfig,
  chatId: string,
  cwd: string,
  targetId: string,
  agent: AgentKind,
  signal?: AbortSignal,
): Promise<RediscoverTargetResult> {
  signal?.throwIfAborted();
  try {
    const { targets, errors } = await discoverAgentTargets(config, cwd, signal, undefined, agent);
    for (const target of targets) {
      const id = stableTargetId(chatId, cwd, target);
      if (id === targetId) return { target: { ...target, targetId: id }, errors };
    }
    return { errors };
  } catch (error) {
    signal?.throwIfAborted();
    if (error instanceof Error && error.name === 'AbortError') throw error;
    return { errors: [discoveryFailure('Target rediscovery failed', error)] };
  }
}
