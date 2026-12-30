import { createTestToolRegistry } from '../support/testToolRegistry';
import { lazyToolGroupTestState } from '../support/stateStores';
import { beforeEach, describe, expect, it } from 'vitest';
import {
  activateLazyGroup,
  deactivateLazyGroups,
  forgetResultSchemaGroups,
  hiddenLazyToolNames,
  isLazyGroupActive,
  isLazyGroupAvailable,
  isListedLazyGroup,
  isSchemasInResult,
  lazyGroupForTool,
  lazyGroupNames,
  lazyGroupForServer,
  recordNativeLazyTool,
  recordLazyGroupTool,
  resetLazyToolGroups,
  resultSchemaToolNames,
  setSchemasInResult,
  setTextCallCatalog,
} from '../support/stateStores';
import { makeLoadToolGroupTool } from '../../src/tools/toolGroupTools';
import { LazyToolGroupState } from '../../src/tools/lazyToolGroups';
import { mcpToolToRegisteredTool } from '../../src/tools/mcpBridge';
import { forgeMcpToolName } from '../../src/tools/mcpProviderContract';
import { ToolRegistry, type ToolPermission } from '../../src/tools/ToolRegistry';
import { ToolBudget } from '../../src/tools/ToolBudget';
import { findConstructionSites } from '../support/sourceConstructionSites';

const ALL_PERMISSIONS = new Set<ToolPermission>(['read']);

const HALLUSCRIBE_TOOLS = [
  'search_sessions',
  'search_raw_transcripts',
  'read_session',
  'read_raw_session',
  'get_profile',
  'get_digest',
];

/** Two bridged tools, used both as an eager control and as a demand-loaded server. */
const OTHER_MCP_TOOLS = ['fetch_page', 'list_repos'];

/**
 * The model-facing list, composed exactly as `ModelTurn.buildToolDefinitions`
 * composes it: everything the registry advertises, minus the lazy tools this
 * conversation has not activated.
 */
function modelFacingTools(registry: ToolRegistry, conversationId: string | undefined): string[] {
  const hidden = hiddenLazyToolNames(conversationId);
  return registry
    .definitions(ALL_PERMISSIONS)
    .map((definition) => definition.function.name)
    .filter((name) => !hidden.has(name));
}

/** Bridges a server's tools in the same order and shape mcpBridge does. */
function bridge(
  registry: ToolRegistry,
  serverName: string,
  toolNames: string[],
  eager = false,
): void {
  const group = lazyGroupForServer(serverName, eager);
  for (const name of toolNames) {
    registry.register(
      mcpToolToRegisteredTool(
        serverName,
        forgeMcpToolName(name),
        { name, inputSchema: { type: 'object' } },
        async () => ({ content: [{ type: 'text', text: 'ok' }] }),
      ),
    );
    if (group) recordLazyGroupTool(group, name);
  }
}

function registryWithHalluscribe(): ToolRegistry {
  const registry = createTestToolRegistry();
  registry.register(makeLoadToolGroupTool(lazyToolGroupTestState));
  bridge(registry, 'halluscribe', HALLUSCRIBE_TOOLS);
  bridge(registry, 'other-server', OTHER_MCP_TOOLS, true);
  return registry;
}

