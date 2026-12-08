import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { CheckpointStack, MAX_CHECKPOINT_DEPTH } from '../../src/checkpoint/CheckpointStack';
import type { CheckpointSession } from '../../src/checkpoint/CheckpointStack';

describe('CheckpointStack', () => {
  let root: string;
  let checkpoints: CheckpointStack;
  let session: CheckpointSession;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-checkpoint-'));
    checkpoints = new CheckpointStack();
    session = checkpoints.beginTurn('turn-1');
  });

  afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

  it('restores binary files without UTF-8 conversion', async () => {
    const target = path.join(root, 'asset.bin');
    const original = Buffer.from([0, 255, 1, 254]);
    fs.writeFileSync(target, original);
    session.snapshotBefore(target);
    fs.writeFileSync(target, Buffer.from([9]));
    checkpoints.commitTurn(session);
    await checkpoints.undo();
    expect(fs.readFileSync(target)).toEqual(original);
  });

  it('removes a directory created during the turn', async () => {
    const target = path.join(root, 'new', 'nested');
    session.snapshotBefore(target);
    fs.mkdirSync(target, { recursive: true });
    fs.writeFileSync(path.join(target, 'file.txt'), 'new');
    checkpoints.commitTurn(session);
    await checkpoints.undo();
    expect(fs.existsSync(target)).toBe(false);
  });

  it('restores a recursively deleted directory', async () => {
    const target = path.join(root, 'tree');
    fs.mkdirSync(path.join(target, 'empty'), { recursive: true });
    fs.mkdirSync(path.join(target, 'nested'), { recursive: true });
    fs.writeFileSync(path.join(target, 'nested', 'text.txt'), 'before');
    session.snapshotBefore(target);
    fs.rmSync(target, { recursive: true });
    checkpoints.commitTurn(session);
    await checkpoints.undo();
    expect(fs.readFileSync(path.join(target, 'nested', 'text.txt'), 'utf8')).toBe('before');
    expect(fs.statSync(path.join(target, 'empty')).isDirectory()).toBe(true);
  });

  it('restores both sides of a move', async () => {
    const source = path.join(root, 'source.txt');
    const destination = path.join(root, 'destination.txt');
    fs.writeFileSync(source, 'source');
    session.snapshotBefore(source);
    session.snapshotBefore(destination);
    fs.renameSync(source, destination);
    checkpoints.commitTurn(session);
    await checkpoints.undo();
    expect(fs.readFileSync(source, 'utf8')).toBe('source');
    expect(fs.existsSync(destination)).toBe(false);
  });

  it('counts a path already back to its original state as restored, not as a conflict', async () => {
    const first = path.join(root, 'first.txt');
    const second = path.join(root, 'second.txt');
    fs.writeFileSync(first, 'first-before');
    fs.writeFileSync(second, 'second-before');
    const session = checkpoints.beginTurn('turn-partial');
    session.snapshotBefore(first);
    session.snapshotBefore(second);
    fs.writeFileSync(first, 'first-after');
    fs.writeFileSync(second, 'second-after');
    checkpoints.commitTurn(session);

    // Exactly the state an interrupted Undo leaves behind: the first path is
    // already back to what the turn found, so it no longer matches the
    // post-turn fingerprint, and comparing that alone would refuse Undo for good.
    fs.writeFileSync(first, 'first-before');
    await checkpoints.undo();
    expect(fs.readFileSync(first, 'utf8')).toBe('first-before');
    expect(fs.readFileSync(second, 'utf8')).toBe('second-before');
    expect(checkpoints.canUndo()).toBe(false);
  });

  it('does not destroy a dangling symlink it snapshotted', async () => {
    const target = path.join(root, 'target-dir');
    const link = path.join(root, 'linked');
    fs.mkdirSync(target);
    // A junction on Windows, a directory symlink elsewhere. Both dangle once
    // the target is gone, and fs.existsSync follows the link while lstat does
    // not, so the snapshot must be taken with lstat.
    fs.symlinkSync(target, link, process.platform === 'win32' ? 'junction' : 'dir');
    fs.rmSync(target, { recursive: true });

    const session = checkpoints.beginTurn('turn-dangling-link');
    session.snapshotBefore(link);
    fs.unlinkSync(link);
    fs.writeFileSync(link, 'a real file now');
    checkpoints.commitTurn(session);

    const undoFailure = await checkpoints.undo().then(
      () => undefined,
      (err: unknown) => err,
    );
    let recorded: fs.Stats | undefined;
    try {
      recorded = fs.lstatSync(link);
    } catch {
      recorded = undefined;
    }
    // A path that existed before the turn must never be destroyed by Undo.
    // Recreating a dangling link needs a privilege the Windows host usually
    // lacks, so there Undo refuses; what it must not do is delete the path.
    expect(recorded).toBeDefined();
    if (process.platform !== 'win32') {
      expect(undoFailure).toBeUndefined();
      expect(recorded?.isSymbolicLink()).toBe(true);
    }
  });

  it('removes a dangling symlink the turn created', async () => {
    const link = path.join(root, 'created-link');
    const gone = path.join(root, 'gone-dir');
    const session = checkpoints.beginTurn('turn-created-link');
    session.snapshotBefore(link);
    fs.mkdirSync(gone);
    fs.symlinkSync(gone, link, process.platform === 'win32' ? 'junction' : 'dir');
    fs.rmSync(gone, { recursive: true });
    checkpoints.commitTurn(session);

    await checkpoints.undo();
    let stillThere = true;
    try {
      fs.lstatSync(link);
    } catch {
      stillThere = false;
    }
    expect(stillThere).toBe(false);
  });

  it('restores a symlink the turn replaced with a directory', async () => {
    const target = path.join(root, 'target-dir');
    const link = path.join(root, 'linked');
    fs.mkdirSync(target);
    fs.symlinkSync(target, link, process.platform === 'win32' ? 'junction' : 'dir');
    const session = checkpoints.beginTurn('turn-link-to-dir');
    session.snapshotBefore(link);
    fs.unlinkSync(link);
    fs.mkdirSync(link);
    fs.writeFileSync(path.join(link, 'inner.txt'), 'created during the turn');
    checkpoints.commitTurn(session);

    await checkpoints.undo();
    expect(fs.lstatSync(link).isSymbolicLink()).toBe(true);
    expect(fs.realpathSync(link)).toBe(fs.realpathSync(target));
    expect(fs.existsSync(path.join(link, 'inner.txt'))).toBe(false);
  });

  it('retains the original state when the same file is snapshotted repeatedly', async () => {
    const target = path.join(root, 'repeat.txt');
    fs.writeFileSync(target, 'original');
    session.snapshotBefore(target);
    fs.writeFileSync(target, 'first write');
    session.snapshotBefore(target);
    fs.writeFileSync(target, 'second write');
    checkpoints.commitTurn(session);
    await checkpoints.undo();
    expect(fs.readFileSync(target, 'utf8')).toBe('original');
  });

  it('keeps exactly the most recent completed turn', async () => {
    const first = path.join(root, 'first.txt');
    fs.writeFileSync(first, 'before first');
    session.snapshotBefore(first);
    fs.writeFileSync(first, 'after first');
    checkpoints.commitTurn(session);

    session = checkpoints.beginTurn('turn-2');
    const second = path.join(root, 'second.txt');
    fs.writeFileSync(second, 'before second');
    session.snapshotBefore(second);
    fs.writeFileSync(second, 'after second');
    checkpoints.commitTurn(session);

    await checkpoints.keep();
    await checkpoints.undo();
    expect(fs.readFileSync(first, 'utf8')).toBe('before first');
    expect(fs.readFileSync(second, 'utf8')).toBe('after second');
  });

  it('keeps native per-file Undo when external CLI rollback is disabled', async () => {
    const target = path.join(root, 'native-tool.txt');
    fs.writeFileSync(target, 'before');
    checkpoints = new CheckpointStack({ externalCliRollbackEnabled: false });
    session = checkpoints.beginTurn('native-turn');
    session.snapshotBefore(target);
    fs.writeFileSync(target, 'after');
    checkpoints.commitTurn(session);

    expect(checkpoints.canUndo()).toBe(true);
    await checkpoints.undo();
    expect(fs.readFileSync(target, 'utf8')).toBe('before');
  });

  it('bounds undo history instead of growing for the life of the window', () => {
    const target = path.join(root, 'churn.txt');
    fs.writeFileSync(target, 'v0');
    for (let i = 0; i < MAX_CHECKPOINT_DEPTH + 5; i++) {
      session = checkpoints.beginTurn(`turn-${i}`);
      session.snapshotBefore(target);
      fs.writeFileSync(target, `v${i + 1}`);
      checkpoints.commitTurn(session);
    }

    expect(checkpoints.depth()).toBe(MAX_CHECKPOINT_DEPTH);
    expect(checkpoints.canUndo()).toBe(true);
  });

  it('exposes the newest pre-turn contents for review without consuming them', () => {
    const existing = path.join(root, 'existing.txt');
    const created = path.join(root, 'created.txt');
    fs.writeFileSync(existing, 'before');

    session = checkpoints.beginTurn('review-turn');
    session.snapshotBefore(existing);
    fs.writeFileSync(existing, 'after');
    session.snapshotBefore(created);
    fs.writeFileSync(created, 'new file');
    checkpoints.commitTurn(session);

    const pending = checkpoints.pendingSnapshots();
    expect(pending).toEqual(
      expect.arrayContaining([
        { filePath: existing, original: 'before' },
        { filePath: created, original: null },
      ]),
    );
    // Reviewing must not consume the checkpoint.
    expect(checkpoints.canUndo()).toBe(true);
    expect(checkpoints.pendingSnapshots()).toHaveLength(pending.length);
  });

  it('returns no review entries when nothing is pending', () => {
    expect(checkpoints.pendingSnapshots('never-used')).toEqual([]);
  });
});
