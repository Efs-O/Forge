import type { ToolDispatchRoundContext } from '../../src/sidebar/toolDispatch/toolDispatchTypes';
import type { CheckpointSession } from '../../src/checkpoint/CheckpointStack';
import type { ToolPermission } from '../../src/tools/ToolRegistry';

/** The session a turn opened, as a no-op stand-in. A round carries one because
 *  that is what every production round does: a call that changes files snapshots
 *  into this session, and refuses rather than writing with nothing to undo it
 *  from. A test that wants the no-session case says so with
 *  `checkpoint: undefined`. */
export function fakeCheckpointSession(): CheckpointSession {
  return {
    snapshotBefore: () => undefined,
    snapshotMissingBefore: () => undefined,
    readSnapshotContent: () => undefined,
  } as unknown as CheckpointSession;
}

export function toolDispatchRoundContext(
  allowed: Set<ToolPermission>,
  overrides: Partial<Omit<ToolDispatchRoundContext, 'allowed'>> = {},
): ToolDispatchRoundContext {
  return {
    allowed,
    convId: undefined,
    signal: undefined,
    checkpoint: fakeCheckpointSession(),
    budget: undefined,
    recordFileDiff: undefined,
    unavailableTools: undefined,
    setPlan: undefined,
    tellArrived: undefined,
    modelContext: undefined,
    ...overrides,
  };
}
