import { createTestToolRegistry } from '../support/testToolRegistry';
import * as fs from 'fs';
import * as fsp from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import { setWorkspaceFolders } from '../support/workspaceFolders';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { retiredShapeRefusal } from '../../src/tools/argumentAliases';
import { type ToolPermission } from '../../src/tools/ToolRegistry';
import { makeWriteFileTool } from '../../src/tools/builtinTools';
import { makeDeleteFileTool } from '../../src/tools/fileEditTools';
import { CheckpointStack } from '../../src/checkpoint/CheckpointStack';
import { resolveWorkspacePath } from '../../src/util/WorkspacePaths';
import { repairTrailingPathSpace } from '../../src/tools/pathArgTrim';
import {
  holdSchemaPropertiesUntilTruncation,
  truncationGuidance,
} from '../../src/agent/truncationRecovery';
import { ToolCallTruncatedError } from '../../src/llm/ToolCallTruncatedError';
import { preflightToolCall } from '../../src/sidebar/toolDispatch/toolCallPreflight';
import { describeDelete } from '../../src/sidebar/approval/deletePreview';
import { collectWrittenFiles } from '../../src/sidebar/compaction/compactionLedger';
import { annotateRereads } from '../../src/agent/staleReadSupersede';
import {
  clearConversationFileReads,
  fileChangeSource,
  noteToolCall,
} from '../../src/agent/fileChangeReminder';
import type { ChatMessage } from '../../src/llm/types';

// `write_file` named its target `path` and `delete_file` offered a `paths`
// batch, until 2026-11-28 (`docs/plans/STANDARD_TOOL_SHAPES_PLAN.md`). Neither
// shape runs any more, and the refusal is the same line from every route that
// could have run it.

const WRITE_REFUSAL = 'Error: write_file takes file_path and content; path is now file_path.';
const DELETE_REFUSAL =
  'Error: delete_file takes one path per call; paths is gone. Delete several targets with several calls.';

const allowed = new Set<ToolPermission>(['read', 'write', 'delete']);

describe('retiredShapeRefusal for write_file and delete_file', () => {
  it('refuses write_file `path` even beside the new keys', async () => {
    expect(retiredShapeRefusal('write_file', { path: 'src/a.ts', content: 'x' })).toBe(
      WRITE_REFUSAL,
    );
    expect(
      retiredShapeRefusal('write_file', { path: 'src/a.ts', file_path: 'src/a.ts', content: 'x' }),
    ).toBe(WRITE_REFUSAL);
  });

  it('refuses delete_file `paths` even beside `path`, and leaves `path` alone', async () => {
    expect(retiredShapeRefusal('delete_file', { paths: ['a'] })).toBe(DELETE_REFUSAL);
    expect(retiredShapeRefusal('delete_file', { path: 'a', paths: ['b'] })).toBe(DELETE_REFUSAL);
    expect(retiredShapeRefusal('delete_file', { path: 'a', recursive: true })).toBeUndefined();
    expect(
      retiredShapeRefusal('delete_file', { path: 'dir', recursive: true, to_trash: false }),
    ).toBeUndefined();
  });

  it('writes the new shapes as the schema declares them', async () => {
    const write = makeWriteFileTool().definition.function.parameters;
    expect(Object.keys(write.properties ?? {})).toEqual(['file_path', 'content', 'mode']);
    expect(write.required).toEqual(['file_path', 'content']);
    const del = makeDeleteFileTool().definition.function.parameters;
    expect(Object.keys(del.properties ?? {})).toEqual(['path', 'recursive', 'to_trash']);
    expect(del.required).toEqual(['path']);
  });
});

