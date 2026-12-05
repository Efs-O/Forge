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