describe('lazy tool groups', () => {
  it('keeps per-conversation activation inside its injected state instance', () => {
    const first = new LazyToolGroupState();
    const second = new LazyToolGroupState();
    first.activateLazyGroup('chat-a', 'files');

    expect(first.isLazyGroupActive('chat-a', 'files')).toBe(true);
    expect(second.isLazyGroupActive('chat-a', 'files')).toBe(false);
  });

  it('creates exactly one production state instance in activate()', () => {
    expect(findConstructionSites('LazyToolGroupState')).toEqual(['src/extension.ts']);
  });

  beforeEach(() => resetLazyToolGroups());

  it('withholds media and files until the conversation loads them, and offers background on the first request', () => {
    const registry = createTestToolRegistry();
    const names = [
      'view_image',
      'view_video',
      'generate_image',
      'image_search',
      'send_file',
      'render_html_to_image',
      'export_document',
      'move_file',
      'apply_line_edits',
      'restore_file',
      'list_directory',
      'find_files',
      'grep_search',
      'execution',
      'wait',
    ];
    for (const name of names) {
      registry.register({
        definition: {
          type: 'function',
          function: {
            name,
            description: name,
            parameters: { type: 'object', properties: {}, additionalProperties: false },
          },
        },
        permission: 'read',
        handler: async () => 'ok',
      });
      recordNativeLazyTool(name);
    }

    const firstRequest = modelFacingTools(registry, 'fresh-conversation');
    // `background` stays eager: a turn that backgrounded a command needs
    // `execution` action "watch" on the very next round, and a load round there
    // costs more than the two schemas.
    expect(firstRequest).toEqual(expect.arrayContaining(['execution', 'wait']));
    // `files` left the eager-by-default set on 2026-11-28
    // (STANDARD_TOOL_SHAPES_PLAN.md phase 1 task 7): models already search and
    // list through the shell about 10 to 1, so six schemas on every coding round
    // bought a tool the model was not reaching for.
    for (const name of [
      'move_file',
      'apply_line_edits',
      'restore_file',
      'list_directory',
      'find_files',
      'grep_search',
    ])
      expect(firstRequest, name).not.toContain(name);
    activateLazyGroup('fresh-conversation', 'files');
    const afterFiles = modelFacingTools(registry, 'fresh-conversation');
    for (const name of [
      'move_file',
      'apply_line_edits',
      'restore_file',
      'list_directory',
      'find_files',
      'grep_search',
    ])
      expect(afterFiles, name).toContain(name);
    // The owner's escape hatch stays for `files` too.
    const eagerFiles = hiddenLazyToolNames(
      'files-eager-conversation',
      new Set(),
      new Set(['files']),
    );
    for (const name of ['move_file', 'list_directory', 'find_files', 'grep_search'])
      expect(eagerFiles, name).not.toContain(name);
    // `media` left the eager-by-default set on 2026-10-29: across the 53
    // sessions since 0.17.80 `view_video`, `image_search`, `upscale_image` and
    // `render_html_to_image` had 0 calls and `generate_image` 1, and the
    // group's only use (view_image 94, send_file 52) came from one session.
    for (const name of [
      'view_image',
      'view_video',
      'generate_image',
      'image_search',
      'send_file',
      'render_html_to_image',
    ])
      expect(firstRequest).not.toContain(name);
    activateLazyGroup('fresh-conversation', 'media');
    const afterLoad = modelFacingTools(registry, 'fresh-conversation');
    for (const name of [
      'view_image',
      'view_video',
      'generate_image',
      'image_search',
      'send_file',
      'render_html_to_image',
    ])
      expect(afterLoad).toContain(name);
    // The owner's escape hatch stays: `tool_groups.eager: [media]` advertises
    // the whole group from the first round without touching the active map.
    const eagerMedia = hiddenLazyToolNames('other-conversation', new Set(), new Set(['media']));
    for (const name of [
      'view_image',
      'view_video',
      'generate_image',
      'image_search',
      'send_file',
      'render_html_to_image',
    ])
      expect(eagerMedia).not.toContain(name);
  });

  // git_read moved into the lazy `git` group on 2026-10-29: 6 calls against 418
  // shell git commands across the 53 sessions since 0.17.80, so the schema is
  // not what the model reaches for when it wants git.
  it('withholds git_read until the git group loads, and still dispatches it while hidden', async () => {
    const registry = createTestToolRegistry();
    registry.register(makeLoadToolGroupTool(lazyToolGroupTestState));
    for (const name of ['git_read', 'stage', 'commit', 'branch']) {
      registry.register({
        definition: {
          type: 'function',
          function: { name, description: '', parameters: { type: 'object' } },
        },
        permission: 'read',
        handler: async () => `${name} ran`,
      });
      recordNativeLazyTool(name);
    }
    expect(lazyGroupForTool('git_read')).toBe('git');
    expect(hiddenLazyToolNames('conv-a')).toContain('git_read');
    expect(modelFacingTools(registry, 'conv-a')).not.toContain('git_read');
    // The registered-but-unadvertised rule is unchanged: a model that calls a
    // hidden tool by name still gets it run, not an unknown-tool error.
    expect(
      await registry.dispatch('git_read', { operation: 'status' }, ALL_PERMISSIONS, {
        beforeMutate: () => undefined,
        conversationId: 'conv-a',
      }),
    ).toBe('git_read ran');
    activateLazyGroup('conv-a', 'git');
    expect(hiddenLazyToolNames('conv-a')).not.toContain('git_read');
    expect(modelFacingTools(registry, 'conv-a')).toContain('git_read');
    // The purpose line carries the read verbs, and the member list names the
    // exact tool that triggered this group lookup.
    expect(registry.get('load_tool_group')?.describe?.().function.description).toMatch(
      /git: [^\n]*(status|log|diff|blame|show)[^\n]*stage, commit[^\n]*shell runs git too/,
    );
  });

  it('withholds every halluscribe schema from a fresh conversation but advertises the loader', () => {
    const tools = modelFacingTools(registryWithHalluscribe(), 'conv-a');
    for (const name of HALLUSCRIBE_TOOLS) expect(tools).not.toContain(name);
    expect(tools).toContain('load_tool_group');
  });

  it('exposes the six real schemas on the next request after activation', async () => {
    const registry = registryWithHalluscribe();
    const result = await registry.dispatch(
      'load_tool_group',
      { group: 'halluscribe' },
      ALL_PERMISSIONS,
      {
        beforeMutate: () => undefined,
        conversationId: 'conv-a',
      },
    );

    expect(result).toContain('enabled');
    // The result names the members but must not restate the schemas -- they
    // arrive via `tools`.
    for (const name of HALLUSCRIBE_TOOLS) expect(result).toContain(name);
    expect(result).not.toMatch(/"type"|parameters|properties/u);

    const tools = modelFacingTools(registry, 'conv-a');
    for (const name of HALLUSCRIBE_TOOLS) expect(tools).toContain(name);
  });

  it('keeps the group loaded for later rounds without a second activation call', () => {
    const registry = registryWithHalluscribe();
    activateLazyGroup('conv-a', 'halluscribe');
    for (let round = 0; round < 3; round++) {
      expect(modelFacingTools(registry, 'conv-a')).toContain('search_sessions');
    }
  });

  it('does not leak activation into another conversation', () => {
    const registry = registryWithHalluscribe();
    activateLazyGroup('conv-a', 'halluscribe');
    expect(modelFacingTools(registry, 'conv-b')).not.toContain('search_sessions');
    expect(isLazyGroupActive('conv-b', 'halluscribe')).toBe(false);
    // ...and the conversation that did activate is unaffected by the other.
    expect(modelFacingTools(registry, 'conv-a')).toContain('search_sessions');
  });

  it('fails honestly and stays unloaded when halluscribe is not connected', async () => {
    const registry = createTestToolRegistry();
    registry.register(makeLoadToolGroupTool(lazyToolGroupTestState));

    expect(isLazyGroupAvailable('halluscribe')).toBe(false);
    // Not advertised at all when there is nothing to load.
    expect(modelFacingTools(registry, 'conv-a')).not.toContain('load_tool_group');

    await expect(
      registry.dispatch('load_tool_group', { group: 'halluscribe' }, ALL_PERMISSIONS, {
        beforeMutate: () => undefined,
        conversationId: 'conv-a',
      }),
    ).rejects.toThrow(
      /unavailable because its MCP server is not configured or failed to connect; do not retry\. Answer from the workspace and the conversation instead\./,
    );

    expect(isLazyGroupActive('conv-a', 'halluscribe')).toBe(false);
    expect(modelFacingTools(registry, 'conv-a')).toEqual([]);
  });

  it('holds an ordinary MCP server behind its own group, and advertises one that asks to stay eager', () => {
    // The default flipped on 2026-11-14: a bridged server now waits behind
    // `load_tool_group` under a group named after it, so a conversation that
    // never touches it stops paying its schemas every turn. `eager: true` on the
    // server entry keeps the old behaviour for a server used every turn.
    expect(lazyGroupForServer('other-server')).toBe('other-server');
    expect(lazyGroupForServer('other-server', true)).toBeUndefined();

    const lazy = createTestToolRegistry();
    lazy.register(makeLoadToolGroupTool(lazyToolGroupTestState));
    bridge(lazy, 'quiet-server', OTHER_MCP_TOOLS);
    expect(modelFacingTools(lazy, 'conv-a')).not.toContain('fetch_page');
    expect(lazyGroupNames()).toContain('quiet-server');
    activateLazyGroup('conv-a', 'quiet-server');
    expect(modelFacingTools(lazy, 'conv-a')).toContain('fetch_page');
    expect(modelFacingTools(lazy, 'conv-b')).not.toContain('fetch_page');

    const eager = registryWithHalluscribe();
    for (const name of OTHER_MCP_TOOLS) {
      expect(modelFacingTools(eager, 'conv-a')).toContain(name);
    }
    activateLazyGroup('conv-a', 'halluscribe');
    for (const name of OTHER_MCP_TOOLS) {
      expect(modelFacingTools(eager, 'conv-a')).toContain(name);
    }
  });

  it('refuses an MCP server that claims a built-in group name, and gives it its own', () => {
    // A server configured as `files` used to merge into the native `files`
    // group. That group is advertised on every request, so the server's tools
    // arrived unasked in every conversation and disappeared again with the
    // native ones when it was hidden.
    expect(lazyGroupForServer('files')).toBe('mcp-files');
    expect(lazyGroupForServer('Files')).toBe('mcp-Files'); // matched case-insensitively
    expect(lazyGroupForServer('background')).toBe('mcp-background');
    expect(lazyGroupForServer('git')).toBe('mcp-git');
    expect(lazyGroupForServer('files', true)).toBeUndefined();
    // A name nothing else uses is returned untouched, exactly as before.
    expect(lazyGroupForServer('github')).toBe('github');

    const registry = createTestToolRegistry();
    registry.register(makeLoadToolGroupTool(lazyToolGroupTestState));
    recordNativeLazyTool('move_file'); // so the native `files` group has a member
    bridge(registry, 'files', OTHER_MCP_TOOLS);
    // Two separate groups, and the name the model is told is the one that works.
    expect(lazyGroupNames()).toEqual(expect.arrayContaining(['files', 'mcp-files']));
    expect(modelFacingTools(registry, 'conv-a')).not.toContain('fetch_page');
    // The native group being active (it is always advertised) does not reveal them.
    activateLazyGroup('conv-a', 'files');
    expect(modelFacingTools(registry, 'conv-a')).not.toContain('fetch_page');
    activateLazyGroup('conv-a', 'mcp-files');
    expect(modelFacingTools(registry, 'conv-a')).toContain('fetch_page');
    expect(modelFacingTools(registry, 'conv-b')).not.toContain('fetch_page');
  });

  it('registers the rare native and MCP groups with their tool families', () => {
    const registry = createTestToolRegistry();
    registry.register(makeLoadToolGroupTool(lazyToolGroupTestState));
    for (const name of [
      'desktop_capture',
      'view_image',
      'send_file',
      'render_html_to_image',
      'get_editor_context',
      'get_power_info',
      'remember',
      'read_notebook',
      'manage_jobs',
      'ask_user',
      'notify_user',
      'get_system_status',
    ]) {
      registry.register({
        definition: {
          type: 'function',
          function: { name, description: '', parameters: { type: 'object' } },
        },
        permission: 'read',
        handler: async () => 'ok',
      });
      recordNativeLazyTool(name);
    }
    bridge(registry, 'halluscribe', HALLUSCRIBE_TOOLS);

    expect(lazyGroupNames()).toEqual([
      'agents',
      'computer_use',
      'editor_ui',
      'halluscribe',
      'media',
      'memory',
      'notebook',
      'system',
    ]);
    expect([
      lazyGroupForTool('desktop_capture'),
      lazyGroupForTool('view_image'),
      lazyGroupForTool('send_file'),
      lazyGroupForTool('get_editor_context'),
      lazyGroupForTool('get_power_info'),
      lazyGroupForTool('remember'),
      lazyGroupForTool('recall'),
      lazyGroupForTool('list_memories'),
      lazyGroupForTool('forget'),
      lazyGroupForTool('read_notebook'),
      lazyGroupForTool('search_sessions'),
    ]).toEqual([
      'computer_use',
      'media',
      'media',
      'editor_ui',
      'system',
      'memory',
      'memory',
      'memory',
      'memory',
      'notebook',
      'halluscribe',
    ]);
    // 2026-12-01 (AGENT_HANDOFF_SIMPLIFY_PLAN.md decision 3, step D): job
    // scheduling is the only member left in `agents`. The two tools that used to
    // sit here are retired names, so they belong to no group at all.
    expect(lazyGroupForTool('manage_jobs')).toBe('agents');
    for (const name of ['ask_local_agent', 'list_delegation_targets']) {
      expect(lazyGroupForTool(name)).toBeUndefined();
    }
    for (const name of ['ask_agent', 'notify_user', 'message_chat', 'list_agent_targets']) {
      expect(lazyGroupForTool(name)).toBeUndefined();
    }
    expect(hiddenLazyToolNames('conv-a')).not.toContain('ask_agent');
    expect(hiddenLazyToolNames('conv-a')).not.toContain('notify_user');
    expect(hiddenLazyToolNames('conv-a')).toContain('manage_jobs');
    expect(lazyGroupForTool('ask_user')).toBeUndefined();
    expect(hiddenLazyToolNames('conv-a')).not.toContain('ask_user');
    expect(lazyGroupForTool('get_system_status')).toBe('system');
    expect(hiddenLazyToolNames('conv-a')).toContain('get_system_status');
    // `media` is lazy since 2026-10-29; `computer_use` stays a normal lazy
    // group. `render_html_to_image` joined `media` the same day, so a
    // conversation that never renders or reviews an image pays none of its
    // 3,905-char schema (it was ungrouped and always advertised).
    expect(lazyGroupForTool('render_html_to_image')).toBe('media');
    expect(lazyGroupForTool('export_document')).toBe('media');
    recordNativeLazyTool('export_document');
    expect(hiddenLazyToolNames('conv-a')).toContain('send_file');
    expect(hiddenLazyToolNames('conv-a')).toContain('render_html_to_image');
    expect(hiddenLazyToolNames('conv-a')).toContain('export_document');
    activateLazyGroup('conv-a', 'media');
    expect(hiddenLazyToolNames('conv-a')).not.toContain('send_file');
    expect(hiddenLazyToolNames('conv-a')).not.toContain('render_html_to_image');
    expect(hiddenLazyToolNames('conv-a')).not.toContain('export_document');
    deactivateLazyGroups('conv-a');
    const loader = registry
      .definitions(ALL_PERMISSIONS)
      .find((d) => d.function.name === 'load_tool_group');
    expect(loader?.function.parameters).toMatchObject({
      properties: { group: { enum: lazyGroupNames() } },
    });
    expect(loader?.function.parameters).toMatchObject({
      properties: { group: { enum: expect.arrayContaining(['memory', 'agents']) } },
    });
    expect(loader?.function.description).toContain(
      'memory: remember, recall, forget notes kept across conversations (remember)\n',
    );
    expect(loader?.function.description).toContain(
      'system: this PC: power, sleep/wake, status (get_power_info, get_system_status)',
    );
    // The media line carries searchable verbs and the exact registered names.
    expect(loader?.function.description).toMatch(
      /media: [^\n]*(upscale|render|video|image search)[^\n]*send files/,
    );
    expect(loader?.function.description).toContain('get_power_info');
    expect(loader?.function.description.split(/\s+/).length).toBeLessThanOrEqual(350);
    const staticDefinition = makeLoadToolGroupTool(lazyToolGroupTestState).definition;
    expect(staticDefinition.function.parameters).toMatchObject({
      properties: { group: { type: 'string' } },
    });
    expect(
      (staticDefinition.function.parameters.properties as Record<string, { enum?: unknown[] }>)
        .group.enum,
    ).toBeUndefined();
  });

  it('loads computer_use on a non-vision model', async () => {
    const registry = createTestToolRegistry();
    registry.register(makeLoadToolGroupTool(lazyToolGroupTestState));
    registry.register({
      definition: {
        type: 'function',
        function: { name: 'desktop_capture', description: '', parameters: { type: 'object' } },
      },
      permission: 'read',
      handler: async () => 'should not run',
    });
    const result = await registry.dispatch(
      'load_tool_group',
      { group: 'computer_use' },
      ALL_PERMISSIONS,
      {
        beforeMutate: () => undefined,
        conversationId: 'conv-a',
        modelName: 'qwen38-no-vision',
        isVisionModel: false,
      },
    );
    expect(result).toContain('enabled');
    expect(isLazyGroupActive('conv-a', 'computer_use')).toBe(true);
    expect(hiddenLazyToolNames('conv-a')).not.toContain('desktop_capture');
  });

  it('eagerly advertises a configured group without adding it to the active group map', () => {
    const registry = createTestToolRegistry();
    // `notebook`, not `memory`: memory joined the eager-by-default set on
    // 2026-11-23, so a test on it would pass even with the escape hatch broken.
    const notebookTools = ['read_notebook', 'edit_notebook_cell'];
    for (const name of notebookTools) {
      registry.register({
        definition: {
          type: 'function',
          function: { name, description: '', parameters: { type: 'object' } },
        },
        permission: 'read',
        handler: async () => 'ok',
      });
      recordNativeLazyTool(name);
    }
    const budget = new ToolBudget({ tools: notebookTools });
    const hidden = hiddenLazyToolNames('conv-a', new Set(), new Set(['notebook']));
    const advertised = budget.filterDefinitions(
      registry.definitions(ALL_PERMISSIONS).filter((d) => !hidden.has(d.function.name)),
    );
    expect(advertised.map((definition) => definition.function.name)).toEqual(notebookTools);
    expect(notebookTools.map((name) => lazyGroupForTool(name))).toEqual(['notebook', 'notebook']);
    expect(isLazyGroupActive('conv-a', 'notebook')).toBe(false);
    deactivateLazyGroups('conv-a');
    expect(isLazyGroupActive('conv-a', 'notebook')).toBe(false);
    expect(hiddenLazyToolNames('conv-a', new Set(), new Set(['notebook']))).toEqual(new Set());
  });

  // `memory` joined the eager-by-default set on 2026-11-23: it was 38 of the 51
  // group loads in the last 80 chats, each one a cold re-read of the chat.
  it('advertises the memory group on the first request, with no load round', () => {
    const registry = createTestToolRegistry();
    for (const name of ['remember', 'recall', 'list_memories', 'forget']) {
      registry.register({
        definition: {
          type: 'function',
          function: { name, description: '', parameters: { type: 'object' } },
        },
        permission: 'read',
        handler: async () => 'ok',
      });
      recordNativeLazyTool(name);
    }
    expect(hiddenLazyToolNames('fresh-conversation')).toEqual(new Set());
    expect(modelFacingTools(registry, 'fresh-conversation')).toEqual(
      expect.arrayContaining(['remember', 'recall', 'list_memories', 'forget']),
    );
  });

  /** Two members of a group that is neither native-eager nor configured eager. */
  function registerNotebook(registry: ToolRegistry): void {
    for (const name of ['read_notebook', 'edit_notebook_cell']) {
      registry.register({
        definition: {
          type: 'function',
          function: { name, description: '', parameters: { type: 'object' } },
        },
        permission: 'read',
        handler: async () => 'ok',
      });
      recordLazyGroupTool('notebook', name);
    }
  }

  it('keeps a loaded group out of the list while schemas_in_result is on', () => {
    const registry = createTestToolRegistry();
    registerNotebook(registry);
    setSchemasInResult('conv-a', true);
    activateLazyGroup('conv-a', 'notebook', { schemasInResult: true });
    expect(isLazyGroupActive('conv-a', 'notebook')).toBe(true);
    expect(hiddenLazyToolNames('conv-a')).toEqual(new Set(['edit_notebook_cell', 'read_notebook']));
    expect(resultSchemaToolNames('conv-a')).toEqual(
      new Set(['edit_notebook_cell', 'read_notebook']),
    );
    expect(modelFacingTools(registry, 'conv-a')).not.toContain('read_notebook');
  });

  // The owner turns `schemas_in_result` on mid-chat. A group this chat already
  // lists natively (loaded while the flag was off) must stay listed when the
  // model loads it again: moving it into the result-schema set would take away
  // tools the model has been calling, and this turn's catalog holds only
  // unlisted tools, so its schemas would come back as "not allowed in this chat".
  it('keeps a group already listed when it is loaded again under schemas_in_result', async () => {
    const registry = createTestToolRegistry();
    registry.register(makeLoadToolGroupTool(lazyToolGroupTestState));
    registerNotebook(registry);
    const first = await registry.dispatch(
      'load_tool_group',
      { group: 'notebook' },
      ALL_PERMISSIONS,
      {
        beforeMutate: () => undefined,
        conversationId: 'conv-a',
      },
    );
    expect(first).toContain('They are listed on the next step.');
    expect(isListedLazyGroup('conv-a', 'notebook')).toBe(true);
    expect(modelFacingTools(registry, 'conv-a')).toEqual(
      expect.arrayContaining(['read_notebook', 'edit_notebook_cell']),
    );
    // The flag turns on. The model, whose list still shows the tools, loads the group again.
    setSchemasInResult('conv-a', true);
    const second = await registry.dispatch(
      'load_tool_group',
      { group: 'notebook' },
      ALL_PERMISSIONS,
      {
        beforeMutate: () => undefined,
        conversationId: 'conv-a',
      },
    );
    // Nothing the model had is hidden, and nothing moved into the result-schema set.
    expect(hiddenLazyToolNames('conv-a')).toEqual(new Set());
    expect(resultSchemaToolNames('conv-a')).toEqual(new Set());
    expect(isListedLazyGroup('conv-a', 'notebook')).toBe(true);
    expect(modelFacingTools(registry, 'conv-a')).toEqual(
      expect.arrayContaining(['read_notebook', 'edit_notebook_cell']),
    );
    // Normal-mode text, with no line naming a tool the model can already call.
    expect(second).toBe(
      'notebook tools enabled for this conversation: edit_notebook_cell, read_notebook. ' +
        'They are listed on the next step.',
    );
    expect(second).not.toContain('Not allowed in this chat');
  });

  // The eager-by-default groups are never in the active-group map, so the
  // already-listed check cannot stop at activation: `memory` is in every chat's
  // list from the first request. (2026-11-23 bug hunt: the result the model read
  // printed an empty schema list and named all four memory tools as refused.)
  it('leaves an eager-by-default group listed when it is loaded under schemas_in_result', async () => {
    const registry = createTestToolRegistry();
    registry.register(makeLoadToolGroupTool(lazyToolGroupTestState));
    for (const name of ['remember', 'recall', 'list_memories', 'forget']) {
      registry.register({
        definition: {
          type: 'function',
          function: { name, description: '', parameters: { type: 'object' } },
        },
        permission: 'read',
        handler: async () => 'ok',
      });
      recordNativeLazyTool(name);
    }
    // What ModelTurn stores: the tools this request does NOT list. `memory` is
    // eager, so none of its members is in the catalog schemas are printed from.
    setTextCallCatalog('conv-a', [
      {
        type: 'function',
        function: { name: 'read_notebook', description: '', parameters: { type: 'object' } },
      },
    ]);
    setSchemasInResult('conv-a', true);
    const result = await registry.dispatch(
      'load_tool_group',
      { group: 'memory' },
      ALL_PERMISSIONS,
      {
        beforeMutate: () => undefined,
        conversationId: 'conv-a',
      },
    );
    expect(isListedLazyGroup('conv-a', 'memory')).toBe(true);
    expect(hiddenLazyToolNames('conv-a')).toEqual(new Set());
    expect(resultSchemaToolNames('conv-a')).toEqual(new Set());
    expect(result).toBe(
      'memory tools enabled for this conversation: forget, list_memories, recall, remember. ' +
        'They are listed on the next step.',
    );
    expect(result).not.toContain('Not allowed in this chat');
  });

  // A group the model config makes eager (`tool_groups.eager: [notebook]`) is
  // invisible to this module's own hidden-name set, so the turn's catalog of
  // unlisted tools is what proves its members are already in the list.
  it('treats a config-eager group as listed, from the turn catalog', async () => {
    const registry = createTestToolRegistry();
    registry.register(makeLoadToolGroupTool(lazyToolGroupTestState));
    registerNotebook(registry);
    setTextCallCatalog('conv-a', [
      {
        type: 'function',
        function: { name: 'some_other_tool', description: '', parameters: { type: 'object' } },
      },
    ]);
    setSchemasInResult('conv-a', true);
    expect(isListedLazyGroup('conv-a', 'notebook')).toBe(true);
    const result = await registry.dispatch(
      'load_tool_group',
      { group: 'notebook' },
      ALL_PERMISSIONS,
      {
        beforeMutate: () => undefined,
        conversationId: 'conv-a',
      },
    );
    expect(resultSchemaToolNames('conv-a')).toEqual(new Set());
    expect(result).toContain('They are listed on the next step.');
    expect(result).not.toContain('Not allowed in this chat');
  });

  it('promotes a result-schema group into the list when the flag goes off', () => {
    const registry = createTestToolRegistry();
    registerNotebook(registry);
    setSchemasInResult('conv-a', true);
    activateLazyGroup('conv-a', 'notebook', { schemasInResult: true });
    setSchemasInResult('conv-a', false);
    expect(isSchemasInResult('conv-a')).toBe(false);
    // The group stays active, so the tools join the list: one cold re-read.
    expect(isLazyGroupActive('conv-a', 'notebook')).toBe(true);
    expect(hiddenLazyToolNames('conv-a')).toEqual(new Set());
    expect(resultSchemaToolNames('conv-a')).toEqual(new Set());
    expect(modelFacingTools(registry, 'conv-a')).toEqual(
      expect.arrayContaining(['read_notebook', 'edit_notebook_cell']),
    );
  });

  it('deactivates a result-schema group when compaction forgets it', () => {
    registerNotebook(createTestToolRegistry());
    setSchemasInResult('conv-a', true);
    activateLazyGroup('conv-a', 'notebook', { schemasInResult: true });
    forgetResultSchemaGroups('conv-a');
    expect(isLazyGroupActive('conv-a', 'notebook')).toBe(false);
    expect(resultSchemaToolNames('conv-a')).toEqual(new Set());
  });

  it('clears the flag and the result-schema set with the conversation', () => {
    registerNotebook(createTestToolRegistry());
    setSchemasInResult('conv-a', true);
    activateLazyGroup('conv-a', 'notebook', { schemasInResult: true });
    deactivateLazyGroups('conv-a');
    expect(isSchemasInResult('conv-a')).toBe(false);
    expect(isLazyGroupActive('conv-a', 'notebook')).toBe(false);
    expect(resultSchemaToolNames('conv-a')).toEqual(new Set());
    // Hidden again as any unactivated group is: the set is empty, not stale.
    expect(hiddenLazyToolNames('conv-a')).toEqual(new Set(['edit_notebook_cell', 'read_notebook']));
  });

  it('appends the loaded schemas after the existing prefix, leaving it byte-identical', () => {
    const registry = registryWithHalluscribe();
    const before = modelFacingTools(registry, 'conv-a');
    activateLazyGroup('conv-a', 'halluscribe');
    const after = modelFacingTools(registry, 'conv-a');
    // Not merely a superset: the shared prefix must not move, or every request
    // after activation re-prefills tools the KV cache already held.
    expect(after.slice(0, before.length - OTHER_MCP_TOOLS.length)).toEqual(
      before.slice(0, before.length - OTHER_MCP_TOOLS.length),
    );
    expect(after).toHaveLength(before.length + HALLUSCRIBE_TOOLS.length);
  });

  // Overlap hiding for `desktop_actions` (plan phase 2, rev 2 §R7): a chat that
  // loaded or made the group eager does not get the old coordinate tools it
  // replaces — and only when the group exists, so an eager name with the key
  // off cannot strip the family with nothing in its place.
  it('hides the replaced coordinate tools when desktop_actions loads, and only then', () => {
    let registry = createTestToolRegistry();
    const oldNames = ['desktop_click', 'desktop_drag', 'desktop_scroll', 'desktop_press'];
    const newNames = [
      'desktop_left_click',
      'desktop_right_click',
      'desktop_middle_click',
      'desktop_double_click',
      'desktop_triple_click',
      'desktop_left_click_drag',
      'desktop_left_mouse_down',
      'desktop_left_mouse_up',
      'desktop_scroll_wheel',
      'desktop_key',
      'desktop_hold_key',
      'desktop_zoom',
      'desktop_cursor_position',
    ];
    const register = (names: string[]): void => {
      for (const name of names) {
        registry.register({
          definition: {
            type: 'function',
            function: { name, description: '', parameters: { type: 'object' } },
          },
          permission: 'read',
          handler: async () => 'ok',
        });
        recordNativeLazyTool(name);
      }
    };

    // Key off: no `desktop_actions` membership exists. An eager name for a group
    // that is not there hides nothing, and the old tools follow `computer_use`
    // alone — eager here, so they stay visible.
    register(oldNames);
    expect(lazyGroupForTool('desktop_click')).toBe('computer_use');
    const keyOff = hiddenLazyToolNames(
      'conv-a',
      new Set(),
      new Set(['computer_use', 'desktop_actions']),
    );
    for (const name of oldNames) expect(keyOff, name).not.toContain(name);

    // Key on: the same eager pair keeps the new tools visible, and the four
    // replaced tools are hidden — a chat never sees two tools for one action.
    resetLazyToolGroups();
    registry = createTestToolRegistry();
    register([...oldNames, ...newNames]);
    expect(lazyGroupForTool('desktop_left_click')).toBe('desktop_actions');
    const eagerBoth = hiddenLazyToolNames(
      'conv-a',
      new Set(),
      new Set(['computer_use', 'desktop_actions']),
    );
    for (const name of newNames) expect(eagerBoth, name).not.toContain(name);
    for (const name of oldNames) expect(eagerBoth, name).toContain(name);

    // A loaded group hides them the same way. `computer_use` active keeps the
    // old tools in play otherwise, so the hiding is the overlap's, not the
    // unactivated group's.
    activateLazyGroup('conv-a', 'computer_use');
    activateLazyGroup('conv-a', 'desktop_actions');
    const loaded = hiddenLazyToolNames('conv-a');
    for (const name of oldNames) expect(loaded, name).toContain(name);
    for (const name of newNames) expect(loaded, name).not.toContain(name);

    // `schemas_in_result` leaves the new tools out of the catalog (their
    // schemas ride the load result) without sparing the old ones.
    setSchemasInResult('conv-a', true);
    activateLazyGroup('conv-a', 'desktop_actions', { schemasInResult: true });
    const withSchemas = hiddenLazyToolNames('conv-a');
    for (const name of [...oldNames, ...newNames]) expect(withSchemas, name).toContain(name);

    // An explicit `tools:` allowlist still wins over the overlap.
    const allowlisted = hiddenLazyToolNames(
      'conv-a',
      new Set(['desktop_click']),
      new Set(['computer_use', 'desktop_actions']),
    );
    expect(allowlisted).not.toContain('desktop_click');
    expect(allowlisted).toContain('desktop_drag');
  });
});
