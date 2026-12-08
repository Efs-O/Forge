import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import { workspace as mockWorkspace } from '../support/vscode';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { CheckpointStack } from '../../src/checkpoint/CheckpointStack';
import { makeEditFileTool } from '../../src/tools/editFileTool';
import { makeReadFileTool } from '../../src/tools/builtinTools';
import { resolveWorkspacePath } from '../../src/util/WorkspacePaths';

// One edit per call from 2026-11-27 (`docs/plans/STANDARD_TOOL_SHAPES_PLAN.md`
// rule 1). The batch form is gone, so "several edits" means several calls, and
// what has to hold is that a later call matches what an earlier one wrote.

describe('edit_file one edit per call', () => {
  let root: string;
  const file = 'src/game.js';
  const original = 'const a = 1;\nconst b = 2;\nconst c = 3;\n';

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-single-edit-'));
    mockWorkspace.workspaceFolders.splice(0, Infinity, { uri: vscode.Uri.file(root) });
    fs.mkdirSync(path.join(root, 'src'), { recursive: true });
    fs.writeFileSync(path.join(root, file), original, 'utf8');
  });

  afterEach(() => {
    mockWorkspace.workspaceFolders.splice(0);
    fs.rmSync(root, { recursive: true, force: true });
  });

  const read = (): string => fs.readFileSync(path.join(root, file), 'utf8');

  it('declares file_path as the only file-path argument', () => {
    const definition = makeEditFileTool().definition.function;
    expect(definition.parameters.required).toEqual(['file_path', 'old_string', 'new_string']);
    expect(definition.parameters.properties).toHaveProperty('file_path');
    for (const retired of ['path', 'filepath', 'old_str', 'new_str', 'edits']) {
      expect(definition.parameters.properties).not.toHaveProperty(retired);
    }
  });

  it('applies several edits through several calls', async () => {
    const tool = makeEditFileTool();
    await tool.handler({
      file_path: file,
      old_string: 'const a = 1;',
      new_string: 'const a = 10;',
    });
    await tool.handler({
      file_path: file,
      old_string: 'const b = 2;',
      new_string: 'const b = 20;',
    });
    await tool.handler({
      file_path: file,
      old_string: 'const c = 3;',
      new_string: 'const c = 30;',
    });
    expect(read()).toBe('const a = 10;\nconst b = 20;\nconst c = 30;\n');
  });

  it("sees an earlier call's text when a later call matches", async () => {
    // The acceptance case: two dependent `edit_file` calls in one response apply
    // in order, so the second matches what the first wrote.
    const tool = makeEditFileTool();
    await tool.handler({
      file_path: file,
      old_string: 'const a = 1;',
      new_string: 'const a = 99;',
    });
    await tool.handler({
      file_path: file,
      old_string: 'const a = 99;',
      new_string: 'const a = 100;',
    });
    expect(read()).toContain('const a = 100;');
  });

  it('writes nothing when the text it asked for is not there', async () => {
    await expect(
      makeEditFileTool().handler({
        file_path: file,
        old_string: 'const MISSING = 0;',
        new_string: 'x',
      }),
    ).rejects.toThrow('old_string not found in file');
    expect(read()).toBe(original);
  });

  it('says only where it replaced for a single match', async () => {
    const result = await makeEditFileTool().handler({
      file_path: file,
      old_string: 'const b = 2;',
      new_string: 'const b = 22;',
    });
    expect(read()).toContain('const b = 22;');
    expect(String(result)).toBe(`Replaced in ${file}`);
  });

  it('keeps and undoes through the path the dispatch snapshots from mutation.paths', async () => {
    const absolute = path.join(root, file);
    const checkpoints = new CheckpointStack();
    const session = checkpoints.beginTurn('edit-file-turn');
    // The dispatch snapshots what the tool declares it will write. A rename that
    // left `mutation.paths` reading the old key would snapshot nothing, and this
    // Undo would restore nothing.
    // The dispatcher resolves `mutation.paths` through `resolveWorkspacePath`
    // before snapshotting (`toolApprovalEvaluation.ts`), so the test does the same.
    session.snapshotBefore(
      resolveWorkspacePath(makeEditFileTool().mutation!.paths({ file_path: file })[0]!),
    );
    await makeEditFileTool().handler({
      file_path: file,
      old_string: 'const b = 2;',
      new_string: 'const b = 22;',
    });
    checkpoints.commitTurn(session);
    expect(read()).toContain('const b = 22;');
    expect(await checkpoints.undo()).toEqual([absolute]);
    expect(read()).toBe(original);

    const kept = new CheckpointStack();
    const keptSession = kept.beginTurn('edit-file-keep');
    keptSession.snapshotBefore(absolute);
    await makeEditFileTool().handler({
      file_path: file,
      old_string: 'const c = 3;',
      new_string: 'const c = 33;',
    });
    kept.commitTurn(keptSession);
    // void: keep() only discards the on-disk snapshots; the file is already written.
    void kept.keep();
    expect(read()).toContain('const c = 33;');
  });
});

describe('read_file numbered output', () => {
  let root: string;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-numbered-read-'));
    mockWorkspace.workspaceFolders.splice(0, Infinity, { uri: vscode.Uri.file(root) });
    fs.writeFileSync(path.join(root, 'f.txt'), 'alpha\nbeta\ngamma\n', 'utf8');
  });

  afterEach(() => {
    mockWorkspace.workspaceFolders.splice(0);
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('numbers whole-file reads from 1', async () => {
    const out = await makeReadFileTool().handler({ file_path: 'f.txt' });
    expect(String(out).split('\n').slice(0, 3)).toEqual(['1|alpha', '2|beta', '3|gamma']);
  });

  it('numbers a range with the file’s real line numbers', async () => {
    // The numbers must be absolute, or apply_line_edits operations built from a
    // ranged read would point at the wrong lines.
    const out = await makeReadFileTool().handler({ file_path: 'f.txt', offset: 2, limit: 2 });
    expect(String(out)).toBe('2|beta\n3|gamma');
  });

  // No space after the "|". With one, a model cannot tell the separator from
  // the line's own first column, so every old_string it builds from a numbered
  // read carries an extra leading space — which is what made six consecutive
  // edit_file calls fail against .forge/config.yaml on 2026-09-05.
  it('preserves leading indentation exactly, so old_string can be copied off it', async () => {
    fs.writeFileSync(path.join(root, 'i.yaml'), 'spawn:\n  num_ctx: 100000\n', 'utf8');
    const out = await makeReadFileTool().handler({ file_path: 'i.yaml' });
    const line = String(out).split('\n')[1]!;
    expect(line).toBe('2|  num_ctx: 100000');
    expect(line.slice(line.indexOf('|') + 1)).toBe('  num_ctx: 100000');
  });

  // Numbering is no longer an option: a read that showed no line numbers made
  // the model count them itself, and 14 of its 19 `apply_line_edits` calls
  // failed on a miscount. Every read answers numbered.
  it('numbers an ordinary read without being asked', async () => {
    const out = await makeReadFileTool().handler({ file_path: 'f.txt' });
    expect(String(out)).toBe('1|alpha\n2|beta\n3|gamma');
  });
});
