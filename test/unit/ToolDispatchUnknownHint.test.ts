import { createTestToolRegistry } from '../support/testToolRegistry';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ToolDispatch } from '../../src/sidebar/toolDispatch/ToolDispatch';
import type { CheckpointStack } from '../../src/checkpoint/CheckpointStack';
import type { DiffDecorations } from '../../src/sidebar/DiffDecorations';
import type { KeepUndoCodeLensProvider } from '../../src/sidebar/KeepUndoCodeLens';
import type { ChatMessage, ToolCall } from '../../src/llm/types';
import { ToolBudget } from '../../src/tools/ToolBudget';
import { ToolRegistry } from '../../src/tools/ToolRegistry';
import { toolDispatchRoundContext } from '../support/toolDispatchRoundContext';
import { RETIRED_TOOLS } from '../../src/sidebar/toolDispatch/retiredTools';
import {
  hasAvailableLazyGroup,
  resetLazyToolGroups,
  activateLazyGroup,
} from '../support/stateStores';
import type { RegisteredTool, ToolPermission } from '../../src/tools/ToolRegistry';
import type { ToolFailureTracker } from '../../src/tools/StripTools';

vi.mock('vscode', async () => {
  // await import: this factory runs before the file's own imports are initialized.
  const p = await import('path');
  const o = await import('os');
  const workspace = p.join(o.tmpdir(), 'forge-tool-dispatch-hint-workspace');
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
  return {
    id: 'call-unknown',
    type: 'function',
    function: { name, arguments: '{}' },
  };
}

function tool(
  name: string,
  options: Partial<Pick<RegisteredTool, 'permission' | 'advertise' | 'requiresVision'>> = {},
  handler = vi.fn(async () => 'called'),
): RegisteredTool {
  return {
    definition: {
      type: 'function',
      function: { name, description: name, parameters: { type: 'object' } },
    },
    permission: options.permission ?? 'read',
    ...(options.advertise ? { advertise: options.advertise } : {}),
    ...(options.requiresVision ? { requiresVision: options.requiresVision } : {}),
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

// generate_image stands in for any tool hidden in a lazy group: it is in
// media. (render_html_to_image was the example until it went eager.)
function registerMedia(registry: ToolRegistry, imageHandler = vi.fn(async () => 'image')): void {
  registry.register(tool('generate_image', {}, imageHandler));
  registry.register(tool('load_tool_group', { advertise: hasAvailableLazyGroup }));
}

async function dispatchUnknown(options: {
  name: string;
  registry: ToolRegistry;
  convId?: string;
  budget?: ToolBudget;
  isVisionModel?: boolean;
  unavailableTools?: ReadonlyMap<string, string>;
  allowed?: Set<ToolPermission>;
}): Promise<string> {
  const messages: ChatMessage[] = [];
  await createDispatch(options.registry).dispatch([call(options.name)], {
    ...toolDispatchRoundContext(options.allowed ?? allowed),
    messages,
    convId: options.convId ?? 'conv-a',
    budget: options.budget,
    unavailableTools: options.unavailableTools,
    modelContext: {
      modelName: 'test-model',
      isVisionModel: options.isVisionModel ?? true,
      conversation: {
        id: 'tool-hint',
        title: 'Tool hint',
        createdAt: 0,
        updatedAt: 0,
        messages: [],
      },
      persistConversation: vi.fn(),
    },
  });
  return String(messages[0]?.content ?? '');
}

describe('unknown tool name hints', () => {
  beforeEach(() => resetLazyToolGroups());

  afterEach(() => {
    vi.clearAllMocks();
    resetLazyToolGroups();
  });

  it('names the current replacement for every known retired tool name', async () => {
    const registry = createTestToolRegistry();
    const replacements = new Set(Object.values(RETIRED_TOOLS).map(({ tool: name }) => name));
    for (const name of replacements) registry.register(tool(name));
    registry.register(tool('load_tool_group', { advertise: hasAvailableLazyGroup }));

    for (const [retired, replacement] of Object.entries(RETIRED_TOOLS)) {
      const result = await dispatchUnknown({ name: retired, registry });
      expect(result, retired).toContain(`was replaced by "${replacement.tool}"`);
      expect(result.length, retired).toBeLessThanOrEqual(200);
    }
  });

  // An entry dropped from the table is invisible to the walk above: it only
  // checks what is still there, and one edit did silently drop `exec_command`
  // when `append_file` was added. These three names are the ones a saved chat
  // can still replay, so they are asserted by name.
  it('keeps the retired names a saved chat replays: exec_command, append_file, create_directory, replace_selection, insert_code', async () => {
    const registry = createTestToolRegistry();
    for (const name of ['shell', 'write_file', 'edit_file']) registry.register(tool(name));
    for (const name of [
      'exec_command',
      'append_file',
      'create_directory',
      'replace_selection',
      'insert_code',
    ]) {
      expect(RETIRED_TOOLS, name).toHaveProperty(name);
    }

    const shell = await dispatchUnknown({ name: 'exec_command', registry });
    expect(shell).toContain('was replaced by "shell"');
    expect(shell).toContain('one command line in "command"');
    const append = await dispatchUnknown({ name: 'append_file', registry });
    expect(append).toContain('was replaced by "write_file"');
    expect(append).toContain('mode: "append"');
    const dir = await dispatchUnknown({ name: 'create_directory', registry });
    expect(dir).toContain('was replaced by "write_file"');
    expect(dir).toContain('shell mkdir for a bare folder');
    // The two active-editor writers went on 2026-11-13. A chat written before
    // that still replays their calls, and a model that reaches for one has to be
    // sent to the tool that names the file it writes.
    for (const name of ['replace_selection', 'insert_code']) {
      const result = await dispatchUnknown({ name, registry });
      expect(result, name).toContain('was replaced by "edit_file"');
      expect(result, name).toContain('file_path and old_string/new_string');
    }
  });

  // 2026-12-01 (AGENT_HANDOFF_SIMPLIFY_PLAN.md D): the two delegation tools
  // retired the same way. A chat that reaches for either is sent to the tool
  // that lists everyone it can hand work to; neither replacement sits in a lazy
  // group any more, so there is no load step to name.
  it('retires ask_local_agent and list_delegation_targets into the hand-off tools', async () => {
    const registry = createTestToolRegistry();
    for (const name of ['message_chat', 'list_agent_targets']) registry.register(tool(name));
    registry.register(tool('load_tool_group', { advertise: hasAvailableLazyGroup }));

    expect(await dispatchUnknown({ name: 'ask_local_agent', registry })).toBe(
      'Error: unknown tool "ask_local_agent"; it was replaced by "message_chat" (action: "new" with "model").',
    );
    expect(await dispatchUnknown({ name: 'list_delegation_targets', registry })).toBe(
      'Error: unknown tool "list_delegation_targets"; it was replaced by "list_agent_targets" (every model and agent in one list).',
    );
  });

  // 2026-12-01 (AGENT_HANDOFF_SIMPLIFY_PLAN.md G): the three tab tools merged into
  // `browser_tabs`. Each old name answers with the new call and the action that
  // does the same thing, so a chat that replays an old call is not sent hunting.
  it('retires the three tab tools into browser_tabs with the action that replaces each', async () => {
    const registry = createTestToolRegistry();
    registry.register(tool('browser_tabs'));
    registry.register(tool('load_tool_group', { advertise: hasAvailableLazyGroup }));

    for (const [retired, action] of [
      ['browser_select_tab', 'select'],
      ['browser_new_tab', 'new'],
      ['browser_close_tab', 'close'],
    ] as const) {
      expect(await dispatchUnknown({ name: retired, registry }), retired).toBe(
        `Error: unknown tool "${retired}"; it was replaced by "browser_tabs" ` +
          `(action: "${action}"); group "computer_use" is unloaded; ` +
          'call load_tool_group with "computer_use".',
      );
    }
  });

  // 2026-12-01 (AGENT_HANDOFF_SIMPLIFY_PLAN.md G): the two branch tools merged into
  // `branch`, which sits in the lazy `git` group, so the hint has to carry the load
  // step as well as the action.
  it('retires create_branch and switch_branch into branch with the action that replaces each', async () => {
    const registry = createTestToolRegistry();
    registry.register(tool('branch'));
    registry.register(tool('load_tool_group', { advertise: hasAvailableLazyGroup }));

    for (const [retired, action] of [
      ['create_branch', 'create'],
      ['switch_branch', 'switch'],
    ] as const) {
      expect(await dispatchUnknown({ name: retired, registry }), retired).toBe(
        `Error: unknown tool "${retired}"; it was replaced by "branch" ` +
          `(action: "${action}"); group "git" is unloaded; call load_tool_group with "git".`,
      );
    }
  });

  // 2026-12-01 (AGENT_HANDOFF_SIMPLIFY_PLAN.md G): the three background-job tools
  // merged into `execution`. `monitor_execution` is the name saved sessions and other
  // agents still write most, so the note has to name the action, not just the tool.
  // `background` is eager, so `execution` sits in every request: the row must not
  // tell the model to load the group it already holds. This text is the fix — the
  // hint now reads the request's own definition set, not `isLazyGroupActive`.
  it('retires the three background-job tools into execution with the action that replaces each', async () => {
    const registry = createTestToolRegistry();
    registry.register(tool('execution'));
    registry.register(tool('load_tool_group', { advertise: hasAvailableLazyGroup }));

    for (const [retired, action] of [
      ['list_executions', 'list'],
      ['monitor_execution', 'watch'],
      ['stop_execution', 'stop'],
    ] as const) {
      expect(await dispatchUnknown({ name: retired, registry }), retired).toBe(
        `Error: unknown tool "${retired}"; it was replaced by "execution" (action: "${action}").`,
      );
    }
  });

  // The same eager-group rule on the "did you mean" side: a truncated name for a
  // tool this request already lists gets the suggestion, not a load step for a
  // group that is never unloaded. The matcher is prefix and first-word only, so
  // `executi` reaches `execution` while the nearer-looking typo `executon` reaches
  // nothing; both are asserted so the next reader does not assume fuzzy matching.
  it('suggests an eager tool by name, with no load step for its eager group', async () => {
    const registry = createTestToolRegistry();
    registry.register(tool('execution'));
    registry.register(tool('load_tool_group', { advertise: hasAvailableLazyGroup }));

    expect(await dispatchUnknown({ name: 'executi', registry })).toBe(
      'Error: unknown tool "executi"; did you mean "execution"?',
    );
    expect(await dispatchUnknown({ name: 'executon', registry })).toBe(
      'Error: unknown tool "executon"',
    );
  });

  it('keeps the load_tool_group instruction for a retired lazy-group tool', async () => {
    const registry = createTestToolRegistry();
    registry.register(tool('git_read'));
    registry.register(tool('load_tool_group', { advertise: hasAvailableLazyGroup }));

    const result = await dispatchUnknown({ name: 'git_status', registry });

    expect(result).toBe(
      'Error: unknown tool "git_status"; it was replaced by "git_read" (operation="status"); ' +
        'group "git" is unloaded; call load_tool_group with "git".',
    );
    expect(result.length).toBeLessThanOrEqual(200);
  });

  // code_intel is offered in every chat since 2026-11-11 (17be1df0), so its
  // retired names need no load_tool_group step.
  it('names the always-offered replacement without a group step', async () => {
    const registry = createTestToolRegistry();
    registry.register(tool('code_intel'));
    registry.register(tool('load_tool_group', { advertise: hasAvailableLazyGroup }));

    const result = await dispatchUnknown({ name: 'get_diagnostics', registry });

    expect(result).toBe(
      'Error: unknown tool "get_diagnostics"; it was replaced by "code_intel" (operation="diagnostics").',
    );
  });

  it('suggests a unique eligible truncated name and explains an unloaded group', async () => {
    const registry = createTestToolRegistry();
    const handler = vi.fn(async () => 'rendered');
    registerMedia(registry, handler);

    const result = await dispatchUnknown({ name: 'generate_im', registry });

    expect(result).toBe(
      'Error: unknown tool "generate_im"; group "media" is unloaded; call load_tool_group with "media" first to use "generate_image"',
    );
    expect(handler).not.toHaveBeenCalled();
  });

  // Exact-name dispatch remains supported when the group is unloaded; member
  // names in the description also let models find those tools directly.
  it("runs an unloaded group's tool when called by its exact name", async () => {
    const registry = createTestToolRegistry();
    const handler = vi.fn(async () => 'image');
    registerMedia(registry, handler);

    expect(await dispatchUnknown({ name: 'generate_image', registry })).toBe('image');
    expect(handler).toHaveBeenCalledOnce();
  });

  it('suggests the candidate without a loader instruction once its group is active', async () => {
    const registry = createTestToolRegistry();
    registerMedia(registry);
    activateLazyGroup('conv-a', 'media');

    const result = await dispatchUnknown({ name: 'generate_im', registry });

    expect(result).toBe('Error: unknown tool "generate_im"; did you mean "generate_image"?');
  });

  it('keeps the bare refusal for ambiguous prefixes', async () => {
    const registry = createTestToolRegistry();
    registerMedia(registry);
    registry.register(tool('generate_image_hd'));

    expect(await dispatchUnknown({ name: 'generate_im', registry })).toBe(
      'Error: unknown tool "generate_im"',
    );
  });

  // A name made of a real tool's word plus something else (`shell_file`) matches
  // no live tool by prefix, so the rule above stays silent. Measured 2026-11-16:
  // one such call, refused with no suggestion at all.
  it('suggests the tool named by the first word when no prefix matches', async () => {
    const registry = createTestToolRegistry();
    registry.register(tool('shell'));

    expect(await dispatchUnknown({ name: 'shell_file', registry })).toBe(
      'Error: unknown tool "shell_file"; did you mean "shell"?',
    );
  });

  // Only the first word counts, and only when it is exactly one tool: `read`
  // alone is not `read_file`, and a guess that wide sends the model somewhere it
  // did not mean.
  it('stays silent when the first word is not itself a tool', async () => {
    const registry = createTestToolRegistry();
    registry.register(tool('read_file'));

    expect(await dispatchUnknown({ name: 'read_file2', registry })).toBe(
      'Error: unknown tool "read_file2"',
    );
  });

  // The suggestion reuses the unloaded-group answer: a first word that names a
  // tool behind a group has to be told how to reach it, or it retries blind.
  it('names the group when the first-word tool sits behind an unloaded one', async () => {
    const registry = createTestToolRegistry();
    registry.register(tool('commit'));
    registry.register(tool('load_tool_group', { advertise: hasAvailableLazyGroup }));

    expect(await dispatchUnknown({ name: 'commit_all', registry })).toBe(
      'Error: unknown tool "commit_all"; group "git" is unloaded; call load_tool_group with "git" first to use "commit"',
    );
  });

  it('does not hint for prefixes shorter than five characters', async () => {
    const registry = createTestToolRegistry();
    registry.register(tool('render_html_to_image'));

    expect(await dispatchUnknown({ name: 'rend', registry })).toBe('Error: unknown tool "rend"');
  });

  it('does not suggest a tool withheld by permission, advertisement, or model allowlist', async () => {
    const registry = createTestToolRegistry();
    registry.register(tool('render_html_to_image', { permission: 'fetch' }));
    registry.register(tool('render_html_to_text', { advertise: () => false }));

    expect(
      await dispatchUnknown({
        name: 'render_html',
        registry,
        allowed: new Set<ToolPermission>(['read']),
      }),
    ).toBe('Error: unknown tool "render_html"');

    const allowlisted = new ToolBudget({ tools: ['read_file'] });
    expect(await dispatchUnknown({ name: 'render_html', registry, budget: allowlisted })).toBe(
      'Error: unknown tool "render_html"',
    );
  });

  it('does not suggest a zero-call-budget candidate', async () => {
    const registry = createTestToolRegistry();
    registry.register(tool('render_html_to_image'));
    const budget = new ToolBudget({ tool_call_limits: { render_html_to_image: 0 } });

    expect(await dispatchUnknown({ name: 'render_html', registry, budget })).toBe(
      'Error: unknown tool "render_html"',
    );
  });

  it('does not suggest a vision-withheld candidate', async () => {
    const registry = createTestToolRegistry();
    registry.register(tool('view_image', { requiresVision: () => 'vision required' }));

    expect(
      await dispatchUnknown({
        name: 'view_im',
        registry,
        isVisionModel: false,
      }),
    ).toBe('Error: unknown tool "view_im"');
  });

  it('does not give an unloaded-group instruction when the loader is unusable', async () => {
    const registry = createTestToolRegistry();
    registerMedia(registry);
    const budget = new ToolBudget({ tool_call_limits: { load_tool_group: 0 } });

    expect(await dispatchUnknown({ name: 'generate_im', registry, budget })).toBe(
      'Error: unknown tool "generate_im"',
    );
  });

  it('omits a hint when the combined refusal would exceed 200 characters', async () => {
    const registry = createTestToolRegistry();
    const prefix = 'x'.repeat(140);
    registry.register(tool(`${prefix}_complete_name`));

    const result = await dispatchUnknown({
      name: prefix,
      registry,
    });

    expect(result).toBe(`Error: unknown tool "${prefix}"`);
    expect(result.length).toBeLessThan(200);
  });
});
