import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CheckpointStack } from '../../src/checkpoint/CheckpointStack';
import { assertCheckpointWithinLimits } from '../../src/checkpoint/CheckpointPolicy';
import { inventoryCheckpointCoverage } from '../../src/checkpoint/CheckpointInventory';
import { getLogger } from '../../src/util/logger';

const testRoots: string[] = [];

function fixture(limits = { maxBytes: 32 * 1024 * 1024, maxFiles: 10_000 }): {
  root: string;
  storage: string;
  stack: CheckpointStack;
} {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-disk-checkpoint-'));
  testRoots.push(base);
  const root = path.join(base, 'workspace');
  const storage = path.join(base, 'storage');
  fs.mkdirSync(root);
  return { root, storage, stack: new CheckpointStack({ storageRoot: storage, limits }) };
}

afterEach(() => {
  vi.restoreAllMocks();
  for (const root of testRoots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

// Room for the capture and the undo: every copied file is hashed and fsynced
// through its own handle (src/checkpoint/CheckpointFileIO.ts), and `npm run ci`
// runs the whole suite against the same disk, so a single test can pass the 5 s
// default per-test timeout. The file takes 488 ms on its own, and no assertion
// here is timing-based. Same remedy as test/unit/RequestDump.test.ts (6b8d7e7a).
describe('disk-backed workspace checkpoints', { timeout: 20_000 }, () => {
  it('silently treats ENOENT on a symlink target stat as a dangling file link', async () => {
    const { root } = fixture();
    const link = path.join(root, 'dangling-link');
    vi.spyOn(fs.promises, 'lstat').mockResolvedValue({ isSymbolicLink: () => true } as fs.Stats);
    const originalStat = fs.promises.stat;
    const missing = Object.assign(new Error('target gone'), { code: 'ENOENT' });
    vi.spyOn(fs.promises, 'stat').mockImplementation((target, options) =>
      path.resolve(String(target)) === link
        ? Promise.reject(missing)
        : originalStat(target, options),
    );
    vi.spyOn(fs.promises, 'readlink').mockResolvedValue('missing-target');
    const warning = vi.spyOn(getLogger(), 'warn').mockImplementation(() => undefined);

    const inventory = await inventoryCheckpointCoverage(
      root,
      { kind: 'paths', relativePaths: ['dangling-link'] },
      new AbortController().signal,
      'inventory',
    );
    expect(inventory.entries[0]).toMatchObject({ kind: 'symlink', linkType: 'file' });
    expect(warning).not.toHaveBeenCalled();
  });

  it('warns with the symlink path when target stat fails for a non-dangling reason', async () => {
    const { root } = fixture();
    const link = path.join(root, 'denied-link');
    vi.spyOn(fs.promises, 'lstat').mockResolvedValue({ isSymbolicLink: () => true } as fs.Stats);
    const originalStat = fs.promises.stat;
    const denied = Object.assign(new Error('permission denied'), { code: 'EACCES' });
    vi.spyOn(fs.promises, 'stat').mockImplementation((target, options) =>
      path.resolve(String(target)) === link
        ? Promise.reject(denied)
        : originalStat(target, options),
    );
    vi.spyOn(fs.promises, 'readlink').mockResolvedValue('target');
    const warning = vi.spyOn(getLogger(), 'warn').mockImplementation(() => undefined);

    const inventory = await inventoryCheckpointCoverage(
      root,
      { kind: 'paths', relativePaths: ['denied-link'] },
      new AbortController().signal,
      'inventory',
    );
    expect(inventory.entries[0]).toMatchObject({ kind: 'symlink', linkType: 'file' });
    expect(warning).toHaveBeenCalledWith(
      `[CheckpointInventory] could not stat symlink target ${link}: permission denied (EACCES)`,
    );
  });

  it('rejects a multi-gigabyte logical inventory without allocating its contents', () => {
    expect(() =>
      assertCheckpointWithinLimits(
        { totalBytes: 8 * 1024 ** 3, fileCount: 2_632 },
        { maxBytes: 2 * 1024 ** 3, maxFiles: 100_000 },
      ),
    ).toThrow(/8\.00 GiB.*maxBytes/i);
  });

  it('restores modified/deleted binary trees, removes creations, and never restores .forge', async () => {
    const { root, stack } = fixture();
    const binary = path.join(root, 'asset.bin');
    const deletedTree = path.join(root, 'tree');
    const liveConfig = path.join(root, '.forge', 'config.yaml');
    fs.writeFileSync(binary, Buffer.from([0, 255, 1, 254]));
    fs.mkdirSync(path.join(deletedTree, 'empty'), { recursive: true });
    fs.mkdirSync(path.join(deletedTree, 'nested'), { recursive: true });
    fs.writeFileSync(path.join(deletedTree, 'nested', 'file.txt'), 'before');
    fs.mkdirSync(path.dirname(liveConfig), { recursive: true });
    fs.writeFileSync(liveConfig, 'live-before');

    const checkpoint = stack.beginTurn('turn-1', 'conversation-1');
    const capture = await checkpoint.prepareWorkspace(root, new AbortController().signal);
    fs.writeFileSync(binary, Buffer.from([9]));
    fs.rmSync(deletedTree, { recursive: true });
    fs.mkdirSync(path.join(root, 'created', 'nested'), { recursive: true });
    fs.writeFileSync(path.join(root, 'created', 'nested', 'new.txt'), 'new');
    fs.writeFileSync(liveConfig, 'live-after');
    await capture.finish();
    stack.commitTurn(checkpoint);

    expect(stack.canUndo('conversation-1')).toBe(true);
    await stack.undo('conversation-1');
    expect(fs.readFileSync(binary)).toEqual(Buffer.from([0, 255, 1, 254]));
    expect(fs.readFileSync(path.join(deletedTree, 'nested', 'file.txt'), 'utf8')).toBe('before');
    expect(fs.statSync(path.join(deletedTree, 'empty')).isDirectory()).toBe(true);
    expect(fs.existsSync(path.join(root, 'created'))).toBe(false);
    expect(fs.readFileSync(liveConfig, 'utf8')).toBe('live-after');
  });

  it('detects same-size content changes even when the timestamp is restored', async () => {
    const { root, stack } = fixture();
    const target = path.join(root, 'same-size.txt');
    fs.writeFileSync(target, 'aaaa');
    const originalStat = fs.statSync(target);
    const checkpoint = stack.beginTurn('turn-hash', 'hash-conversation');
    const capture = await checkpoint.prepareWorkspace(root, new AbortController().signal);

    fs.writeFileSync(target, 'bbbb');
    fs.utimesSync(target, originalStat.atime, originalStat.mtime);
    await capture.finish();
    stack.commitTurn(checkpoint);
    expect(stack.canUndo('hash-conversation')).toBe(true);
    await stack.undo('hash-conversation');
    expect(fs.readFileSync(target, 'utf8')).toBe('aaaa');
  });

  it('restores changes across a bounded capture batch', async () => {
    const { root, stack } = fixture();
    const files = Array.from({ length: 20 }, (_, index) =>
      path.join(root, `file-${String(index).padStart(2, '0')}.txt`),
    );
    files.forEach((file, index) => fs.writeFileSync(file, `before-${index}`));

    const checkpoint = stack.beginTurn('turn-batches', 'batch-conversation');
    const capture = await checkpoint.prepareWorkspace(root, new AbortController().signal);
    for (const index of [0, 7, 8, 15, 19]) {
      fs.writeFileSync(files[index]!, `after-${index}`);
    }
    fs.rmSync(files[16]!);
    const created = path.join(root, 'created.txt');
    fs.writeFileSync(created, 'new');
    await capture.finish();
    stack.commitTurn(checkpoint);

    await stack.undo('batch-conversation');
    files.forEach((file, index) => {
      expect(fs.readFileSync(file, 'utf8')).toBe(`before-${index}`);
    });
    expect(fs.existsSync(created)).toBe(false);
  });

  it('verifies every blob before deleting any workspace content', async () => {
    const { root, storage, stack } = fixture();
    const target = path.join(root, 'protected.txt');
    fs.writeFileSync(target, 'before');
    const checkpoint = stack.beginTurn('turn-corrupt', 'corrupt-conversation');
    const capture = await checkpoint.prepareWorkspace(root, new AbortController().signal);
    fs.writeFileSync(target, 'after');
    await capture.finish();
    stack.commitTurn(checkpoint);

    const turn = fs.readdirSync(storage).find((name) => name.startsWith('turn-'))!;
    const blob = path.join(
      storage,
      turn,
      'blobs',
      fs.readdirSync(path.join(storage, turn, 'blobs'))[0]!,
    );
    fs.writeFileSync(blob, 'corrupted');

    await expect(stack.undo('corrupt-conversation')).rejects.toThrow(/Undo was incomplete/i);
    expect(fs.readFileSync(target, 'utf8')).toBe('after');
  });

  it('retries a disk Undo whose first attempt restored part of the workspace', async () => {
    const { root, stack } = fixture();
    const first = path.join(root, 'a-first.txt');
    const second = path.join(root, 'b-second.txt');
    fs.writeFileSync(first, 'first-before');
    fs.writeFileSync(second, 'second-before');
    const checkpoint = stack.beginTurn('turn-partial-disk', 'partial-conversation');
    const capture = await checkpoint.prepareWorkspace(root, new AbortController().signal);
    fs.writeFileSync(first, 'first-after');
    fs.writeFileSync(second, 'second-after');
    await capture.finish();
    stack.commitTurn(checkpoint);

    // The second file's replace fails, as it does on a contended or full disk:
    // the first is already back, so the retry must not be refused as a conflict.
    const realCopyFile = fs.promises.copyFile.bind(fs.promises);
    let blockRemaining = true;
    const copySpy = vi
      .spyOn(fs.promises, 'copyFile')
      .mockImplementation(
        async (
          source: Parameters<typeof fs.promises.copyFile>[0],
          destination: Parameters<typeof fs.promises.copyFile>[1],
        ) => {
          if (blockRemaining && path.basename(String(destination)) === 'b-second.txt') {
            blockRemaining = false;
            throw Object.assign(new Error('mock: no space left on device'), { code: 'ENOSPC' });
          }
          return realCopyFile(source, destination);
        },
      );
    await expect(stack.undo('partial-conversation')).rejects.toThrow(/Undo was incomplete/);
    expect(fs.readFileSync(first, 'utf8')).toBe('first-before');
    // The failed attempt got as far as deleting the second file: partial state.
    expect(fs.existsSync(second)).toBe(false);
    expect(stack.canUndo('partial-conversation')).toBe(true);
    copySpy.mockRestore();

    await stack.undo('partial-conversation');
    expect(fs.readFileSync(second, 'utf8')).toBe('second-before');
    expect(stack.canUndo('partial-conversation')).toBe(false);
  });

  it('removes the checkpoint it restored, not the newest one on the stack', async () => {
    const { root, stack } = fixture();
    const first = path.join(root, 'first.txt');
    const second = path.join(root, 'second.txt');
    fs.writeFileSync(first, 'first-before');
    fs.writeFileSync(second, 'second-before');
    const firstTurn = stack.beginTurn('turn-race-a', 'race-conversation');
    const captureA = await firstTurn.prepareWorkspace(root, new AbortController().signal);
    fs.writeFileSync(first, 'first-after');
    await captureA.finish();
    stack.commitTurn(firstTurn);

    // Undo reads the top of the stack, then waits for the disk. A turn that
    // finishes inside that window must not become the entry Undo removes.
    const undoing = stack.undo('race-conversation');
    const secondTurn = stack.beginTurn('turn-race-b', 'race-conversation');
    secondTurn.snapshotBefore(second);
    fs.writeFileSync(second, 'second-after');
    stack.commitTurn(secondTurn);
    await undoing;

    expect(fs.readFileSync(first, 'utf8')).toBe('first-before');
    expect(fs.readFileSync(second, 'utf8')).toBe('second-after');
    expect(stack.depth('race-conversation')).toBe(1);
    await stack.undo('race-conversation');
    expect(fs.readFileSync(second, 'utf8')).toBe('second-before');
  });

  it('refuses a second Undo or Keep for a conversation while one is in flight', async () => {
    const { root, stack } = fixture();
    const target = path.join(root, 'target.txt');
    fs.writeFileSync(target, 'before');
    const turn = stack.beginTurn('turn-inflight', 'inflight-conversation');
    const capture = await turn.prepareWorkspace(root, new AbortController().signal);
    fs.writeFileSync(target, 'after');
    await capture.finish();
    stack.commitTurn(turn);

    const undoing = stack.undo('inflight-conversation');
    await expect(stack.undo('inflight-conversation')).rejects.toThrow(/already running/i);
    await expect(stack.keep('inflight-conversation')).rejects.toThrow(/already running/i);
    await undoing;
    expect(fs.readFileSync(target, 'utf8')).toBe('before');
    expect(stack.canUndo('inflight-conversation')).toBe(false);
  });

  it('refuses to restore through a folder the turn replaced with a link out of the workspace', async () => {
    const { root, stack } = fixture();
    const outside = path.join(path.dirname(root), 'outside');
    const linked = path.join(root, 'linked');
    const inside = path.join(linked, 'file.txt');
    fs.mkdirSync(linked);
    fs.writeFileSync(inside, 'before');
    const checkpoint = stack.beginTurn('turn-escape', 'escape-conversation');
    const capture = await checkpoint.prepareWorkspace(root, new AbortController().signal);

    // The turn deletes the folder and leaves a link to somewhere else in its
    // place. Restoring file.txt by path text alone would write it into that
    // other directory, outside the workspace.
    fs.rmSync(linked, { recursive: true });
    fs.mkdirSync(outside);
    fs.symlinkSync(outside, linked, process.platform === 'win32' ? 'junction' : 'dir');
    await capture.finish();
    stack.commitTurn(checkpoint);

    const refusal = await stack.undo('escape-conversation').catch((err: unknown) => err);
    expect(refusal).toBeInstanceOf(AggregateError);
    const reasons = (refusal as AggregateError).errors.map((reason) => String(reason)).join('\n');
    expect(reasons).toContain('out of the workspace');
    expect(fs.existsSync(path.join(outside, 'file.txt'))).toBe(false);
    expect(fs.lstatSync(linked).isSymbolicLink()).toBe(true);
  });

  it('writes directory contents before applying the recorded directory mode', async () => {
    const { root, stack } = fixture();
    const dir = path.join(root, 'readonly-dir');
    const inside = path.join(dir, 'file.txt');
    fs.mkdirSync(dir);
    fs.writeFileSync(inside, 'before');
    fs.chmodSync(dir, 0o555);
    const checkpoint = stack.beginTurn('turn-dir-mode', 'mode-conversation');
    const capture = await checkpoint.prepareWorkspace(root, new AbortController().signal);
    // The turn made the folder writable and changed the file inside it, so the
    // restore has to put the read-only mode back after writing the file.
    fs.chmodSync(dir, 0o755);
    fs.writeFileSync(inside, 'after');
    await capture.finish();
    stack.commitTurn(checkpoint);

    const events: string[] = [];
    const realChmod = fs.promises.chmod.bind(fs.promises);
    const realCopyFile = fs.promises.copyFile.bind(fs.promises);
    vi.spyOn(fs.promises, 'chmod').mockImplementation(async (target, mode) => {
      events.push(`chmod:${path.basename(String(target))}`);
      return realChmod(target, mode);
    });
    vi.spyOn(fs.promises, 'copyFile').mockImplementation(async (source, destination) => {
      events.push(`copy:${path.basename(String(destination))}`);
      return realCopyFile(source, destination);
    });

    await stack.undo('mode-conversation');

    const copyIndex = events.indexOf('copy:file.txt');
    const chmodIndex = events.indexOf('chmod:readonly-dir');
    expect(copyIndex).toBeGreaterThanOrEqual(0);
    expect(chmodIndex).toBeGreaterThan(copyIndex);
    expect(fs.readFileSync(inside, 'utf8')).toBe('before');
    fs.chmodSync(dir, 0o755);
  });

  it('creates a parent folder before a child folder the manifest lists first', async () => {
    const { root, storage, stack } = fixture();
    const parent = path.join(root, 'a');
    const child = path.join(parent, 'b');
    const inner = path.join(child, 'inner.txt');
    fs.mkdirSync(child, { recursive: true });
    fs.writeFileSync(inner, 'before');

    const checkpoint = stack.beginTurn('turn-folder-order', 'order-conversation');
    const capture = await checkpoint.prepareWorkspace(root, new AbortController().signal);
    // The turn replaced the folder `a` with a file of the same name.
    fs.rmSync(parent, { recursive: true });
    fs.writeFileSync(parent, 'now a file');
    await capture.finish();
    stack.commitTurn(checkpoint);

    // The capture walks a folder before what is inside it, but the manifest
    // promises no such order, so this rewrites it to list `a/b` before `a`.
    // Creating the child first would try to mkdir under a file and stop there.
    const checkpointDir = fs.readdirSync(storage)[0]!;
    const manifestPath = path.join(storage, checkpointDir, 'manifest.committed.json');
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8')) as {
      originalEntries: Array<{ kind: string; relativePath: string }>;
    };
    const folders = manifest.originalEntries
      .filter((entry) => entry.kind === 'directory')
      .reverse();
    expect(folders.map((entry) => entry.relativePath)).toEqual(['a/b', 'a']);
    manifest.originalEntries = [
      ...folders,
      ...manifest.originalEntries.filter((entry) => entry.kind !== 'directory'),
    ];
    fs.writeFileSync(manifestPath, JSON.stringify(manifest));

    await stack.undo('order-conversation');

    expect(fs.statSync(parent).isDirectory()).toBe(true);
    expect(fs.readFileSync(inner, 'utf8')).toBe('before');
  });

  it('restores directory symlink targets without following them into the checkpoint', async () => {
    const { root, stack } = fixture();
    const firstTarget = path.join(root, 'target-one');
    const secondTarget = path.join(root, 'target-two');
    const link = path.join(root, 'linked-directory');
    fs.mkdirSync(firstTarget);
    fs.mkdirSync(secondTarget);
    const linkType = process.platform === 'win32' ? 'junction' : 'dir';
    fs.symlinkSync(firstTarget, link, linkType);
    const checkpoint = stack.beginTurn('turn-link', 'link-conversation');
    const capture = await checkpoint.prepareWorkspace(root, new AbortController().signal);

    fs.unlinkSync(link);
    fs.symlinkSync(secondTarget, link, linkType);
    await capture.finish();
    stack.commitTurn(checkpoint);
    await stack.undo('link-conversation');

    expect(fs.realpathSync(link)).toBe(fs.realpathSync(firstTarget));
  });

  it('does not retain a checkpoint for a read-only turn', async () => {
    const { root, storage, stack } = fixture();
    fs.writeFileSync(path.join(root, 'read-only.txt'), 'unchanged');
    const checkpoint = stack.beginTurn('turn-read', 'read-conversation');
    const capture = await checkpoint.prepareWorkspace(root, new AbortController().signal);
    await capture.finish();
    stack.commitTurn(checkpoint);

    expect(stack.canUndo('read-conversation')).toBe(false);
    expect(fs.readdirSync(storage)).toEqual([]);
  });

  it('blocks an over-budget scoped checkpoint before the delegated work starts', async () => {
    const { root, stack } = fixture({ maxBytes: 4, maxFiles: 100 });
    const target = path.join(root, 'too-large.txt');
    fs.writeFileSync(target, '12345');
    const checkpoint = stack.beginTurn('turn-limit', 'limit-conversation');

    await expect(
      checkpoint.preparePaths(root, [target], new AbortController().signal),
    ).rejects.toThrow(/did not start the external CLI.*maxBytes/i);
  });

  it('cancels preparation without leaving a pending checkpoint directory', async () => {
    const { root, storage, stack } = fixture();
    fs.writeFileSync(path.join(root, 'first.bin'), Buffer.alloc(128 * 1024, 1));
    fs.writeFileSync(path.join(root, 'second.bin'), Buffer.alloc(128 * 1024, 2));
    const controller = new AbortController();
    const checkpoint = stack.beginTurn('turn-cancel', 'cancel-conversation');

    await expect(
      checkpoint.prepareWorkspace(root, controller.signal, (progress) => {
        if (progress.phase === 'capture') controller.abort(new Error('cancelled by test'));
      }),
    ).rejects.toThrow(/cancelled by test/);
    expect(fs.readdirSync(storage)).toEqual([]);
  });

  it('Keep removes disk checkpoint data without changing the workspace', async () => {
    const { root, storage, stack } = fixture();
    const target = path.join(root, 'keep.txt');
    fs.writeFileSync(target, 'before');
    const checkpoint = stack.beginTurn('turn-keep', 'keep-conversation');
    const capture = await checkpoint.prepareWorkspace(root, new AbortController().signal);
    fs.writeFileSync(target, 'after');
    await capture.finish();
    stack.commitTurn(checkpoint);
    expect(fs.readdirSync(storage).length).toBe(1);

    await stack.keep('keep-conversation');
    expect(fs.readFileSync(target, 'utf8')).toBe('after');
    expect(fs.readdirSync(storage)).toEqual([]);
  });

  it('retains recovery data when a checkpoint blob is corrupt', async () => {
    const { root, storage, stack } = fixture();
    const target = path.join(root, 'corrupt.txt');
    fs.writeFileSync(target, 'before');
    const checkpoint = stack.beginTurn('turn-corrupt', 'corrupt-conversation');
    const capture = await checkpoint.prepareWorkspace(root, new AbortController().signal);
    fs.writeFileSync(target, 'after!');
    await capture.finish();
    stack.commitTurn(checkpoint);
    const checkpointDir = path.join(storage, fs.readdirSync(storage)[0]!);
    const blob = path.join(
      checkpointDir,
      'blobs',
      fs.readdirSync(path.join(checkpointDir, 'blobs'))[0]!,
    );
    fs.writeFileSync(blob, 'xxxxxx');

    await expect(stack.undo('corrupt-conversation')).rejects.toThrow(/recovery data retained/);
    expect(stack.canUndo('corrupt-conversation')).toBe(true);
    expect(fs.existsSync(checkpointDir)).toBe(true);
  });

  it('keeps checkpoint stacks isolated by conversation', async () => {
    const { root, stack } = fixture();
    const first = path.join(root, 'first.txt');
    const second = path.join(root, 'second.txt');
    fs.writeFileSync(first, 'first-before');
    fs.writeFileSync(second, 'second-before');

    const checkpointA = stack.beginTurn('turn-a', 'conversation-a');
    const captureA = await checkpointA.prepareWorkspace(root, new AbortController().signal);
    fs.writeFileSync(first, 'first-after');
    await captureA.finish();
    stack.commitTurn(checkpointA);

    const checkpointB = stack.beginTurn('turn-b', 'conversation-b');
    const captureB = await checkpointB.prepareWorkspace(root, new AbortController().signal);
    fs.writeFileSync(second, 'second-after');
    await captureB.finish();
    stack.commitTurn(checkpointB);

    await stack.undo('conversation-a');
    expect(fs.readFileSync(first, 'utf8')).toBe('first-before');
    expect(fs.readFileSync(second, 'utf8')).toBe('second-after');
    expect(stack.canUndo('conversation-b')).toBe(true);
    await stack.undo('conversation-b');
    expect(fs.readFileSync(second, 'utf8')).toBe('second-before');
  });

  it('limits a scoped worker checkpoint to its declared writable path', async () => {
    const { root, stack } = fixture();
    const covered = path.join(root, 'covered.txt');
    const outside = path.join(root, 'outside.txt');
    fs.writeFileSync(covered, 'covered-before');
    fs.writeFileSync(outside, 'outside-before');
    const checkpoint = stack.beginTurn('turn-scoped', 'scoped-conversation');
    const capture = await checkpoint.preparePaths(root, [covered], new AbortController().signal);
    fs.writeFileSync(covered, 'covered-after');
    fs.writeFileSync(outside, 'outside-after');
    await capture.finish();
    stack.commitTurn(checkpoint);

    await stack.undo('scoped-conversation');
    expect(fs.readFileSync(covered, 'utf8')).toBe('covered-before');
    expect(fs.readFileSync(outside, 'utf8')).toBe('outside-after');
  });
});
