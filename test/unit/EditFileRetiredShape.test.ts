import { createTestToolRegistry } from '../support/testToolRegistry';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { retiredShapeRefusal } from '../../src/tools/argumentAliases';
import type { RegisteredTool } from '../../src/tools/ToolRegistry';
import type { ToolPermission } from '../../src/tools/ToolRegistry';
import { makeEditFileTool } from '../../src/tools/editFileTool';
import { repairTrailingPathSpace } from '../../src/tools/pathArgTrim';
import { partialToolPath } from '../../src/sidebar/toolCallProgress';
import { preflightToolCall } from '../../src/sidebar/toolDispatch/toolCallPreflight';
import { collectWrittenFiles } from '../../src/sidebar/compaction/compactionLedger';
import { touchedFilePath } from '../../src/tools/toolResultView';
import { annotateRereads } from '../../src/agent/staleReadSupersede';
import type { ChatMessage } from '../../src/llm/types';

vi.mock('vscode', () => ({
  workspace: { workspaceFolders: [{ uri: { fsPath: process.cwd() } }] },
}));

// `edit_file` took `path`, `old_str`, `new_str` and `edits[]` until 2026-11-27.
// Nothing in that shape runs any more, and the refusal is the same line from
// every route that could have run it (`docs/plans/STANDARD_TOOL_SHAPES_PLAN.md`
// § "Old-shape refusals").

const REFUSAL =
  'Error: edit_file takes file_path, old_string and new_string; path, old_str, new_str and edits are gone. Make several edits with several calls.';

describe('retiredShapeRefusal for edit_file', () => {
  it('refuses an old key sitting beside the new ones', () => {
    expect(
      retiredShapeRefusal('edit_file', {
        file_path: 'src/a.ts',
        old_str: 'x',
        new_str: 'y',
      }),
    ).toBe(REFUSAL);
    expect(
      retiredShapeRefusal('edit_file', {
        path: 'src/a.ts',
        old_string: 'x',
        new_string: 'y',
      }),
    ).toBe(REFUSAL);
  });

  it('refuses the batch key even with a complete new call', () => {
    expect(
      retiredShapeRefusal('edit_file', {
        file_path: 'src/a.ts',
        old_string: 'x',
        new_string: 'y',
        edits: [{ old_str: 'x', new_str: 'y' }],
      }),
    ).toBe(REFUSAL);
  });

  it('leaves the one shape the tool takes alone', () => {
    expect(
      retiredShapeRefusal('edit_file', {
        file_path: 'src/a.ts',
        old_string: 'x',
        new_string: 'y',
        replace_all: true,
      }),
    ).toBeUndefined();
  });

  it('says nothing about a tool with no row of its own yet', () => {
    // `move_file` keeps `path` and has no row: a tool that legitimately names an
    // argument must not pick up another tool's refusal.
    expect(retiredShapeRefusal('move_file', { path: 'src/a.ts' })).toBeUndefined();
  });
});

describe('an old-shape edit_file call runs nothing', () => {
  let dir: string;
  let file: string;
  const allowed = new Set<ToolPermission>(['write']);

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-edit-shape-'));
    file = path.join(dir, 'a.ts');
    fs.writeFileSync(file, 'alpha\n', 'utf8');
  });

  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  it('is refused by a direct ToolRegistry.dispatch, and nothing is written', async () => {
    const registry = createTestToolRegistry();
    registry.register(makeEditFileTool());
    const result = await registry.dispatch(
      'edit_file',
      { path: file, old_str: 'alpha', new_str: 'beta' },
      allowed,
    );
    expect(result).toBe(REFUSAL);
    expect(fs.readFileSync(file, 'utf8')).toBe('alpha\n');
  });

  it('never reaches the handler, so no card and no write can come first', async () => {
    const handler = vi.fn(async () => 'ran');
    const tool: RegisteredTool = {
      definition: {
        type: 'function',
        function: {
          name: 'edit_file',
          description: 'test stand-in',
          parameters: {
            type: 'object',
            properties: { file_path: { type: 'string' } },
            required: ['file_path'],
          },
        },
      },
      permission: 'read',
      handler,
    };
    const registry = createTestToolRegistry();
    registry.register(tool);
    expect(await registry.dispatch('edit_file', { file_path: 'a.ts', edits: [] }, allowed)).toBe(
      REFUSAL,
    );
    expect(handler).not.toHaveBeenCalled();
  });

  it('is refused in preflight, before invalidArgs, approval and the handler', () => {
    const registry = createTestToolRegistry();
    registry.register(makeEditFileTool());
    const preflight = preflightToolCall(
      {
        id: 'call-1',
        type: 'function',
        function: {
          name: 'edit_file',
          arguments: JSON.stringify({ path: file, old_str: 'alpha', new_str: 'beta' }),
        },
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
    expect(preflight).toEqual({ kind: 'refused', result: REFUSAL });
    expect(fs.readFileSync(file, 'utf8')).toBe('alpha\n');
  });
});

