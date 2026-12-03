import * as fs from 'fs';
import { asRelativePath } from '../../util/WorkspacePaths';
import type { HostToWebview } from '../messageBridge';
import { diffContents } from '../../util/DiffUtils';
import { isExistingDirectory } from './callDiffBase';
import type { CheckpointSession } from '../../checkpoint/CheckpointStack';
import type { RecordedFileDiff } from './toolDispatchTypes';

/** Build a one-file change card from its pre-call snapshot, not the turn checkpoint.
 * Each call's card shows only that call's edits.
 */
export function postFileDiff(
  /** Where the card goes: `ToolDispatch`'s own `post`, or the buffered one a
   *  parallel-read round uses. */
  post: (msg: HostToWebview) => void,
  /** Whichever snapshot set this call belongs to — the turn's checkpoint, or the
   *  stack when there is none. Both expose `readSnapshotContent`. */
  snapshots: Pick<CheckpointSession, 'readSnapshotContent'>,
  resolvedPath: string,
  callBase: Map<string, string | null> | undefined,
  convId?: string,
  toolCallId?: string,
  recordFileDiff?: (diff: RecordedFileDiff) => void,
): void {
  const beforeContent = snapshots.readSnapshotContent(resolvedPath);
  if (beforeContent === undefined) return;
  if (isExistingDirectory(resolvedPath)) return;
  const base = callBase?.has(resolvedPath) ? (callBase.get(resolvedPath) ?? null) : beforeContent;

  const isDeleted = !fs.existsSync(resolvedPath);
  const afterContent = isDeleted ? '' : fs.readFileSync(resolvedPath, 'utf8');
  const isNew = base === null;
  const hunks = isDeleted ? null : diffContents(base ?? '', afterContent);
  const relPath = asRelativePath(resolvedPath);
  if (toolCallId) {
    recordFileDiff?.({ toolCallId, filePath: relPath, hunks, isNew, isDeleted });
  }
  post({
    type: 'fileDiff',
    ...(toolCallId ? { toolCallId } : {}),
    filePath: relPath,
    hunks,
    isNew,
    isDeleted,
    ...(convId ? { conversationId: convId } : {}),
  });
}
