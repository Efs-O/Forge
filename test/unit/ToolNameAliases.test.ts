import { createTestToolRegistry } from '../support/testToolRegistry';
// Phase 7 of the streamline plan: a model that speaks another agent's dialect
// gets the tool that does the job, instead of an `unknown tool` refusal and a
// prompt line teaching the same lesson again.
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ToolDispatch } from '../../src/sidebar/toolDispatch/ToolDispatch';
import { ToolRegistry } from '../../src/tools/ToolRegistry';
import { preflightToolCall } from '../../src/sidebar/toolDispatch/toolCallPreflight';
import type { ToolBudget } from '../../src/tools/ToolBudget';
import type { RegisteredTool, ToolPermission } from '../../src/tools/ToolRegistry';
import type { ChatMessage, ToolCall } from '../../src/llm/types';
import type { CheckpointStack } from '../../src/checkpoint/CheckpointStack';
import type { DiffDecorations } from '../../src/sidebar/DiffDecorations';
import type { KeepUndoCodeLensProvider } from '../../src/sidebar/KeepUndoCodeLens';
import type { ToolFailureTracker } from '../../src/tools/StripTools';
import { logger } from '../../src/util/logger';
import {
  TOOL_NAME_ALIASES,
  aliasUsageFile,
  applyToolNameAlias,
  canonicalToolName,
  recordToolNameAliasHit,
} from '../../src/tools/toolNameAliases';
import { extractToolAuditSnapshot } from '../../scripts/tool-audit-catalog.mjs';

vi.mock('vscode', async () => {
  // await import: this factory runs before the file's own imports are initialized.
  const p = await import('path');
  const o = await import('os');
  const workspace = p.join(o.tmpdir(), 'forge-tool-alias-workspace');
  return {
    workspace: {
      workspaceFolders: [{ uri: { fsPath: workspace } }],
      getConfiguration: vi.fn(() => ({ get: vi.fn(() => false) })),
      asRelativePath: vi.fn((value: string) => value),
    },
    window: {
      createOutputChannel: vi.fn(() => ({
        appendLine: vi.fn(),
        clear: vi.fn(),
        show: vi.fn(),
        dispose: vi.fn(),
      })),
    },
    Uri: { file: vi.fn((fsPath: string) => ({ fsPath })) },
  };
});

const allowed = new Set<ToolPermission>(['read', 'fetch']);

function call(name: string): ToolCall {
  return { id: 'call-alias', type: 'function', function: { name, arguments: '{}' } };
}

function tool(name: string, handler = vi.fn(async () => 'called')): RegisteredTool {
  return {
    definition: {
      type: 'function',
      function: { name, description: name, parameters: { type: 'object' } },
    },
    permission: 'read',
    handler,
  };
}

function createDispatch(registry: ToolRegistry): ToolDispatch {
  return new ToolDispatch({
    toolRegistry: registry,
    checkpoints: {} as CheckpointStack,
    codeLens: {} as KeepUndoCodeLensProvider,
    failureTracker: { record: vi.fn(), reset: vi.fn() } as unknown as ToolFailureTracker,
    post: vi.fn(),
    requestApproval: vi.fn(async () => 'approved' as const),
    diffDecorations: {} as DiffDecorations,
  });
}

let usageFile: string;
let temp: string;

/** The counter as the next session reads it: `{ <alias>: <count>, last_hit }`. */
function counts(): Record<string, unknown> {
  return JSON.parse(fs.readFileSync(usageFile, 'utf8')) as Record<string, unknown>;
}

beforeEach(() => {
  temp = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-tool-alias-'));
  usageFile = path.join(temp, 'tool-aliases.jsonl');
  process.env.FORGE_TOOL_ALIAS_FILE = usageFile;
});

afterEach(() => {
  vi.clearAllMocks();
  delete process.env.FORGE_TOOL_ALIAS_FILE;
  fs.rmSync(temp, { recursive: true, force: true });
});

const dispatchDefaults = {
  convId: undefined,
  signal: undefined,
  checkpoint: undefined,
  budget: undefined,
  recordFileDiff: undefined,
  unavailableTools: undefined,
  setPlan: undefined,
  tellArrived: undefined,
  modelContext: undefined,
};