describe('an old-shape call runs nothing', () => {
  let root: string;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-write-shape-'));
    setWorkspaceFolders({ uri: vscode.Uri.file(root) });
  });

  afterEach(() => {
    setWorkspaceFolders();
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('is refused in preflight, before invalidArgs, approval and the handler', async () => {
    const registry = createTestToolRegistry();
    registry.register(makeWriteFileTool());
    registry.register(makeDeleteFileTool());
    for (const [name, args] of [
      ['write_file', { path: 'gone.txt', content: 'x' }],
      ['write_file', { path: 'gone.txt', file_path: 'gone.txt', content: 'x' }],
      ['delete_file', { paths: ['gone.txt'] }],
      ['delete_file', { path: 'gone.txt', paths: ['gone.txt'] }],
    ] as const) {
      const preflight = preflightToolCall(
        {
          id: `call-${name}-${JSON.stringify(args).length}`,
          type: 'function',
          function: { name, arguments: JSON.stringify(args) },
        },
        {
          toolRegistry: registry,
          allowed,
          convId: 'conv-1',
          signal: undefined,
          budget: undefined,
          unavailableTools: undefined,
          clankerMode: false,
        },
      );
      expect(preflight).toEqual({
        kind: 'refused',
        result: name === 'write_file' ? WRITE_REFUSAL : DELETE_REFUSAL,
      });
    }
    expect(fs.readdirSync(root)).toEqual([]);
  });

  it('is refused by a direct ToolRegistry.dispatch, and the handler never runs', async () => {
    const registry = createTestToolRegistry();
    const write = makeWriteFileTool();
    const handler = vi.fn(async (args: Record<string, unknown>) => write.handler(args));
    registry.register({ ...write, handler });
    expect(await registry.dispatch('write_file', { path: 'gone.txt', content: 'x' }, allowed)).toBe(
      WRITE_REFUSAL,
    );
    expect(handler).not.toHaveBeenCalled();
    expect(fs.readdirSync(root)).toEqual([]);
  });

  it('answers a write_file with no target with the ordinary missing-argument error', async () => {
    const registry = createTestToolRegistry();
    const write = makeWriteFileTool();
    expect(registry.invalidArgs(write, { content: 'x' })).toBe(
      'Error: write_file is missing required argument "file_path". Resend the call with it set.',
    );
  });
});

