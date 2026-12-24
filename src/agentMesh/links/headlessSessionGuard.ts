/**
 * One headless writer per `<agent>:<sessionId>` across this extension host.
 *
 * Shared by `antigravityIdeAsk.ts`, `agentBoardCliWake.ts` and
 * `directAgentAsk.ts`: two concurrent headless turns against the same
 * conversation collide in the CLI's store (measured 2026-12-10). Every caller
 * claims synchronously before its first `await` and releases in a `finally`
 * block on every exit path.
 */
import type { AgentKind } from './chatAgentLinks';

const inFlight = new Set<string>();

function sessionKey(agent: AgentKind, sessionId: string): string {
  return `${agent}:${sessionId}`;
}

/** Claim exclusive headless access to `<agent>:<sessionId>`. Returns `false`
 *  when another headless run already holds it. */
export function claimHeadlessSession(agent: AgentKind, sessionId: string): boolean {
  const key = sessionKey(agent, sessionId);
  if (inFlight.has(key)) return false;
  inFlight.add(key);
  return true;
}

/** Release exclusive headless access to `<agent>:<sessionId>`. */
export function releaseHeadlessSession(agent: AgentKind, sessionId: string): void {
  inFlight.delete(sessionKey(agent, sessionId));
}

/** Test isolation for the process-wide headless session guard. */
export function resetHeadlessSessionGuardForTests(): void {
  inFlight.clear();
}
