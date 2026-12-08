import * as os from 'os';
import * as path from 'path';
import { errorMessage } from '../util/describeError';
import { getLogger } from '../util/logger';
import { coverageForPaths } from './CheckpointInventory';
import {
  DiskCheckpointStore,
  type CheckpointProgress,
  type PreparedDiskCheckpoint,
} from './DiskCheckpointStore';
import type { DiskCheckpointReference } from './CheckpointManifest';
import { DEFAULT_CHECKPOINT_LIMITS, type CheckpointLimits } from './CheckpointPolicy';
import { evictBeyondDepth, snapshotContents } from './checkpointHistory';
import {
  captureMemoryState,
  fingerprintMemoryState,
  memoryStateMatchesDisk,
  restoreMemoryState,
  type MemorySnapshotState,
} from './MemoryCheckpointState';

const log = getLogger();

export interface FileSnapshot {
  filePath: string;
  originalState: MemorySnapshotState;
  afterFingerprint?: string;
}

export interface Checkpoint {
  turnId: string;
  conversationId: string;
  snapshots: FileSnapshot[];
  diskSnapshots: DiskCheckpointReference[];
  createdAt: number;
  /** True once an Undo has begun restoring this checkpoint. A retry then
   *  tolerates the half-restored states that restore itself produced. */
  restoreAttempted?: boolean;
}

export interface WorkspaceCheckpointCapture {
  finish(): Promise<void>;
  discard(): Promise<void>;
}

export interface CheckpointStackOptions {
  storageRoot?: string;
  limits?: CheckpointLimits;
  externalCliRollbackEnabled?: boolean;
}

const DEFAULT_CONVERSATION_ID = '__default__';

export { MAX_CHECKPOINT_DEPTH } from './checkpointHistory';

export class CheckpointSession {
  private readonly pendingSnapshots: FileSnapshot[] = [];
  private readonly pendingDiskSnapshots: DiskCheckpointReference[] = [];
  private committed = false;

  constructor(
    readonly turnId: string,
    readonly conversationId: string,
    private readonly captureState: (target: string) => MemorySnapshotState,
    private readonly onCommit: (session: CheckpointSession) => void,
    private readonly diskStore: DiskCheckpointStore,
    readonly externalCliRollbackEnabled: boolean,
  ) {}

  snapshotBefore(filePath: string): void {
    if (this.committed) throw new Error('CheckpointSession: turn already committed');
    const abs = path.resolve(filePath);
    if (this.pendingSnapshots.some((snapshot) => snapshot.filePath === abs)) return;
    this.pendingSnapshots.push({ filePath: abs, originalState: this.captureState(abs) });
    log.debug(`[CheckpointStack] snapshotted ${abs}`);
  }

  /** Records a path that did not exist when the turn began. This is used for
   * processes whose writes happen outside Forge's tool dispatcher: after the
   * process exits, newly-created top-level paths can still be removed by Undo. */
  snapshotMissingBefore(filePath: string): void {
    if (this.committed) throw new Error('CheckpointSession: turn already committed');
    const abs = path.resolve(filePath);
    if (this.pendingSnapshots.some((snapshot) => snapshot.filePath === abs)) return;
    this.pendingSnapshots.push({ filePath: abs, originalState: { kind: 'missing' } });
    log.debug(`[CheckpointStack] recorded missing-before ${abs}`);
  }

  readSnapshotContent(filePath: string): string | null | undefined {
    const abs = path.resolve(filePath);
    const snapshot = this.pendingSnapshots.find((candidate) => candidate.filePath === abs);
    if (!snapshot) return undefined;
    if (snapshot.originalState.kind === 'missing') return null;
    if (snapshot.originalState.kind === 'file')
      return snapshot.originalState.content.toString('utf8');
    return undefined;
  }

  async prepareWorkspace(
    workspaceRoot: string,
    signal: AbortSignal,
    onProgress?: (progress: CheckpointProgress) => void,
  ): Promise<WorkspaceCheckpointCapture> {
    if (!this.externalCliRollbackEnabled) return disabledWorkspaceCapture();
    return this.prepareDiskCheckpoint(
      this.diskStore.prepare(this.turnId, workspaceRoot, { kind: 'workspace' }, signal, onProgress),
    );
  }