describe('the new shape works everywhere the old one did', () => {
  let root: string;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-write-new-'));
    setWorkspaceFolders({ uri: vscode.Uri.file(root) });
  });

  afterEach(() => {
    setWorkspaceFolders();
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('writes the file and keeps an Undo of it keyed on file_path', async () => {
    const absolute = path.join(root, 'note.txt');
    fs.writeFileSync(absolute, 'first\n', 'utf8');
    const checkpoints = new CheckpointStack();
    const session = checkpoints.beginTurn('write-file-turn');
    // The dispatch snapshots `mutation.paths`, so a rename that left it reading
    // `path` would snapshot nothing and this Undo would restore nothing.
    session.snapshotBefore(
      resolveWorkspacePath(makeWriteFileTool().mutation!.paths({ file_path: 'note.txt' })[0]!),
    );
    await makeWriteFileTool().handler({ file_path: 'note.txt', content: 'second\n' });
    checkpoints.commitTurn(session);
    expect(fs.readFileSync(absolute, 'utf8')).toBe('second\n');
    expect(await checkpoints.undo()).toEqual([absolute]);
    expect(fs.readFileSync(absolute, 'utf8')).toBe('first\n');

    const kept = new CheckpointStack();
    const keptSession = kept.beginTurn('write-file-keep');
    keptSession.snapshotBefore(absolute);
    await makeWriteFileTool().handler({ file_path: 'note.txt', content: 'third\n' });
    kept.commitTurn(keptSession);
    // void: keep() only discards the on-disk snapshots; the file is already written.
    void kept.keep();
    expect(fs.readFileSync(absolute, 'utf8')).toBe('third\n');
  });

  it('still offers mode after a cut-off write, and the append lands', async () => {
    const definition = makeWriteFileTool().definition;
    const held = holdSchemaPropertiesUntilTruncation(
      [definition],
      [{ tool: 'write_file', property: 'mode' }],
      false,
    );
    expect(Object.keys(held[0]!.function.parameters.properties ?? {})).toEqual([
      'file_path',
      'content',
    ]);
    const unlocked = holdSchemaPropertiesUntilTruncation(
      [definition],
      [{ tool: 'write_file', property: 'mode' }],
      true,
    );
    expect(Object.keys(unlocked[0]!.function.parameters.properties ?? {})).toEqual([
      'file_path',
      'content',
      'mode',
    ]);

    fs.writeFileSync(path.join(root, 'part.txt'), 'one\n', 'utf8');
    const appended = await makeWriteFileTool().handler({
      file_path: 'part.txt',
      content: 'two\n',
      mode: 'append',
    });
    expect(String(appended)).toContain('Appended 4 chars to');
    expect(fs.readFileSync(path.join(root, 'part.txt'), 'utf8')).toBe('one\ntwo\n');
  });

  it('names the target of a cut-off write as file_path in the recovery text', async () => {
    const guidance = truncationGuidance(
      new ToolCallTruncatedError({
        finishReason: 'length',
        message: 'cut off',
        toolName: 'write_file',
      }),
      undefined,
      8_000,
    );
    expect(guidance).toBe(
      'Your write_file call was cut off after 0 bytes of arguments and was NOT executed — ' +
        'nothing was written. This is an output-size limit, not a formatting mistake, and ' +
        'repeating the same call will fail the same way.\n' +
        'HARD LIMIT for your next call: the "content" argument must be at most 8000 characters. ' +
        'This overrides any earlier instruction to write the whole file in one go — the file ' +
        'still ends up complete, just written across several calls.\n' +
        'Do this now: write the first 8000 characters or fewer, then write_file again with ' +
        'mode "append" for the rest, one call per chunk. Keep thinking short; it spends the ' +
        'same budget as the write.',
    );
  });

  it('repairs a file_path that ends in a space before approval', async () => {
    const tool = makeWriteFileTool();
    const args: Record<string, unknown> = { file_path: 'note.txt ', content: 'x' };
    expect(repairTrailingPathSpace(tool.definition.function.parameters, args)).toEqual([
      'file_path',
    ]);
    expect(args['file_path']).toBe('note.txt');
  });

  it('moves one file to the bin, removes a non-empty folder recursively, and undoes both', async () => {
    const file = path.join(root, 'one.txt');
    fs.writeFileSync(file, 'one', 'utf8');
    const checkpoints = new CheckpointStack();
    const session = checkpoints.beginTurn('delete-file-turn');
    session.snapshotBefore(
      resolveWorkspacePath(makeDeleteFileTool().mutation!.paths({ path: 'one.txt' })[0]!),
    );
    expect(await makeDeleteFileTool().handler({ path: 'one.txt' })).toBe(
      `Moved to recycle bin: one.txt`,
    );
    expect(fs.existsSync(file)).toBe(false);
    checkpoints.commitTurn(session);
    expect(await checkpoints.undo()).toEqual([file]);
    expect(fs.existsSync(file)).toBe(true);

    const folder = path.join(root, 'tree');
    fs.mkdirSync(path.join(folder, 'inner'), { recursive: true });
    fs.writeFileSync(path.join(folder, 'inner', 'deep.txt'), 'deep', 'utf8');
    const folderCheckpoints = new CheckpointStack();
    const folderSession = folderCheckpoints.beginTurn('delete-folder-turn');
    folderSession.snapshotBefore(resolveWorkspacePath(folder));
    expect(await makeDeleteFileTool().handler({ path: 'tree', recursive: true })).toBe(
      'Moved to recycle bin: tree',
    );
    expect(fs.existsSync(folder)).toBe(false);
    folderCheckpoints.commitTurn(folderSession);
    expect(await folderCheckpoints.undo()).toEqual([folder]);
    expect(fs.readFileSync(path.join(folder, 'inner', 'deep.txt'), 'utf8')).toBe('deep');
  });

  it('still asks the dangerous-delete approval for to_trash: false and names that one target', async () => {
    const target = path.join(root, 'forever.txt');
    fs.writeFileSync(target, 'gone for good', 'utf8');
    const metadata = await makeDeleteFileTool().approval?.({
      path: 'forever.txt',
      to_trash: false,
    });
    expect(metadata?.dangerous).toBe(true);
    // A permanent delete outside `<workspace>/.forge/tmp` is the owner's call even
    // in Clanker: the recycle-bin move is the recoverable route, and this is the
    // one call that skips it.
    expect(metadata?.clankerStop).toBe(true);
    // The target is the REAL path now: the gate resolves it before it decides,
    // so a junctioned temp folder cannot name itself a different folder to the
    // approval key than to the tool that deletes it. The ASYNC resolver is the
    // one the gate uses — `realpathSync` keeps Windows 8.3 short names, and the
    // two spellings are not the same string.
    expect(metadata?.approvalTargets).toEqual([await fsp.realpath(target)]);
    expect(String(metadata?.approvalKey)).toMatch(/^rdelete:/u);
    expect(await makeDeleteFileTool().approval?.({ path: 'forever.txt' })).toBeUndefined();

    const text = await describeDelete({ path: target, to_trash: false });
    expect(text.startsWith(`About to permanently delete:\nTarget: ${target}`)).toBe(true);
    expect(text).not.toContain('targets:');
    expect(text).toContain(
      "Not recoverable from the recycle bin. Forge will create this turn's Undo " +
        'checkpoint immediately before deletion.',
    );
  });
});

