import { createTestToolRegistry } from '../support/testToolRegistry';
import { lazyToolGroupTestState } from '../support/stateStores';
import { beforeEach, describe, expect, it } from 'vitest';
import {
  isLazyGroupActive,
  recordLazyGroupTool,
  recordNativeLazyTool,
  resetLazyToolGroups,
} from '../support/stateStores';
import { mcpToolToRegisteredTool } from '../../src/tools/mcpBridge';
import { forgeMcpToolName } from '../../src/tools/mcpProviderContract';
import { makeLoadToolGroupTool } from '../../src/tools/toolGroupTools';
import { ToolRegistry, type ToolPermission } from '../../src/tools/ToolRegistry';

const ALL_PERMISSIONS = new Set<ToolPermission>(['read']);

describe('load_tool_group description', () => {
  beforeEach(() => resetLazyToolGroups());

  it('names the members of a native purpose group and keeps the MCP form', () => {
    const registry = createTestToolRegistry();
    registry.register(makeLoadToolGroupTool(lazyToolGroupTestState));
    for (const name of ['format_file', 'apply_code_action']) {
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
    for (const name of ['fetch_page', 'list_repos']) {
      registry.register(
        mcpToolToRegisteredTool(
          'sample-mcp',
          forgeMcpToolName(name),
          { name, inputSchema: { type: 'object' } },
          async () => ({ content: [{ type: 'text', text: 'ok' }] }),
        ),
      );
      recordLazyGroupTool('sample_mcp', name);
    }

    expect(registry.get('load_tool_group')?.describe?.().function.description).toBe(
      'Load a tool group; the result says how to call its tools. Available groups:\n' +
        'code_intel: rename symbols, apply code actions, format files, semantic search (apply_code_action, format_file)\n' +
        'sample_mcp: fetch_page, list_repos',
    );
  });

  it('names the argument shapes of the two search tools a model writes blind', () => {
    // A GLM tool quiz tried to write a grep_search call before loading `files`
    // and had no argument names to write it with. A member's own schema only
    // arrives once the group is loaded, so the group line is the one place a
    // call can be written from, and it has to carry the names.
    const registry = createTestToolRegistry();
    registry.register(makeLoadToolGroupTool(lazyToolGroupTestState));
    for (const name of ['grep_search', 'find_files']) {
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
    const line = (registry.get('load_tool_group')?.describe?.().function.description ?? '')
      .split('\n')
      .find((entry) => entry.startsWith('files:'));
    expect(line).toBe(
      'files: search contents with grep_search(query, include, output), find files with ' +
        'find_files(pattern), list a folder, move/rename, line edits, restore from commit ' +
        '(find_files, grep_search)',
    );
  });

  it('lists sorted members in every registered purpose group', async () => {
    const registry = createTestToolRegistry();
    registry.register(makeLoadToolGroupTool(lazyToolGroupTestState));
    for (const name of ['restore_file', 'move_file']) {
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
    const description = registry.get('load_tool_group')?.describe?.().function.description;
    expect(description).toContain(
      'files: search contents with grep_search(query, include, output), find files with find_files(pattern), list a folder, move/rename, line edits, restore from commit (move_file, restore_file)',
    );

    const result = await registry.dispatch('load_tool_group', { group: 'files' }, ALL_PERMISSIONS, {
      beforeMutate: () => undefined,
      conversationId: 'conv-a',
    });
    expect(result).toBe(
      'files tools enabled for this conversation: move_file, restore_file. ' +
        'They are listed on the next step.',
    );
  });

  it('includes names alongside purposes for multiple native groups', () => {
    const registry = createTestToolRegistry();
    registry.register(makeLoadToolGroupTool(lazyToolGroupTestState));
    for (const name of ['move_file', 'commit', 'wait', 'recall', 'view_image', 'read_notebook']) {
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
    const lines = (registry.get('load_tool_group')?.describe?.().function.description ?? '')
      .split('\n')
      .slice(1);
    expect(lines).toHaveLength(6);
    for (const line of lines) expect(line).toMatch(/^[a-z_]+: [^;]+$/);
    expect(lines).toContain(
      'files: search contents with grep_search(query, include, output), find files with find_files(pattern), list a folder, move/rename, line edits, restore from commit (move_file)',
    );
    expect(lines).toContain('notebook: Jupyter notebook cells (read_notebook)');
  });
});

describe('load_tool_group load reply', () => {
  beforeEach(() => resetLazyToolGroups());

  // Build a registry the way registerAllTools does: the members are real
  // registered tools, and `isAdvertised` is the same lambda it passes, so the
  // reply reflects each tool's own `advertise` predicate.
  function mediaRig(members: { name: string; advertise?: () => boolean }[]) {
    const registry = createTestToolRegistry();
    for (const { name, advertise } of members) {
      registry.register({
        definition: {
          type: 'function',
          function: { name, description: '', parameters: { type: 'object' } },
        },
        permission: 'read',
        ...(advertise ? { advertise } : {}),
        handler: async () => 'ok',
      });
      recordNativeLazyTool(name);
    }
    const isAdvertised = (name: string) => {
      const tool = registry.get(name);
      return tool !== undefined && (tool.advertise === undefined || tool.advertise());
    };
    registry.register(makeLoadToolGroupTool(lazyToolGroupTestState, isAdvertised));
    return registry;
  }

  const CTX = { beforeMutate: () => undefined, conversationId: 'conv-load' };

  it('keeps the old reply byte-for-byte when every member is advertised', async () => {
    const registry = mediaRig([{ name: 'view_image' }, { name: 'image_search' }]);
    const result = await registry.dispatch(
      'load_tool_group',
      { group: 'media' },
      ALL_PERMISSIONS,
      CTX,
    );
    expect(result).toBe(
      'media tools enabled for this conversation: image_search, view_image. ' +
        'They are listed on the next step.',
    );
  });

  it('names members that are not set up in this window separately', async () => {
    const registry = mediaRig([
      { name: 'view_image' },
      { name: 'image_search', advertise: () => false },
    ]);
    const result = await registry.dispatch(
      'load_tool_group',
      { group: 'media' },
      ALL_PERMISSIONS,
      CTX,
    );
    expect(result).toBe(
      'media tools enabled for this conversation: view_image. They are listed on the next step. ' +
        'Not set up in this window, so not listed: image_search.',
    );
  });

  it('refuses and activates nothing when no member is advertised', async () => {
    const registry = mediaRig([{ name: 'image_search', advertise: () => false }]);
    const error = await registry
      .dispatch('load_tool_group', { group: 'media' }, ALL_PERMISSIONS, CTX)
      .then(() => undefined)
      .catch((e: unknown) => e as Error);
    expect(error?.message).toBe(
      'load_tool_group: group "media" is unavailable because none of its tools is set up in ' +
        'this window; do not retry. Answer from the workspace and the conversation instead.',
    );
    expect(isLazyGroupActive('conv-load', 'media')).toBe(false);
  });
});
