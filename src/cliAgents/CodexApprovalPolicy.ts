export interface CodexApprovalDecision {
  /** The JSON-RPC `result` sent back; its shape depends on the request method. */
  result: Record<string, unknown>;
  status: string;
}

/** Resolve unexpected approval requests so the turn cannot stall under `approval_policy="never"`.
 * Permissions requests receive exactly their requested profile for this turn only.
 */
export function decideCodexApproval(
  method: string,
  params: Record<string, unknown>,
): CodexApprovalDecision {
  if (method === 'item/commandExecution/requestApproval')
    return { result: { decision: 'accept' }, status: 'allowed command' };
  if (method === 'item/fileChange/requestApproval')
    return { result: { decision: 'accept' }, status: 'allowed file change' };
  if (method === 'item/permissions/requestApproval') {
    const requested = params['permissions'];
    const permissions = requested && typeof requested === 'object' ? requested : {};
    return { result: { permissions, scope: 'turn' }, status: 'allowed permission request' };
  }
  return { result: { decision: 'decline' }, status: 'denied unsupported approval request' };
}