describe('the alias table', () => {
  it('answers every foreign name with one live tool, and never shadows a real name', async () => {
    const snapshot = await extractToolAuditSnapshot();
    const live = new Set<string>(snapshot.names as string[]);
    expect(Object.keys(TOOL_NAME_ALIASES).length).toBeGreaterThanOrEqual(8);
    for (const [alias, target] of Object.entries(TOOL_NAME_ALIASES)) {
      expect(live.has(alias), `"${alias}" is itself a live tool name`).toBe(false);
      expect(live.has(target), `"${alias}" points at "${target}", which is not a live tool`).toBe(
        true,
      );
    }
    // 20 s: the catalog parses the whole source tree; the 5 s default expired
    // under full-suite load (the same gate ToolHarness.test.ts records).
  }, 20_000);

  it('matches the exact name only — no case folding, no prefix, no fuzzy', () => {
    expect(canonicalToolName('bash')).toBe('shell');
    expect(canonicalToolName('search_code')).toBe('grep_search');
    for (const near of ['Bash', 'BASH', 'bashx', 'grep_code', 'apply_patch', 'LS', 'ls ']) {
      expect(canonicalToolName(near), near).toBeUndefined();
    }
  });

  it('rewrites the call in place, once: a second pass sees the canonical name', () => {
    const tc = call('bash');
    expect(applyToolNameAlias(tc)).toEqual({ alias: 'bash', tool: 'shell' });
    expect(tc.function.name).toBe('shell');
    expect(applyToolNameAlias(tc)).toBeUndefined();
  });

  // 2026-12-01 (AGENT_HANDOFF_SIMPLIFY_PLAN.md G): `BashOutput` was a whole tool,
  // and `execution` puts the verb in an argument. The alias has to add
  // `action: "watch"`, or the call is refused for an argument the caller never
  // had a chance to send. A call that already names an action keeps its own.
  it('adds the action a merged tool needs to an alias that had none', () => {
    const tc: ToolCall = {
      id: 'call-alias',
      type: 'function',
      function: { name: 'BashOutput', arguments: '{"execution_id":"exec-1"}' },
    };
    expect(applyToolNameAlias(tc)).toEqual({ alias: 'BashOutput', tool: 'execution' });
    expect(tc.function.name).toBe('execution');
    expect(JSON.parse(tc.function.arguments)).toEqual({ execution_id: 'exec-1', action: 'watch' });

    const empty: ToolCall = {
      id: 'call-alias',
      type: 'function',
      function: { name: 'BashOutput', arguments: '' },
    };
    applyToolNameAlias(empty);
    expect(JSON.parse(empty.function.arguments)).toEqual({ action: 'watch' });

    const chosen: ToolCall = {
      id: 'call-alias',
      type: 'function',
      function: { name: 'BashOutput', arguments: '{"action":"stop","execution_id":"exec-1"}' },
    };
    applyToolNameAlias(chosen);
    expect(JSON.parse(chosen.function.arguments)).toEqual({
      action: 'stop',
      execution_id: 'exec-1',
    });

    // Unreadable payload: nothing is rewritten, so the registry's own parse
    // refusal is what the model sees.
    const broken: ToolCall = {
      id: 'call-alias',
      type: 'function',
      function: { name: 'BashOutput', arguments: '{"execution_id":' },
    };
    applyToolNameAlias(broken);
    expect(broken.function.name).toBe('execution');
    expect(broken.function.arguments).toBe('{"execution_id":');
  });

  it('adds no advertised characters: no alias is a tool, so none is in the catalog', async () => {
    const snapshot = await extractToolAuditSnapshot();
    const names = new Set<string>(snapshot.names as string[]);
    for (const alias of Object.keys(TOOL_NAME_ALIASES)) {
      expect(names.has(alias), `"${alias}" became an advertised tool`).toBe(false);
    }
    expect(names.has('grep_search')).toBe(true);
    // 20 s: same catalog call as the test above.
  }, 20_000);
});