describe('the new shape is accepted everywhere the old one was read', () => {
  let dir: string;
  let file: string;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-edit-newshape-'));
    file = path.join(dir, 'a.ts');
    fs.writeFileSync(file, 'alpha\n', 'utf8');
  });

  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  it('declares file_path, so a trailing space is repaired before approval', () => {
    const tool = makeEditFileTool();
    const args: Record<string, unknown> = {
      file_path: `${file} `,
      old_string: 'alpha',
      new_string: 'beta',
    };
    expect(repairTrailingPathSpace(tool.definition.function.parameters, args)).toEqual([
      'file_path',
    ]);
    expect(args['file_path']).toBe(file);
  });

  it('shows the file_path target while the arguments stream', () => {
    expect(partialToolPath('{"file_path":"src/a')).toBeUndefined();
    expect(partialToolPath('{"file_path":"src/a.ts","old_string":"x')).toBe('src/a.ts');
    expect(partialToolPath('{"path":"other.ts"}')).toBe('other.ts');
  });

  it('names the written file to the checkpoint, the ledger and the transcript row', () => {
    expect(makeEditFileTool().mutation!.paths({ file_path: 'src/a.ts' })).toEqual(['src/a.ts']);
    const identity = (value: string): string => value;
    expect(
      touchedFilePath('edit_file', 'Replaced in src/a.ts', { file_path: 'src/a.ts' }, identity),
    ).toBe('src/a.ts');
    expect(
      touchedFilePath('edit_file', 'Replaced in src/a.ts', { path: 'src/a.ts' }, identity),
    ).toBe('src/a.ts');
  });
});

describe('a saved chat written before the switch still reads', () => {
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

  it('feeds the compaction ledger for both spellings of the target', () => {
    const files = collectWrittenFiles([
      assistantCall('old', 'edit_file', { path: 'src\\win.ts', old_str: 'a', new_str: 'b' }),
      assistantCall('new', 'edit_file', {
        file_path: 'src/linux.ts',
        old_string: 'a',
        new_string: 'b',
      }),
    ]);
    expect(files).toEqual(['src/win.ts', 'src/linux.ts']);
  });

  it('still annotates a re-read of a path the old-shaped edit touched', () => {
    const messages: ChatMessage[] = [
      assistantCall('r1', 'read_file', { path: 'src/app.ts' }),
      toolResult('r1', 'alpha\n'),
      assistantCall('e1', 'edit_file', { path: 'src/app.ts', old_str: 'alpha', new_str: 'beta' }),
      toolResult('e1', 'Replaced in src/app.ts'),
      assistantCall('r2', 'read_file', { path: 'src/app.ts' }),
      toolResult('r2', 'beta\n'),
    ];
    const annotated = annotateRereads(messages);
    const second = annotated[5]!;
    expect(typeof second.content).toBe('string');
    expect(String(second.content)).toContain(
      '[Forge: this replaces your earlier read of src/app.ts.',
    );
  });
});