  async preparePaths(
    workspaceRoot: string,
    targets: readonly string[],
    signal: AbortSignal,
    onProgress?: (progress: CheckpointProgress) => void,
  ): Promise<WorkspaceCheckpointCapture> {
    if (!this.externalCliRollbackEnabled) return disabledWorkspaceCapture();
    return this.prepareDiskCheckpoint(
      this.diskStore.prepare(
        this.turnId,
        workspaceRoot,
        coverageForPaths(workspaceRoot, targets),
        signal,
        onProgress,
      ),
    );
  }

  commit(): void {
    if (this.committed) return;
    for (const snapshot of this.pendingSnapshots) {
      try {
        snapshot.afterFingerprint = fingerprintMemoryState(snapshot.filePath);
      } catch (err) {
        // One path the host cannot read back must not cost the whole turn its
        // Undo entry. That snapshot keeps no conflict metadata, which makes
        // Undo refuse for the path alone and say which one it was.
        log.warn(
          `[CheckpointStack] could not record the post-turn state of ${snapshot.filePath}: ${errorMessage(err)}. Undo will refuse for this path.`,
        );
      }
    }
    this.committed = true;
    this.onCommit(this);
  }

  snapshots(): readonly FileSnapshot[] {
    return this.pendingSnapshots;
  }

  diskSnapshots(): readonly DiskCheckpointReference[] {
    return this.pendingDiskSnapshots;
  }

  private async prepareDiskCheckpoint(
    pending: Promise<PreparedDiskCheckpoint>,
  ): Promise<WorkspaceCheckpointCapture> {
    if (this.committed) throw new Error('CheckpointSession: turn already committed');
    const prepared = await pending;
    return {
      finish: async () => {
        if (this.committed) throw new Error('CheckpointSession: turn already committed');
        const reference = await prepared.finish();
        if (reference) this.pendingDiskSnapshots.push(reference);
      },
      discard: () => prepared.discard(),
    };
  }
}

/** Per-conversation Keep/Undo stacks. Whole-workspace CLI snapshots are disk-backed. */
export class CheckpointStack {
  private readonly stacks = new Map<string, Checkpoint[]>();
  /** Conversations whose Keep/Undo is running. Undo reads the top of a stack,
   *  waits for disk I/O, and then removes the entry it restored, so a second
   *  action on the same conversation in that window would remove a different
   *  checkpoint and lose its undo. */
  private readonly inFlight = new Set<string>();
  private legacySession: CheckpointSession | null = null;
  private readonly diskStore: DiskCheckpointStore;
  private readonly externalCliRollbackEnabled: boolean;
  private readonly limits: CheckpointLimits;

  constructor(options: CheckpointStackOptions = {}) {
    this.externalCliRollbackEnabled = options.externalCliRollbackEnabled ?? true;
    this.limits = options.limits ?? DEFAULT_CHECKPOINT_LIMITS;
    this.diskStore = new DiskCheckpointStore(
      options.storageRoot ?? path.join(os.tmpdir(), `forge-checkpoints-${process.pid}`),
      this.limits,
    );
  }

  beginTurn(turnId: string, conversationId = DEFAULT_CONVERSATION_ID): CheckpointSession {
    const session = new CheckpointSession(
      turnId,
      conversationId,
      (target) => captureMemoryState(target, this.limits),
      (completed) => this.commitSession(completed),
      this.diskStore,
      this.externalCliRollbackEnabled,
    );
    this.legacySession = session;
    return session;
  }

  snapshotBefore(filePath: string): void {
    if (!this.legacySession) throw new Error('CheckpointStack: no active turn');
    this.legacySession.snapshotBefore(filePath);
  }

  commitTurn(session: CheckpointSession | null = this.legacySession): void {
    session?.commit();
    if (this.legacySession === session) this.legacySession = null;
  }