describe('the usage counter', () => {
  it('counts every alias per name, in a file of fixed size the next session can read', () => {
    recordToolNameAliasHit({ alias: 'ls', tool: 'list_directory' }, usageFile);
    recordToolNameAliasHit({ alias: 'ls', tool: 'list_directory' }, usageFile);
    recordToolNameAliasHit({ alias: 'bash', tool: 'shell' }, usageFile);
    expect(counts()).toMatchObject({ ls: 2, bash: 1 });
    expect(typeof counts()['last_hit']).toBe('string');
    // Rewritten whole, so a year of aliased calls costs the same bytes as one.
    expect(fs.readFileSync(usageFile, 'utf8').split('\n').length).toBeLessThan(15);
  });

  it("survives an unwritable counter: the model's call is not refused for a lost count", () => {
    const blocker = path.join(temp, 'blocker');
    fs.writeFileSync(blocker, 'not a directory');
    const warning = vi.spyOn(logger, 'warn').mockImplementation(() => undefined);
    expect(() =>
      recordToolNameAliasHit({ alias: 'bash', tool: 'shell' }, path.join(blocker, 'deeper', 'a')),
    ).not.toThrow();
    expect(warning).toHaveBeenCalledWith(expect.stringContaining('usage file write failed'));
    warning.mockRestore();
  });

  it('logs corrupt counter JSON and uses the atomic writer for the replacement', () => {
    fs.writeFileSync(usageFile, '{broken');
    const warning = vi.spyOn(logger, 'warn').mockImplementation(() => undefined);
    recordToolNameAliasHit({ alias: 'bash', tool: 'shell' }, usageFile);
    // The warning names the file it could not read and why, not just "read failed".
    expect(warning).toHaveBeenCalledWith(expect.stringContaining('is not valid JSON'));
    expect(counts()).toMatchObject({ bash: 1 });
    warning.mockRestore();
  });

  it('defaults to ~/.forge/tool-usage when nothing overrides it', () => {
    delete process.env.FORGE_TOOL_ALIAS_FILE;
    expect(aliasUsageFile()).toContain(path.join('.forge', 'tool-usage', 'tool-name-aliases.json'));
  });
});

describe('a call that names another dialect', () => {
  async function dispatchNamed(name: string, registry: ToolRegistry): Promise<string> {
    const messages: ChatMessage[] = [];
    await createDispatch(registry).dispatch([call(name)], {
      ...dispatchDefaults,
      allowed,
      messages,
      convId: 'conv-alias',
      budget: undefined as ToolBudget | undefined,
    });
    return String(messages[0]?.content ?? '');
  }

  it('runs the real tool for `bash`, and counts the hit', async () => {
    const registry = createTestToolRegistry();
    const handler = vi.fn(async () => 'ran shell');
    registry.register(tool('shell', handler));
    expect(await dispatchNamed('bash', registry)).toContain('ran shell');
    expect(handler).toHaveBeenCalledTimes(1);
    expect(counts()).toMatchObject({ bash: 1 });
  });

  it('leaves a tool that is really named `ls` alone — an MCP server may own that name', async () => {
    const registry = createTestToolRegistry();
    const mcpHandler = vi.fn(async () => 'ran the server tool');
    registry.register(tool('ls', mcpHandler));
    expect(await dispatchNamed('ls', registry)).toContain('ran the server tool');
    expect(mcpHandler).toHaveBeenCalledTimes(1);
    // Nothing was aliased, so nothing was counted.
    expect(fs.existsSync(usageFile)).toBe(false);
  });

  it('runs grep_search for the old name `search_code`, and counts it', async () => {
    const registry = createTestToolRegistry();
    const handler = vi.fn(async () => 'ran grep_search');
    registry.register(tool('grep_search', handler));
    expect(await dispatchNamed('search_code', registry)).toContain('ran grep_search');
    expect(handler).toHaveBeenCalledTimes(1);
    expect(counts()).toMatchObject({ search_code: 1 });
  });

  it('refuses a name that is not a tool and not an alias, without guessing', async () => {
    const registry = createTestToolRegistry();
    registry.register(tool('grep_search'));
    expect(await dispatchNamed('grep_the_files', registry)).toContain('unknown tool');
    expect(fs.existsSync(usageFile)).toBe(false);
  });

  it('asks approval for the tool it resolved, not for the name typed', () => {
    const registry = createTestToolRegistry();
    registry.register(tool('write_file'));
    const pre = preflightToolCall(call('create_file'), {
      toolRegistry: registry,
      allowed,
      convId: 'conv-alias',
      signal: undefined,
      budget: undefined,
      unavailableTools: undefined,
      clankerMode: false,
    });
    expect(pre.kind).not.toBe('refused');
    if (pre.kind !== 'refused') {
      expect(pre.reg.definition.function.name).toBe('write_file');
    }
    expect(counts()).toMatchObject({ create_file: 1 });
  });
});
