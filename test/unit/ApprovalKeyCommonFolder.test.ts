/**
 * `commonFolderOf` answers the folder a card names, and that folder is what an
 * owner's "always in this project" click stores in `approvals.always`. An answer
 * one level wider than the targets share is consent the owner never gave, so the
 * folder that holds one target and the folder that holds several are pinned here
 * together (BL-081).
 */
import { describe, expect, it } from 'vitest';
import {
  approvalKeysFor,
  type ApprovalKeyContext,
  type ApprovalKeyInput,
} from '../../src/approval/approvalKey';
import { commonFolderOf } from '../../src/approval/approvalKeyGrammar';
import { classifyShellCommand } from '../../src/tools/shellPolicy';

const CTX: ApprovalKeyContext = {
  platform: 'win32',
  home: 'C:/Users/tester',
  workspaceRoot: undefined,
  ownerOnly: [],
  extraFileRoots: [],
};

const POSIX_CTX: ApprovalKeyContext = { ...CTX, platform: 'linux' };

describe('commonFolderOf', () => {
  it.each([
    // One target: the folder that holds it, even when that folder is a disk root.
    [['D:/a/b/c'], 'D:/a/b'],
    [['D:/a'], 'D:/'],
    // Several targets in one folder: that folder, not its parent (BL-081).
    [['D:/a/b/c1', 'D:/a/b/c2'], 'D:/a/b'],
    // Sibling names that share characters have no name in common.
    [['D:/a/bc', 'D:/a/bd'], 'D:/a'],
    // Targets in different folders: the folder that holds both folders.
    [['D:/a/x/f1', 'D:/a/y/f2'], 'D:/a'],
    // A target that contains another: the outer one still needs a holder.
    [['D:/a/b', 'D:/a/b/c'], 'D:/a'],
  ])('names the folder that holds %j', (paths, expected) => {
    expect(commonFolderOf(paths, CTX)).toBe(expected);
  });

  it.each([
    // Several targets whose only shared folder is a whole disk answer nothing:
    // `write:` and `secret:` accept a root key, so naming `D:/` there would store
    // consent for the entire drive from one click.
    [['D:/a', 'D:/b']],
    [['D:/a/x', 'D:/b/y']],
    // Containment that reaches only as high as the disk: the outer target's own
    // holder is a root, so there is still no folder narrower than the drive.
    [['D:/a', 'D:/a/x']],
  ])('answers nothing when %j share only a disk', (paths) => {
    expect(commonFolderOf(paths, CTX)).toBeUndefined();
  });

  it('answers nothing on POSIX when two targets share only the OS root', () => {
    expect(commonFolderOf(['/a', '/b'], POSIX_CTX)).toBeUndefined();
    // One POSIX target may still name the OS root, which is its real holder.
    expect(commonFolderOf(['/a'], POSIX_CTX)).toBe('/');
  });

  it('refuses a target set with no folder in common', () => {
    expect(commonFolderOf(['D:/a/x', 'E:/a/x'], CTX)).toBeUndefined();
  });

  it('answers nothing for no paths', () => {
    expect(commonFolderOf([], CTX)).toBeUndefined();
  });

  it('keys an outside write as unkeyable when the targets share only a disk', () => {
    const call: ApprovalKeyInput = {
      toolName: 'write_file',
      dangerous: false,
      toolGate: false,
      outsideWorkspace: true,
      declaredSafe: false,
      reachesOut: 'none',
      outsideMutationPaths: ['D:/a/x/notes.txt', 'D:/b/y/notes.txt'],
      mutationPaths: ['D:/a/x/notes.txt', 'D:/b/y/notes.txt'],
    };
    expect(approvalKeysFor(call, CTX).kind).toBe('unkeyable');
  });

  it('keys a two-target delete by the folder its targets share', () => {
    const check = { cwd: 'N:/proj', platform: 'win32' as const, home: 'C:/Users/tester' };
    const single = classifyShellCommand('rm -rf N:/proj/out/release1', 'bash', check);
    const both = classifyShellCommand(
      'rm -rf N:/proj/out/release1 N:/proj/out/release2',
      'bash',
      check,
    );
    expect(single.approvalKey).toBe('rdelete:n:/proj/out');
    expect(both.approvalKey).toBe('rdelete:n:/proj/out');
    expect(both.approvalTargets).toEqual(['n:/proj/out/release1', 'n:/proj/out/release2']);
  });

  it('voids the delete key when another statement is also a deny-list stop', () => {
    // Fix round 1, finding 1 (the pre-existing rdelete twin of the push case): a
    // stored rule for the key answers the WHOLE line, so the key may exist only
    // when the delete is the one statement in the command that matched a
    // deny-list rule. A reset beside it, or a dangerous rule folded out of
    // `$(…)`, voids the key; a benign sibling does not.
    const check = { cwd: 'N:/proj', platform: 'win32' as const, home: 'C:/Users/tester' };
    for (const command of [
      'rm -rf build && git reset --hard HEAD~1',
      'rm -rf build && echo $(rm -rf cache)',
    ]) {
      expect(classifyShellCommand(command, 'bash', check).approvalKey, command).toBeUndefined();
    }
    expect(classifyShellCommand('rm -rf build && npm test', 'bash', check).approvalKey).toBe(
      'rdelete:n:/proj',
    );
  });
});
