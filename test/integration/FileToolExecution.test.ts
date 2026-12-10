import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import { workspace as mockWorkspace } from '../support/vscode';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { makeWriteFileTool } from '../../src/tools/builtinTools';
import { makeReadFileTool } from '../../src/tools/readFileTool';
import { makeListDirectoryTool } from '../../src/tools/listDirectoryTool';
import { makeDeleteFileTool, makeMoveFileTool } from '../../src/tools/fileEditTools';
import { makeEditFileTool } from '../../src/tools/editFileTool';
import { makeApplyLineEditsTool } from '../../src/tools/structuredEditTool';
import { MAX_READ_FILE_CHARS } from '../../src/tools/resultCap';
import { describeDelete } from '../../src/sidebar/approval/deletePreview';
import * as trashRefusal from '../../src/tools/trashRefusal';

function extendedPath(targetPath: string): string {
  if (process.platform !== 'win32' || targetPath.startsWith('\\\\?\\')) return targetPath;
  if (targetPath.startsWith('\\\\')) return `\\\\?\\UNC\\${targetPath.slice(2)}`;
  return `\\\\?\\${targetPath}`;
}

describe('isolated file and directory tool execution', () => {
  let root: string;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-file-tools-'));
    mockWorkspace.workspaceFolders.splice(0, Infinity, { uri: vscode.Uri.file(root) });
  });

  afterEach(() => {
    mockWorkspace.workspaceFolders.splice(0);
    fs.rmSync(extendedPath(root), { recursive: true, force: true });
    trashRefusal.clearTrashRefusals();
    vi.restoreAllMocks();
  });

  it('reads ranges and writes files only inside the temporary workspace fixture', async () => {
    await makeWriteFileTool().handler({
      file_path: 'nested/example.txt',
      content: 'one\ntwo\nthree',
    });
    expect(fs.readFileSync(path.join(root, 'nested/example.txt'), 'utf8')).toBe('one\ntwo\nthree');
    await expect(
      makeReadFileTool().handler({ file_path: 'nested/example.txt', offset: 2, limit: 2 }),
    ).resolves.toBe('2|two\n3|three');
    await expect(
      makeReadFileTool().handler({ file_path: 'nested/example.txt', offset: 4 }),
    ).resolves.toBe(
      'read_file: the file has 3 line(s), so there is nothing to read from line 4 on. You have reached the end.',
    );
  });

  // Refusing reads outside the workspace bought nothing: list_directory and
  // shell read the same files, and Strata spent ~15 calls getting there.
  it('reads outside the workspace, but still writes only inside it', async () => {
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-read-outside-'));
    try {
      const target = path.join(outside, 'bench.txt');
      fs.writeFileSync(target, 'outside', 'utf8');
      await expect(makeReadFileTool().handler({ file_path: target })).resolves.toBe('1|outside');
      await expect(
        makeWriteFileTool().handler({ file_path: target, content: 'changed' }),
      ).rejects.toThrow('outside the workspace');
    } finally {
      fs.rmSync(outside, { recursive: true, force: true });
    }
  });

  // read_file was uncapped and decoded anything as UTF-8, so a 1.3 MB PNG
  // became ~1.3 M characters of replacement glyphs and exhausted a one-slot
  // context in a single tool result.
  it('refuses to decode an image and names view_image instead', async () => {
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x01]);
    fs.writeFileSync(path.join(root, 'shot.png'), png);
    await expect(makeReadFileTool().handler({ file_path: 'shot.png' })).rejects.toThrow(
      'view_image',
    );
    // view_image is always advertised; on a model without vision it refuses and says so itself.
    await expect(makeReadFileTool().handler({ file_path: 'shot.png' })).rejects.toThrow(
      'view_image itself says so if the active model has no vision',
    );
  });

  it('refuses a non-image binary file rather than returning mojibake', async () => {
    fs.writeFileSync(path.join(root, 'blob.bin'), Buffer.from([0x01, 0x00, 0x02, 0x03]));
    await expect(makeReadFileTool().handler({ file_path: 'blob.bin' })).rejects.toThrow(
      'appears to be a binary file',
    );
  });

  // A NUL in a compiling `.ts` is damage a bad write left behind, not a sign the
  // file is binary: refusing it left the model unable to read the file it had to
  // fix (docs/plans/TOOL_BUGS_FIX_PLAN.md F5).
  it('reads a .ts file that holds raw NUL bytes and notes where they are', async () => {
    fs.writeFileSync(
      path.join(root, 'damaged.ts'),
      'const a = 1;\nconst b\u0000 = 2;\nconst c\u0000 = 3;\n',
      'utf8',
    );
    await expect(makeReadFileTool().handler({ file_path: 'damaged.ts' })).resolves.toBe(
      '1|const a = 1;\n2|const b\\0 = 2;\n3|const c\\0 = 3;\n' +
        'Note: this file holds 2 NUL byte(s), shown as \\0, on line(s) 2, 3. Those lines ' +
        'cannot be edited by text match, because \\0 here is not the byte in the file: to ' +
        'change them, rewrite the whole file with write_file and leave the NULs out (in a ' +
        'source file they are damage, not content); never write the two characters \\0 in ' +
        'their place.',
    );
  });

  it('lists the first ten NUL lines and says there are more', async () => {
    const lines = Array.from({ length: 12 }, (_, index) => `line${index + 1}\u0000`);
    fs.writeFileSync(path.join(root, 'many.ts'), `${lines.join('\n')}\n`, 'utf8');
    const result = (await makeReadFileTool().handler({ file_path: 'many.ts' })) as string;
    expect(result).toContain('on line(s) 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, …');
    expect(result).toContain('holds 12 NUL byte(s)');
  });

  it('still refuses a text-extension file that is not UTF-8 apart from its NULs', async () => {
    fs.writeFileSync(
      path.join(root, 'broken.ts'),
      Buffer.from([0x76, 0x00, 0xc3, 0x28, 0x00, 0x77]),
    );
    await expect(makeReadFileTool().handler({ file_path: 'broken.ts' })).rejects.toThrow(
      'read_file: broken.ts appears to be a binary file, not text. Refusing to decode it as UTF-8.',
    );
  });

  it('still refuses a .bin that decodes once its NULs are out, because .bin is not text', async () => {
    fs.writeFileSync(path.join(root, 'data.bin'), Buffer.from('hello\u0000world', 'utf8'));
    await expect(makeReadFileTool().handler({ file_path: 'data.bin' })).rejects.toThrow(
      'appears to be a binary file',
    );
  });

  it('caps an oversized text read and says how to get the rest', async () => {
    fs.writeFileSync(path.join(root, 'huge.txt'), 'x'.repeat(MAX_READ_FILE_CHARS + 500), 'utf8');
    const result = (await makeReadFileTool().handler({ file_path: 'huge.txt' })) as string;
    expect(result.length).toBeLessThan(MAX_READ_FILE_CHARS + 300);
    expect(result).toContain('truncated by read_file');
    expect(result).toContain(
      'Read the rest with offset (first line number) and limit (line count).',
    );
  });

  // The `reads` batch is gone (2026-11-27): several files are several calls,
  // and independent calls already share one response, so the round count the
  // batch was bought for comes free. What stays under test is the numbering —
  // every read is numbered now, whole file or range, which is what
  // `apply_line_edits` and a review cite need.
  it('numbers every read, whole file or range, from the first line it shows', async () => {
    await makeWriteFileTool().handler({ file_path: 'a.txt', content: 'one\ntwo\nthree\n' });
    fs.writeFileSync(path.join(root, 'b.txt'), 'alpha\nbeta\ngamma\ndelta\n', 'utf8');
    expect(await makeReadFileTool().handler({ file_path: 'a.txt' })).toBe('1|one\n2|two\n3|three');
    expect(await makeReadFileTool().handler({ file_path: 'b.txt', offset: 2, limit: 2 })).toBe(
      '2|beta\n3|gamma',
    );
  });

  it('refuses a call that still names the old fields, and reads nothing', async () => {
    await makeWriteFileTool().handler({ file_path: 'a.txt', content: 'one\n' });
    await expect(makeReadFileTool().handler({ path: 'a.txt' })).rejects.toThrow(
      'read_file: path is not a read_file field; the only arguments are file_path, offset (first line number) and limit (line count).',
    );
    await expect(makeReadFileTool().handler({ file_path: 'a.txt', start_line: 2 })).rejects.toThrow(
      'start_line is not a read_file field',
    );
    await expect(
      makeReadFileTool().handler({ file_path: 'a.txt', reads: [{ path: 'b.txt' }] }),
    ).rejects.toThrow('reads is not a read_file field');
  });

  it('names the fix when the file is not there', async () => {
    await expect(makeReadFileTool().handler({ file_path: 'gone.txt' })).rejects.toThrow(
      'nothing exists there',
    );
  });

  it('executes list, replace, structured edit, move, and delete handlers', async () => {
    // `create_directory` was retired on 2026-10-29 (lane B, item B3):
    // `write_file` makes the folders it needs, so this fixture builds its
    // folder by writing into it — which is also the check that parents are
    // still created by the writer, not by a separate tool.
    await makeWriteFileTool().handler({ file_path: 'work/source.txt', content: 'alpha\nbeta\n' });
    expect(fs.existsSync(path.join(root, 'work'))).toBe(true);

    const listed = (await makeListDirectoryTool().handler({ path: 'work' })) as string;
    expect(listed).toContain('[file] source.txt');
    // Size and age are what let the agent tell a growing file from a stalled
    // one without waiting on a process that prints nothing.
    expect(listed).toMatch(/\[file\] source\.txt \(11 B, \d+s ago\)/u);
    await makeEditFileTool().handler({
      file_path: 'work/source.txt',
      old_string: 'alpha',
      new_string: 'first',
    });
    await makeApplyLineEditsTool().handler({
      path: 'work/source.txt',
      operations: [
        {
          start_line: 2,
          end_line: 2,
          expected_text: 'beta',
          replacement_text: 'second',
        },
      ],
    });
    expect(fs.readFileSync(path.join(root, 'work/source.txt'), 'utf8')).toBe('first\nsecond\n');

    await makeMoveFileTool().handler({
      source: 'work/source.txt',
      destination: 'moved/result.txt',
    });
    expect(fs.existsSync(path.join(root, 'moved/result.txt'))).toBe(true);
    await makeDeleteFileTool().handler({ path: 'moved', recursive: true });
    expect(fs.existsSync(path.join(root, 'moved'))).toBe(false);
  });

  it('routes deletions through the recycle bin unless to_trash is false', async () => {
    fs.writeFileSync(path.join(root, 'recycled.txt'), 'bin me', 'utf8');
    trashRefusal.rememberTrashRefusal(path.join(root, 'recycled.txt'), 'old refusal');
    const diagnose = vi.spyOn(trashRefusal, 'diagnoseTrashRefusal');
    mockWorkspace.fs.lastDeleteOptions = undefined;

    const trashed = await makeDeleteFileTool().handler({ path: 'recycled.txt' });
    expect(mockWorkspace.fs.lastDeleteOptions).toEqual({ recursive: false, useTrash: true });
    expect(trashed).toContain('recycle bin');
    expect(fs.existsSync(path.join(root, 'recycled.txt'))).toBe(false);
    expect(diagnose).not.toHaveBeenCalled();
    expect(trashRefusal.trashRefusalForPath(path.join(root, 'recycled.txt'))).toBeUndefined();
    expect(
      await describeDelete({ path: path.join(root, 'recycled.txt'), to_trash: false }),
    ).not.toContain('Recycle bin refused it:');

    fs.writeFileSync(path.join(root, 'gone.txt'), 'forever', 'utf8');
    mockWorkspace.fs.lastDeleteOptions = undefined;
    const purged = await makeDeleteFileTool().handler({ path: 'gone.txt', to_trash: false });
    expect(mockWorkspace.fs.lastDeleteOptions).toBeUndefined();
    expect(purged).toContain('Permanently deleted');
    expect(fs.existsSync(path.join(root, 'gone.txt'))).toBe(false);
  });

  it('does not silently delete permanently when the recycle bin is unavailable', async () => {
    fs.writeFileSync(path.join(root, 'onshare.txt'), 'keep me', 'utf8');
    const diagnose = vi.spyOn(trashRefusal, 'diagnoseTrashRefusal');
    vi.spyOn(vscode.workspace.fs, 'delete').mockRejectedValueOnce(
      new Error('trash is not supported on this filesystem'),
    );

    await expect(makeDeleteFileTool().handler({ path: 'onshare.txt' })).rejects.toThrow(
      /Cause unknown.*file open in another program.*recycle bin's size limit.*to_trash: false/u,
    );
    expect(fs.existsSync(path.join(root, 'onshare.txt'))).toBe(true);
    expect(diagnose).toHaveBeenCalledOnce();
    const diagnosis = trashRefusal.trashRefusalForPath(path.join(root, 'onshare.txt'));
    expect(diagnosis).toContain('Cause unknown');
    expect(diagnosis).not.toMatch(/network shares/iu);
    const preview = await describeDelete({ path: path.join(root, 'onshare.txt'), to_trash: false });
    expect(preview).toContain(`Recycle bin refused it: ${diagnosis}`);
  });

  it('reports overlong descendants when a recycle-bin move is refused', async () => {
    let directory = path.join(root, 'long-folder');
    for (let index = 0; index < 10; index++) {
      directory = path.join(directory, `segment-${'x'.repeat(20)}`);
    }
    fs.mkdirSync(extendedPath(directory), { recursive: true });
    fs.writeFileSync(extendedPath(path.join(directory, 'trajectory.json')), '{}');
    vi.spyOn(vscode.workspace.fs, 'delete').mockRejectedValueOnce(
      new Error('Failed to perform delete operation'),
    );

    await expect(
      makeDeleteFileTool().handler({ path: 'long-folder', recursive: true }),
    ).rejects.toThrow(/Found \d+ paths of 260\+ characters \(longest \d+: .*trajectory\.json\)/u);
  });

  it('rejects stale structured edits without modifying the fixture', async () => {
    const target = path.join(root, 'stale.txt');
    fs.writeFileSync(target, 'current\n', 'utf8');
    await expect(
      makeApplyLineEditsTool().handler({
        path: 'stale.txt',
        operations: [
          {
            start_line: 1,
            end_line: 1,
            expected_text: 'old',
            replacement_text: 'new',
          },
        ],
      }),
    ).rejects.toThrow('stale');
    expect(fs.readFileSync(target, 'utf8')).toBe('current\n');
  });

  it('refuses a duplicated tips line from every writer, and counts a new one', async () => {
    // The guard matches the workspace root against the path the tool resolved, and
    // that one is real-pathed with `fs/promises`. `os.tmpdir()` on this machine is
    // an 8.3 short path and only that resolver expands it, so the root is real-pathed
    // the same way — `fs.realpathSync` would leave the two spellings apart.
    const realRoot = await fs.promises.realpath(root);
    mockWorkspace.workspaceFolders.splice(0, Infinity, { uri: vscode.Uri.file(realRoot) });
    const tips = path.join(realRoot, 'docs', 'CODING_TIPS.md');
    fs.mkdirSync(path.dirname(tips), { recursive: true });
    fs.writeFileSync(tips, '## EDIT\n1. alpha → one\n', 'utf8');
    const duplicate = '## EDIT\n1. alpha → one\n1. alpha → one\n';

    await expect(
      makeEditFileTool().handler({
        file_path: 'docs/CODING_TIPS.md',
        old_string: '1. alpha → one',
        new_string: '1. alpha → one\n1. alpha → one',
      }),
    ).rejects.toThrow(/already carries this tip/);
    await expect(
      makeWriteFileTool().handler({ file_path: 'docs/CODING_TIPS.md', content: duplicate }),
    ).rejects.toThrow(/already carries this tip/);
    await expect(
      makeApplyLineEditsTool().handler({
        path: 'docs/CODING_TIPS.md',
        operations: [
          {
            start_line: 2,
            end_line: 2,
            expected_text: '1. alpha → one',
            replacement_text: '1. alpha → one\n1. alpha → one',
          },
        ],
      }),
    ).rejects.toThrow(/already carries this tip/);
    // Nothing was written by any of the three refusals.
    expect(fs.readFileSync(tips, 'utf8')).toBe('## EDIT\n1. alpha → one\n');

    const written = String(
      await makeEditFileTool().handler({
        file_path: 'docs/CODING_TIPS.md',
        old_string: '1. alpha → one',
        new_string: '1. alpha → one\n1. beta → two',
      }),
    );
    expect(fs.readFileSync(tips, 'utf8')).toContain('1. beta → two');
    expect(written).toContain('Project tips:');
  });
});
