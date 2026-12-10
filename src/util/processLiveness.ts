import { errorCode } from './errorCode';
/**
 * Single owner for "is this PID still running?".
 *
 * Used to reclaim resources whose owning process died without cleaning up —
 * today, shared-runtime lease files (`SharedRuntimeRegistry`).
 */

/** True when `pid` exists. EPERM from signal 0 means the process is alive but
 * belongs to another user; a recycled PID may conservatively retain stale state.
 */
export function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return errorCode(err) === 'EPERM';
  }
}

/**
 * Best estimate of when THIS process started, epoch ms, for hosts that cannot
 * read the OS start time — on Windows that read spawns PowerShell and can fail
 * (`osProcessStartMs` in `src/agentMesh/state/hostIdentity.ts`). Two properties
 * make it safe to put in a durable identity: it is stable across calls, so an
 * identity built from it never churns, and it is a second or two from the real
 * start, so a reader that CAN read the OS time still matches it.
 */
export function ownProcessStartMsEstimate(): number {
  return Math.max(0, Math.floor(Date.now() - process.uptime() * 1000));
}