  private commitSession(session: CheckpointSession): void {
    // Do not re-capture every path merely to elide no-op snapshots. That second
    // recursive capture doubled peak memory and could OOM after a successful
    // mutation. A harmless no-op Undo is safer than another unbounded read.
    const changed = [...session.snapshots()];
    const diskSnapshots = [...session.diskSnapshots()];
    if (changed.length === 0 && diskSnapshots.length === 0) return;
    const stack = this.stackFor(session.conversationId);
    stack.push({
      turnId: session.turnId,
      conversationId: session.conversationId,
      snapshots: changed,
      diskSnapshots,
      createdAt: Date.now(),
    });
    for (const reference of evictBeyondDepth(stack)) {
      void this.diskStore.discard(reference).catch((err: Error) => {
        log.error(`[CheckpointStack] evicting oldest checkpoint failed: ${err.message}`);
      });
    }
    log.debug(
      `[CheckpointStack] committed conversation=${session.conversationId}, depth=${this.depth(session.conversationId)}`,
    );
  }

  async undo(conversationId = DEFAULT_CONVERSATION_ID): Promise<string[]> {
    this.reserveConversation(conversationId);
    try {
      return await this.undoTop(conversationId);
    } finally {
      this.inFlight.delete(conversationId);
    }
  }

  /** Refuse a second Keep or Undo for a conversation whose first is still
   *  running; the caller above always releases the reservation. */
  private reserveConversation(conversationId: string): void {
    if (this.inFlight.has(conversationId)) {
      throw new Error(
        `CheckpointStack: another Undo or Keep for conversation ${conversationId} is already running`,
      );
    }
    this.inFlight.add(conversationId);
  }

  /** One pass of Undo over the newest checkpoint of one conversation. */
  private async undoTop(conversationId: string): Promise<string[]> {
    const stack = this.stackFor(conversationId);
    const checkpoint = stack.at(-1);
    if (!checkpoint) throw new Error('CheckpointStack: nothing to undo');

    const restored: string[] = [];
    // Paths an earlier Undo attempt already put back. They no longer match the
    // post-turn fingerprint, so comparing only that would refuse the retry for
    // good and leave the checkpoint stuck under Keep.
    const { alreadyRestored, conflicts } = classifyMemorySnapshots(checkpoint);
    const failures: Error[] = [...conflicts];
    // A retry after a partial restore: the states this checkpoint's own restore
    // produced must not read as a change the user made after the turn.
    const resuming = checkpoint.restoreAttempted === true;
    for (const reference of checkpoint.diskSnapshots) {
      try {
        await this.diskStore.assertCurrent(reference, { tolerateOwnRestoreState: resuming });
      } catch (err) {
        failures.push(err instanceof Error ? err : new Error(String(err)));
      }
    }
    if (failures.length > 0) {
      throw new AggregateError(failures, 'CheckpointStack: Undo refused because workspace changed');
    }
    checkpoint.restoreAttempted = true;
    for (const snapshot of checkpoint.snapshots) {
      if (alreadyRestored.has(snapshot.filePath)) {
        restored.push(snapshot.filePath);
        continue;
      }
      try {
        restoreMemoryState(snapshot.filePath, snapshot.originalState);
        restored.push(snapshot.filePath);
      } catch (err) {
        failures.push(err instanceof Error ? err : new Error(String(err)));
        log.error(`[CheckpointStack] undo failed for ${snapshot.filePath}: ${errorMessage(err)}`);
      }
    }
    for (const reference of checkpoint.diskSnapshots) {
      try {
        restored.push(
          ...(await this.diskStore.restore(reference, { tolerateOwnRestoreState: resuming })),
        );
      } catch (err) {
        failures.push(err instanceof Error ? err : new Error(String(err)));
        log.error(`[CheckpointStack] disk undo failed: ${errorMessage(err)}`);
      }
    }
    if (failures.length > 0) {
      throw new AggregateError(
        failures,
        'CheckpointStack: Undo was incomplete; recovery data retained',
      );
    }
    // Remove the checkpoint this Undo actually restored. `pop` would take the
    // newest entry, which a turn that committed while Undo waited has added.
    const position = stack.lastIndexOf(checkpoint);
    if (position >= 0) stack.splice(position, 1);
    for (const reference of checkpoint.diskSnapshots) {
      try {
        await this.diskStore.discard(reference);
      } catch (err) {
        log.error(`[CheckpointStack] undo succeeded but cleanup failed: ${errorMessage(err)}`);
      }
    }
    log.info(
      `[CheckpointStack] undid turn ${checkpoint.turnId}, restored ${restored.length} path(s)`,
    );
    return [...new Set(restored)];
  }