describe('the reshaped descriptions', () => {
  it('write_file names file_path and content in three sentences', async () => {
    expect(makeWriteFileTool().definition.function.description).toBe(
      'Write content to a file, creating it (and any missing directories) if needed. ' +
        'Overwrites any existing content. Write the whole file in one call, even when large; ' +
        'if a call is cut off, Forge reports that and gives the retry size.',
    );
  });

  it('delete_file keeps the roots, the bin default, the dangerous switch and the recursive switch', async () => {
    expect(makeDeleteFileTool().definition.function.description).toBe(
      'Delete one path (absolute or workspace-relative) that sits in the workspace or ' +
        'inside extra_file_roots; several targets are several calls. Targets move to the OS ' +
        'recycle bin by default so they can be restored; to_trash: false deletes them ' +
        'permanently and is the dangerous delete. Set recursive: true to delete a non-empty ' +
        'directory.',
    );
  });

  it('delete_file says to_trash: false is the only delete that cannot be undone', async () => {
    // A GLM quiz on 0.17.233 did not know which spelling loses the file for
    // good. The main description calls it the dangerous delete; the property
    // text is what the model is reading when it writes the flag, so it has to
    // say the recycle-bin move is the recoverable one and this is the only
    // form that is not.
    const parameters = makeDeleteFileTool().definition.function.parameters as {
      properties: { to_trash: { description: string } };
    };
    expect(parameters.properties.to_trash.description).toBe(
      'If true (default), move to the recycle bin so the delete can be undone. ' +
        'to_trash: false is the only form that cannot be undone: set it for permanent ' +
        'deletion, or when the target lives on a filesystem with no recycle bin ' +
        '(network shares, most remote/WSL paths).',
    );
  });
});

describe('a saved chat written before the switch still feeds the readers', () => {
  const assistantCall = (id: string, name: string, args: Record<string, unknown>): ChatMessage => ({
    role: 'assistant',
    content: null,
    tool_calls: [{ id, type: 'function', function: { name, arguments: JSON.stringify(args) } }],
  });
  const toolResult = (id: string, content: string): ChatMessage => ({
    role: 'tool',
    content,
    tool_call_id: id,
  });

  it('counts both spellings of the written target in the compaction ledger', async () => {
    const files = collectWrittenFiles([
      assistantCall('old', 'write_file', { path: 'src\\win.ts', content: 'a' }),
      assistantCall('new', 'write_file', { file_path: 'src/linux.ts', content: 'b' }),
      assistantCall('batch', 'delete_file', { paths: ['src/deleted.ts'] }),
      assistantCall('one', 'delete_file', { path: 'src/removed.ts' }),
    ]);
    expect(files).toEqual(['src/win.ts', 'src/linux.ts', 'src/deleted.ts', 'src/removed.ts']);
  });

  it('annotates a re-read of a file an old-shaped write touched, and a new-shaped one', async () => {
    for (const write of [
      { id: 'w1', args: { path: 'src/app.ts', content: 'beta' } },
      { id: 'w2', args: { file_path: 'src/app.ts', content: 'beta' } },
    ]) {
      const messages: ChatMessage[] = [
        assistantCall('r1', 'read_file', { file_path: 'src/app.ts' }),
        toolResult('r1', 'alpha\n'),
        assistantCall(write.id, 'write_file', write.args),
        toolResult(write.id, 'Written src/app.ts'),
        assistantCall('r2', 'read_file', { file_path: 'src/app.ts' }),
        toolResult('r2', 'beta\n'),
      ];
      const annotated = annotateRereads(messages);
      expect(String(annotated[5]!.content)).toContain(
        '[Forge: this replaces your earlier read of src/app.ts.',
      );
    }
  });

  it('re-stats the file a write_file call touched, whichever key named it', async () => {
    const ws = path.join(os.tmpdir(), 'forge-write-shape-reminder');
    fs.rmSync(ws, { recursive: true, force: true });
    fs.mkdirSync(ws, { recursive: true });
    setWorkspaceFolders({ uri: vscode.Uri.file(ws) });
    // The reminder's enable is a getter the wiring hands down, not module state:
    // this test says "on" by passing this, and needs no reset afterwards.
    const reminderEnabled = (): boolean => true;
    clearConversationFileReads();
    const target = path.join(ws, 'a.ts');
    fs.writeFileSync(target, 'one\n', 'utf8');
    noteToolCall(
      'conv-shape',
      {
        toolName: 'read_file',
        permission: 'read',
        hasMutation: false,
        args: { file_path: 'a.ts' },
        resultFailed: false,
        touchedPaths: [],
      },
      reminderEnabled,
    );
    // What the dispatcher hands the reminder for a new-shape call: the resolved
    // path out of `mutation.paths`, which reads `file_path`.
    const touched = makeWriteFileTool()
      .mutation!.paths({ file_path: 'a.ts' })
      .map((value) => resolveWorkspacePath(value));
    expect(touched).toEqual([resolveWorkspacePath('a.ts')]);
    fs.writeFileSync(target, 'two\n', 'utf8');
    noteToolCall(
      'conv-shape',
      {
        toolName: 'write_file',
        permission: 'write',
        hasMutation: true,
        args: { file_path: 'a.ts', content: 'two\n' },
        resultFailed: false,
        touchedPaths: touched,
      },
      reminderEnabled,
    );
    const drained = await fileChangeSource('conv-shape', reminderEnabled);
    expect(drained.messages).toHaveLength(0);
    clearConversationFileReads();
    fs.rmSync(ws, { recursive: true, force: true });
  });
});
