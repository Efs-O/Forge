/**
 * One headless writer per `<agent>:<sessionId>` across this extension host AND
 * across VS Code windows sharing the same agent-bus root.
 *
 * Shared by `antigravityIdeAsk.ts`, `agentBoardCliWake.ts` and
 * `directAgentAsk.ts`: two concurrent headless turns against the same
 * conversation collide in the CLI's store (measured 2026-12-10). Every caller
 * claims synchronously before its first `await` and releases in a `finally`
 * block on every exit path.
 *
 * The cross-window lock file lives under `<busRoot>/session-locks/` and reuses
 * `src/agentMesh/state/lock.ts`: a live holder in another window refuses
 * immediately (`deadline = Date.now()`, no blocking wait), and a dead holder is
 * reclaimed immediately.
 */
import { createHash } from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { busPaths } from '../bus/agentBus';
import { getHostIdentity, type HostId, type HostLivenessDeps } from '../state/hostIdentity';
import { acquireLock, LockTimeoutError, releaseLock } from '../state/lock';
import type { AgentKind } from './chatAgentLinks';

export const SESSION_LOCKS_DIR_NAME = 'session-locks';

export interface HeadlessSessionGuardOptions extends HostLivenessDeps {
  /** Bus root holding `session-locks/`. Defaults to `busPaths().root`. */
  busRoot?: string;
  /** Override for the claiming host identity (used in cross-window tests). */
  holder?: HostId;
}

interface HeldSessionLock {
  lockPath: string;
  holder: HostId;
}

const inFlight = new Map<string, HeldSessionLock>();

function sessionKey(agent: AgentKind, sessionId: string): string {
  return `${agent}:${sessionId}`;
}

/** Windows-safe lock file path for `<agent>:<sessionId>` under `<busRoot>/session-locks/`. */
export function sessionLockPath(busRoot: string, agent: AgentKind, sessionId: string): string {
  const safeId = sessionId.replace(/[^A-Za-z0-9._-]/g, '_');
  const fileName =
    safeId === sessionId
      ? `${agent}-${safeId}.lock`
      : `${agent}-${safeId}-${createHash('sha256').update(sessionId).digest('hex').slice(0, 8)}.lock`;
  return path.join(busRoot, SESSION_LOCKS_DIR_NAME, fileName);
}

/** Claim exclusive headless access to `<agent>:<sessionId>` in this process and
 *  across windows sharing `busRoot`. Returns `false` immediately when another
 *  live run already holds it; reclaims a lock left by a dead host. */
export function claimHeadlessSession(
  agent: AgentKind,
  sessionId: string,
  options?: HeadlessSessionGuardOptions,
): boolean {
  const key = sessionKey(agent, sessionId);
  if (inFlight.has(key)) return false;
  const busRoot = options?.busRoot ?? busPaths().root;
  const lockPath = sessionLockPath(busRoot, agent, sessionId);
  fs.mkdirSync(path.dirname(lockPath), { recursive: true });
  const holder = options?.holder ?? getHostIdentity(options);
  try {
    // Immediate refusal on a live holder: deadline === now avoids blocking the event loop.
    acquireLock(lockPath, holder, options ?? {}, Date.now());
  } catch (error) {
    if (error instanceof LockTimeoutError) return false;
    throw error;
  }
  inFlight.set(key, { lockPath, holder });
  return true;
}

/** Release exclusive headless access to `<agent>:<sessionId>`. */
export function releaseHeadlessSession(agent: AgentKind, sessionId: string): void {
  const key = sessionKey(agent, sessionId);
  const held = inFlight.get(key);
  inFlight.delete(key);
  if (held) releaseLock(held.lockPath, held.holder);
}

/** Test isolation for the process-wide headless session guard. */
export function resetHeadlessSessionGuardForTests(): void {
  for (const held of inFlight.values()) releaseLock(held.lockPath, held.holder);
  inFlight.clear();
}