  async keep(conversationId = DEFAULT_CONVERSATION_ID): Promise<void> {
    this.reserveConversation(conversationId);
    try {
      const stack = this.stackFor(conversationId);
      const checkpoint = stack.pop();
      if (!checkpoint) throw new Error('CheckpointStack: nothing to keep');
      for (const reference of checkpoint.diskSnapshots) {
        try {
          await this.diskStore.discard(reference);
        } catch (err) {
          log.error(`[CheckpointStack] kept changes but cleanup failed: ${errorMessage(err)}`);
        }
      }
      log.debug(`[CheckpointStack] kept conversation=${conversationId}, depth=${stack.length}`);
    } finally {
      this.inFlight.delete(conversationId);
    }
  }

  readSnapshotContent(filePath: string): string | null | undefined {
    return this.legacySession?.readSnapshotContent(filePath);
  }

  /**
   * Pre-turn contents of the files the newest checkpoint covers, for review
   * without consuming it. `null` content means the file did not exist before.
   */
  pendingSnapshots(
    conversationId = DEFAULT_CONVERSATION_ID,
  ): Array<{ filePath: string; original: string | null }> {
    return snapshotContents(this.stackFor(conversationId).at(-1));
  }

  depth(conversationId = DEFAULT_CONVERSATION_ID): number {
    return this.stackFor(conversationId).length;
  }
  canUndo(conversationId = DEFAULT_CONVERSATION_ID): boolean {
    return this.depth(conversationId) > 0;
  }

  async disposeConversation(conversationId: string): Promise<void> {
    const checkpoints = this.stacks.get(conversationId) ?? [];
    for (const checkpoint of checkpoints) {
      for (const reference of checkpoint.diskSnapshots) {
        try {
          await this.diskStore.discard(reference);
        } catch (err) {
          log.error(`[CheckpointStack] conversation cleanup failed: ${errorMessage(err)}`);
        }
      }
    }
    this.stacks.delete(conversationId);
  }

  async dispose(): Promise<void> {
    for (const conversationId of [...this.stacks.keys()]) {
      await this.disposeConversation(conversationId);
    }
    this.legacySession = null;
  }

  private stackFor(conversationId: string): Checkpoint[] {
    const existing = this.stacks.get(conversationId);
    if (existing) return existing;
    const created: Checkpoint[] = [];
    this.stacks.set(conversationId, created);
    return created;
  }
}

/** Split out of `undo`: every memory snapshot is either untouched since the
 *  turn, already restored by an earlier attempt, or a real conflict. */
function classifyMemorySnapshots(checkpoint: Checkpoint): {
  alreadyRestored: Set<string>;
  conflicts: Error[];
} {
  const alreadyRestored = new Set<string>();
  const conflicts: Error[] = [];
  for (const snapshot of checkpoint.snapshots) {
    if (!snapshot.afterFingerprint) {
      conflicts.push(
        new Error(`Checkpoint for ${snapshot.filePath} has no conflict metadata; Undo refused.`),
      );
    } else if (fingerprintMemoryState(snapshot.filePath) === snapshot.afterFingerprint) {
      continue;
    } else if (memoryStateMatchesDisk(snapshot.filePath, snapshot.originalState)) {
      alreadyRestored.add(snapshot.filePath);
    } else {
      conflicts.push(
        new Error(
          `Workspace changed after checkpoint ${checkpoint.turnId}: ${snapshot.filePath}. Undo refused.`,
        ),
      );
    }
  }
  return { alreadyRestored, conflicts };
}

function disabledWorkspaceCapture(): WorkspaceCheckpointCapture {
  return {
    finish: async () => undefined,
    discard: async () => undefined,
  };
}
