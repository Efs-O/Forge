import { createTestToolRegistry } from '../support/testToolRegistry';
import { afterEach, describe, expect, it } from 'vitest';
import * as path from 'node:path';
import * as vscode from 'vscode';
import type { ForgeConfig } from '../../src/config/types';
import type { IndexManager } from '../../src/search/IndexManager';
import { UserQuestionService } from '../../src/sidebar/UserQuestionService';
import { UserNotificationService } from '../../src/sidebar/UserNotificationService';
import { registerAllTools } from '../../src/tools/registerAllTools';
import { runInWorkFolder } from '../../src/util/workFolderScope';
import {
  ALL_TOOL_PERMISSIONS,
  ToolRegistry,
  type ToolPermission,
} from '../../src/tools/ToolRegistry';
import {
  activateLazyGroup,
  hiddenLazyToolNames,
  isLazyGroupAvailable,
  lazyGroupForTool,
  lazyGroupMembers,
  resetLazyToolGroups,
} from '../support/stateStores';
import { exfilTaintTestStore, lazyToolGroupTestState } from '../support/stateStores';
import { testConfig } from '../support/configFixture';

const ALL_PERMISSIONS = new Set(ALL_TOOL_PERMISSIONS);

const EXPECTED_NATIVE_NAMES = [
  'apply_code_action',
  'apply_line_edits',
  'ask_agent',
  'ask_user',
  'board_post',
  'board_read',
  'branch',
  'browser_click',
  'browser_close',
  'browser_drag',
  'browser_hover',
  'browser_inspect',
  'browser_navigate',
  'browser_open',
  'browser_press',
  'browser_screenshot',
  'browser_scroll',
  'browser_tabs',
  'browser_type',
  'code_intel',
  'commit',
  'copy_to_clipboard',
  'delete_file',
  'desktop_capture',
  'desktop_click',
  'desktop_drag',
  'desktop_focus_window',
  'desktop_move_mouse',
  'desktop_press',
  'desktop_scroll',
  'desktop_type',
  'desktop_windows',
  'edit_file',
  'edit_notebook_cell',
  'execution',
  'export_document',
  'find_files',
  'forget',
  'format_file',
  'generate_image',
  'get_editor_context',
  'get_power_info',
  'get_system_status',
  'git_read',
  'grep_search',
  'image_search',
  'list_agent_targets',
  'list_directory',
  'list_memories',
  // Skills: eager, and registered even when no skills exist, so the catalog in
  // the prompt has a tool behind it (`registerAllTools.ts`). Its own config block
  // decides whether it is advertised.
  'load_skill',
  'load_tool_group',
  'message_chat',
  'move_file',
  'notify_user',
  'open_file',
  'open_url_in_browser',
  'read_clipboard',
  'read_file',
  'read_notebook',
  'read_tool_result',
  'recall',
  'remember',
  'rename_symbol',
  'render_html_to_image',
  'restore_file',
  'schedule_wake',
  'search_codebase',
  'send_file',
  'set_checkin',
  'shell',
  'show_diff',
  'show_notification',
  'sleep_computer',
  'stage',
  'update_plan',
  'view_image',
  'view_video',
  'wait',
  'web_fetch',
  'web_search',
  'write_file',
];

const CORE_TOOL_NAMES = [
  'read_file',
  'edit_file',
  'write_file',
  'grep_search',
  'find_files',
  'list_directory',
  'shell',
  'execution',
  'update_plan',
  'read_tool_result',
  'ask_user',
  'message_chat',
  'web_fetch',
  'web_search',
  'load_tool_group',
];

// `ask_user` has one shape since 2026-11-28: `questions`, and every question
// carries its own `question`. The argument is required because the handler has
// nothing to ask without it — the old top-level `prompt` form that made it
// optional is refused (`AskUserRetiredShape.test.ts`).
it('advertises ask_user with questions as its only required argument', () => {
  const registry = makeRegistry();
  const ask = registry.get('ask_user');
  expect(ask?.definition.function.parameters.required ?? []).toEqual(['questions']);
});

function makeRegistry(
  options: {
    search?: boolean;
    /** The optional wiring is present: `getConfig` reaches `registerAllTools`. */
    wired?: boolean;
    /** Opt in to the Anthropic-shaped group: `permissions.desktop.anthropic_actions`. */
    anthropicDesktop?: boolean;
    /** With `anthropicDesktop`: leave `permissions.desktop.enabled` false — the opt-in key has no effect while the desktop permission is off. */
    desktopDisabled?: boolean;
    images?: boolean;
    agentBus?: boolean;
    /** Only meaningful with `images`: adds the optional `image_generation.upscale` block. */
    upscale?: boolean;
    /** A laptop: `remote_media.enabled`, and no `image_generation` block of its own. */
    remoteMedia?: boolean;
    relay?: string;
    extraRoots?: string[];
  } = {},
): ToolRegistry {
  const registry = createTestToolRegistry();
  const workspaceState = {
    get: () => undefined,
    update: async () => undefined,
  } as unknown as vscode.Memento;
  const secrets = { get: async () => undefined } as unknown as vscode.SecretStorage;
  const indexManager = {
    search: async () => [],
    searchWithStatus: async () => ({ status: 'ready' as const, hits: [] }),
    isEnabled: () => true,
  } as unknown as IndexManager;
  const config: ForgeConfig = testConfig({
    models: [
      { name: 'primary', gguf_path: '/primary.gguf' },
      { name: 'worker', gguf_path: '/worker.gguf' },
    ],
    ...(options.anthropicDesktop
      ? {
          permissions: {
            desktop: {
              enabled: !options.desktopDisabled,
              allow_vscode: false,
              anthropic_actions: true,
            },
          },
        }
      : {}),
    ...(options.extraRoots ? { extra_file_roots: options.extraRoots } : {}),
    ...(options.agentBus
      ? {
          agent_bus: {
            enabled: true,
            claude_cli: 'claude',
            codex_cli: 'codex',
            copilot_cli: 'copilot',
            copilot_model: '',
            antigravity_cli: 'agy',
            antigravity_ide_store: 'antigravity',
          },
        }
      : {}),
    ...(options.remoteMedia
      ? {
          remote_media: { enabled: true },
          groups: {
            'desktop-relay': {
              provider: 'openai-compatible',
              endpoint: options.relay ?? 'http://100.64.0.10:8797',
            },
          },
        }
      : {}),
    ...(options.images
      ? {
          image_generation: {
            output_dir: 'generated-images',
            backends: [
              { name: 'grok', provider: 'openai' as const, model: 'img', confirm_each: true },
            ],
            ...(options.upscale
              ? {
                  upscale: {
                    binary: '/models/sd-cli.exe',
                    model: '/models/ESRGAN/4x_foolhardy_Remacri.pth',
                    cuda_device: 0,
                    timeout_ms: 300_000,
                    min_free_vram_mb: 1_500,
                    max_input_edge_px: 2_048,
                  },
                }
              : {}),
          } as unknown as ForgeConfig['image_generation'],
        }
      : {}),
  });
  registerAllTools(registry, {
    exfilTaint: exfilTaintTestStore,
    lazyToolGroups: lazyToolGroupTestState,
    workspaceState,
    secrets,
    searchConfig: options.search ? { provider: 'tavily', secret_key_name: 'audit-key' } : undefined,
    indexManager,
    questions: new UserQuestionService(),
    notifications: new UserNotificationService(),
    getConfig: options.wired ? () => config : undefined,
  });
  return registry;
}

describe('registerAllTools canonical coordinator catalog', () => {
  it('refuses a registered write into the window folder even when its parent is an extra root', async () => {
    const windowRoot = path.resolve('window-project');
    const workFolder = path.resolve('chat-worktree');
    const workspace = vscode.workspace as unknown as {
      workspaceFolders: Array<{ uri: { fsPath: string } }>;
    };
    workspace.workspaceFolders.splice(0, Infinity, { uri: { fsPath: windowRoot } });
    const registry = makeRegistry({ wired: true, extraRoots: [path.dirname(windowRoot)] });
    const target = path.join(windowRoot, 'source.txt');
    const expected = `Error: This chat works in ${workFolder}; ${target} is in the window's folder, which belongs to another agent.`;
    try {
      await runInWorkFolder(workFolder, async () => {
        const write = registry.get('write_file');
        expect(write?.refuseBeforeApproval?.({ file_path: target, content: 'blocked' })).toBe(
          expected,
        );
        expect(
          write?.refuseBeforeApproval?.({
            file_path: path.join(workFolder, 'source.txt'),
            content: 'ok',
          }),
        ).toBeUndefined();
      });
      expect(
        registry
          .get('write_file')
          ?.refuseBeforeApproval?.({ file_path: target, content: 'same as before' }),
      ).toBeUndefined();
    } finally {
      workspace.workspaceFolders.splice(0);
    }
  });

  it('exposes the exact native catalog when all optional wiring is present', () => {
    const registry = makeRegistry({ search: true, wired: true });
    expect(registry.names().sort()).toEqual(EXPECTED_NATIVE_NAMES);
    for (const removed of ['run_terminal', 'run_workspace_task', 'list_workspace_tasks']) {
      expect(registry.names()).not.toContain(removed);
    }
    const edit = registry.get('edit_file')!.definition.function;
    expect(edit.parameters.required).toContain('file_path');
    expect(edit.parameters.properties).toHaveProperty('file_path');
    expect(edit.parameters.properties).not.toHaveProperty('filepath');
    // generate_image requires an image_generation config block.
    expect(
      registry
        .definitions(ALL_PERMISSIONS)
        .map((tool) => tool.function.name)
        .sort(),
    ).toEqual(
      EXPECTED_NATIVE_NAMES.filter(
        (name) =>
          // generate_image needs the absent image_generation block.
          name !== 'generate_image' &&
          // image_search needs the absent image_search provider.
          name !== 'image_search' &&
          // ask_agent needs the absent agent_bus block: a CLI agent is reachable
          // only through the bus or the bridge. `list_agent_targets` and
          // `message_chat` no longer hide behind it (AGENT_HANDOFF_SIMPLIFY_PLAN.md
          // A3/A4): this config has a second model, so the list has someone to
          // name, and in-window chat work needs no bus.
          name !== 'ask_agent' &&
          // board_post/board_read require agent_bus.enabled.
          name !== 'board_post' &&
          name !== 'board_read' &&
          // set_checkin needs the absent elapsed_time_note block.
          name !== 'set_checkin' &&
          // desktop_* drive Win32 input and capture; registered everywhere,
          // advertised on Windows only.
          (process.platform === 'win32' || !name.startsWith('desktop_')),
      ),
    );
  });

  it('advertises every core tool present in this worktree and groups optional tools', () => {
    const registry = makeRegistry({ search: true, wired: true });
    const names = registry.definitions(ALL_PERMISSIONS).map((tool) => tool.function.name);
    expect(names.filter((name) => CORE_TOOL_NAMES.includes(name)).sort()).toEqual(
      // Every core tool is advertised on this config now: `message_chat` used to
      // hide while `agent_bus.enabled` was off, and stopped doing so on
      // 2026-12-01 (AGENT_HANDOFF_SIMPLIFY_PLAN.md A3/A4).
      CORE_TOOL_NAMES.filter((name) => registry.names().includes(name)).sort(),
    );
    expect(CORE_TOOL_NAMES).toContain('shell');
    const groups: Record<string, string[]> = {
      files: ['move_file', 'apply_line_edits', 'restore_file'],
      git: ['git_read', 'stage', 'commit', 'branch'],
      code_intel: ['rename_symbol', 'apply_code_action', 'format_file', 'search_codebase'],
      memory: ['remember', 'recall', 'list_memories', 'forget'],
      background: ['execution', 'wait'],
      // 2026-12-01 (AGENT_HANDOFF_SIMPLIFY_PLAN.md decision 3, step D): `ask_agent`,
      // `list_agent_targets` and `notify_user` left this group and are advertised
      // on every request; `ask_local_agent` and `list_delegation_targets` left the
      // registry altogether. Jobs and the board are in the lazy `agents` group.
      agents: ['board_post', 'board_read', 'manage_jobs'],
    };
    for (const [group, members] of Object.entries(groups)) {
      for (const member of members) expect(lazyGroupForTool(member)).toBe(group);
    }
    expect(lazyGroupForTool('code_intel')).toBeUndefined();
    const conversationId = 'code-intel-default-advertisement';
    const hidden = hiddenLazyToolNames(conversationId);
    expect(hidden).not.toContain('code_intel');
    expect(
      registry
        .definitions(ALL_PERMISSIONS)
        .map((tool) => tool.function.name)
        .filter((name) => !hidden.has(name)),
    ).toContain('code_intel');
    expect(lazyGroupForTool('get_system_status')).toBe('system');
    // Eager, and stays so: `delete_file` is ungrouped and is the alternative
    // every rm / Remove-Item refusal names, so hiding it made the refusal point
    // at a tool the model could not see.
    expect(lazyGroupForTool('delete_file')).toBeUndefined();
    // `load_skill` is eager for the reason in `lazyToolGroups.ts`: its catalog is
    // already in the system prompt, so a skill the model can see but cannot open
    // would cost a `load_tool_group` round before any skill could be read.
    expect(lazyGroupForTool('load_skill')).toBeUndefined();
    // `git_read` left the eager set on 2026-10-29: 6 calls against 418 shell git
    // commands in the 53 sessions since 0.17.80, so advertising it bought
    // nothing. It loads with `load_tool_group: git`, and dispatches while hidden.
    expect(lazyGroupForTool('git_read')).toBe('git');
  });

  it('advertises generate_image once image_generation is configured', () => {
    const registry = makeRegistry({ wired: true, images: true });
    const names = registry.definitions(ALL_PERMISSIONS).map((tool) => tool.function.name);
    expect(names).toContain('generate_image');
  });

  // The tool budget rule (plan §4c): a config without `image_generation.upscale`
  // never sees the tool at all — not merely unadvertised, but unregistered, so
  // its schema costs no tokens and no cold re-prefill for that user.
  it('registers upscale_image only when image_generation.upscale is configured', () => {
    const without = makeRegistry({ wired: true, images: true });
    expect(without.names()).not.toContain('upscale_image');
    const withoutNames = without.names();
    const withBlock = makeRegistry({ wired: true, images: true, upscale: true });
    expect(withBlock.names()).toContain('upscale_image');
    // The block is the ONLY difference: adding it registers exactly one tool and
    // changes nothing else in the catalog.
    expect(withBlock.names().sort()).toEqual([...withoutNames, 'upscale_image'].sort());
    // And it belongs to the media group, so a config that has it costs nothing
    // extra to a coding conversation.
    expect(lazyGroupForTool('upscale_image')).toBe('media');
  });

  // The laptop case (docs/plans/LAPTOP_REMOTE_MEDIA_PLAN.md phase 2): the remote
  // variants take the two names the local ones would have, and the registry
  // refuses a duplicate name — so "which one is registered" is decided here, and
  // a laptop that renders nothing of its own must not end up with both.
  it('hands generate_image and upscale_image to the desktop only for a laptop that asked', () => {
    const laptop = makeRegistry({ wired: true, remoteMedia: true });
    expect(laptop.names()).toContain('generate_image');
    expect(laptop.names()).toContain('upscale_image');
    // Nothing is advertised until the desktop answers its capabilities, so a
    // laptop with its desktop asleep is not offered a tool that cannot run.
    expect(
      laptop
        .definitions(ALL_PERMISSIONS)
        .map((tool) => tool.function.name)
        .filter((name) => name === 'generate_image' || name === 'upscale_image'),
    ).toEqual([]);
    // A config that renders its own images keeps the local tools and gains
    // nothing: the same two names, one owner each.
    const both = makeRegistry({ wired: true, remoteMedia: true, images: true });
    expect(both.names()).toContain('generate_image');
    expect(both.names()).not.toContain('upscale_image');
    expect(
      both
        .definitions(ALL_PERMISSIONS)
        .map((tool) => tool.function.name)
        .filter((name) => name === 'generate_image'),
    ).toEqual(['generate_image']);
  });

  it('offers ask_agent and omits the retired ask and tell tools when the bus is enabled', () => {
    const registry = makeRegistry({ wired: true, agentBus: true });
    const conversationId = 'ask-agent-contract';
    activateLazyGroup(conversationId, 'agents');
    const hidden = hiddenLazyToolNames(conversationId);
    const names = registry
      .definitions(ALL_PERMISSIONS)
      .map((tool) => tool.function.name)
      .filter((name) => !hidden.has(name));
    expect(names).toContain('ask_agent');
  });

  it('lets search wiring control only its documented tools', () => {
    const names = makeRegistry().names();
    expect(names).not.toContain('web_search');
    expect(names).toHaveLength(52);
  });

  // send_file's only outbound step is api.telegram.org, so a profile with
  // net.fetch off must not see the tool at all -- otherwise the model calls it
  // and gets an unknown-tool error, the failure mode PermissionResolver exists
  // to prevent.
  it('advertises send_file only with the fetch permission', () => {
    const registry = makeRegistry({ wired: true });
    const withFetch = registry
      .definitions(new Set<ToolPermission>(['read', 'fetch']))
      .map((tool) => tool.function.name);
    const withoutFetch = registry
      .definitions(new Set<ToolPermission>(['read']))
      .map((tool) => tool.function.name);
    expect(withFetch).toContain('send_file');
    expect(withoutFetch).not.toContain('send_file');
  });

  // render_html_to_image is a render engine, not interactive browsing: it must
  // NOT require the 'browser' permission (that gate belongs to browser_* tools).
  // It writes a PNG and posts to api.telegram.org, so it needs fetch + write and
  // a profile with either off must not see it at all.
  it('advertises render_html_to_image on fetch+write, never on the browser permission', () => {
    const registry = makeRegistry({ wired: true });
    const namesFor = (permissions: ToolPermission[]) =>
      registry.definitions(new Set(permissions)).map((tool) => tool.function.name);
    expect(namesFor(['read', 'fetch', 'write'])).toContain('render_html_to_image');
    expect(namesFor(['read', 'fetch'])).not.toContain('render_html_to_image');
    expect(namesFor(['read', 'write'])).not.toContain('render_html_to_image');
    // The 'browser' permission is not what gates it: fetch+browser alone is not
    // enough, and fetch+write works without it.
    expect(namesFor(['read', 'fetch', 'browser'])).not.toContain('render_html_to_image');
    const tool = registry.get('render_html_to_image');
    expect(tool?.permission).toBe('fetch');
    expect(tool?.additionalPermissions).toEqual(['write']);
  });
});

describe('every tool that can reach the network is gated', () => {
  // docs/plans/EXFIL_GATES_PLAN.md acceptance 10: `web_fetch` used to need no
  // approval at all, which is how a chat could read `~/.ssh/id_ed25519` and then
  // send it out with nobody answering a card. This test walks the registry rather
  // than naming `web_fetch`, so a later phase that adds a network tool cannot
  // ship it ungated by forgetting to add a hook.
  const ungatedByChoice: Record<string, string> = {
    generate_image:
      'sends a prompt to a provider the owner configured and names in its own result, not to a host the model picked',
    upscale_image: 'runs on this machine\u2019s own GPU; nothing leaves it',
    render_html_to_image:
      'renders locally from a page Forge authored; the page it renders fetches through previewFetch.ts, which has its own host gate',
    send_file: 'hands a file to the user\u2019s own linked chat, not to a host the model chose',
  };

  it('every tool with permission fetch declares an approval hook, or records why it does not need one', () => {
    const registry = makeRegistry({
      search: true,
      wired: true,
      images: true,
      upscale: true,
      agentBus: true,
    });
    const fetchTools = registry
      .names()
      .filter((name) => registry.get(name)?.permission === 'fetch')
      .sort();
    expect(fetchTools).toContain('web_fetch');
    expect(registry.get('web_fetch')?.approval).toBeTypeOf('function');
    for (const name of fetchTools) {
      if (registry.get(name)?.approval) continue;
      expect(
        ungatedByChoice[name],
        `${name} has permission fetch, no approval hook, and no reason`,
      ).toBeDefined();
    }
    // An exception that outlives its tool is how a stale allowlist hides a real
    // gap, so the exceptions have to be tools that are actually registered.
    for (const name of Object.keys(ungatedByChoice)) {
      expect(fetchTools, `${name} is excused but no longer registered`).toContain(name);
    }
  });
});

describe('the opt-in desktop_actions group (permissions.desktop.anthropic_actions)', () => {
  const ANTHROPIC_R7 = [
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

  // The offer `load_tool_group` prints with the opt-in key off, pinned byte for
  // byte (plan R1 / AC 2 / AC 11): every available group with its purpose and
  // sorted members, and the same names as the `group` enum.
  const DEFAULT_GROUP_OFFER_ENUM = [
    'agents',
    'background',
    'code_intel',
    'computer_use',
    'editor_ui',
    'files',
    'git',
    'media',
    'memory',
    'notebook',
    'system',
  ];

  const DEFAULT_GROUP_OFFER_DESCRIPTION = [
    'Load a tool group; the result says how to call its tools. Available groups:',
    'agents: ask agents, jobs, notify the user, message chats, check in, and the agent board (board_post, board_read) (board_post, board_read)',
    'background: watch, stop or list a job, timed wait (execution, wait)',
    'code_intel: rename symbols, apply code actions, format files, semantic search (apply_code_action, format_file, rename_symbol, search_codebase)',
    'computer_use: drive a browser or the desktop (screenshots need vision) (browser_click, browser_close, browser_drag, browser_hover, browser_inspect, browser_navigate, browser_open, browser_press, browser_screenshot, browser_scroll, browser_tabs, browser_type, desktop_capture, desktop_click, desktop_drag, desktop_focus_window, desktop_move_mouse, desktop_press, desktop_scroll, desktop_type, desktop_windows)',
    "editor_ui: the user's open editor, selection, clipboard, diffs (copy_to_clipboard, get_editor_context, open_file, open_url_in_browser, read_clipboard, show_diff, show_notification)",
    'files: search contents with grep_search(query, include, output), find files with find_files(pattern), list a folder, move/rename, line edits, restore from commit (apply_line_edits, find_files, grep_search, list_directory, move_file, restore_file)',
    'git: git status, log, diff, blame, show, plus stage, commit, branch (the shell runs git too) (branch, commit, git_read, stage)',
    'media: view images (including a picture of a page, chart or scene you rendered, to check your own visual work), generate and upscale images, reverse image search, generate videos and music, inspect video stills, render HTML to a PNG or preview (headless, opens no browser window), export documents, send files (export_document, generate_image, image_search, render_html_to_image, send_file, view_image, view_video)',
    'memory: remember, recall, forget notes kept across conversations (forget, list_memories, recall, remember)',
    'notebook: Jupyter notebook cells (edit_notebook_cell, read_notebook)',
    'system: this PC: power, sleep/wake, status (get_power_info, get_system_status, schedule_wake, sleep_computer)',
  ].join('\n');

  // The one line the key adds, sorted between `computer_use` and `editor_ui`.
  const DESKTOP_ACTIONS_LINE =
    'desktop_actions: one tool per Anthropic computer-use action on Windows: clicks and click-drag with modifiers, ' +
    'mouse down/up, wheel scroll, key and hold-key chords, region zoom, cursor position; ' +
    'desktop_capture, desktop_focus_window, desktop_type and desktop_move_mouse stay in computer_use ' +
    '(desktop_cursor_position, desktop_double_click, desktop_hold_key, desktop_key, desktop_left_click, ' +
    'desktop_left_click_drag, desktop_left_mouse_down, desktop_left_mouse_up, desktop_middle_click, ' +
    'desktop_right_click, desktop_scroll_wheel, desktop_triple_click, desktop_zoom)';

  /** The offer `load_tool_group` prints: the group list in its description and the same names in its `group` enum. */
  function loadToolGroupOffer(registry: ToolRegistry): { description: string; enum: string[] } {
    const def = registry.get('load_tool_group')?.describe?.();
    if (!def) throw new Error('load_tool_group has no runtime description');
    const params = def.function.parameters as { properties: { group: { enum?: string[] } } };
    return { description: def.function.description, enum: params.properties.group.enum ?? [] };
  }

  afterEach(() => resetLazyToolGroups());

  it('registers none of them when the key is off or absent', () => {
    const registry = makeRegistry({ wired: true });
    expect(registry.names().filter((name) => ANTHROPIC_R7.includes(name))).toEqual([]);
    expect(isLazyGroupAvailable('desktop_actions')).toBe(false);
  });

  it('registers none of them when the opt-in key is on but the desktop permission is off', () => {
    // Plan R1: the key has no effect while `permissions.desktop.enabled` is
    // false — that permission gates the whole family, registration included.
    const registry = makeRegistry({ wired: true, anthropicDesktop: true, desktopDisabled: true });
    expect(registry.names().filter((name) => ANTHROPIC_R7.includes(name))).toEqual([]);
    expect(isLazyGroupAvailable('desktop_actions')).toBe(false);
    // The classic desktop family is registered regardless: the permission gates
    // advertisement and dispatch, not registration.
    expect(registry.names()).toContain('desktop_capture');
  });

  it('lists exactly the R7 tools when the key is on', () => {
    // `search` keeps `web_search` in the catalog, so the list equals the
    // untouched native names plus exactly the R7 tools.
    const registry = makeRegistry({ wired: true, search: true, anthropicDesktop: true });
    expect(registry.names().sort()).toEqual([...EXPECTED_NATIVE_NAMES, ...ANTHROPIC_R7].sort());
    expect(lazyGroupMembers('desktop_actions').sort()).toEqual([...ANTHROPIC_R7].sort());
    expect(isLazyGroupAvailable('desktop_actions')).toBe(true);
    for (const name of ANTHROPIC_R7) {
      expect(registry.get(name)?.permission).toBe('desktop');
    }
  });

  it('pins the load_tool_group description and enum with the key off', () => {
    const offer = loadToolGroupOffer(makeRegistry({ wired: true }));
    expect(offer.enum).toEqual(DEFAULT_GROUP_OFFER_ENUM);
    expect(offer.description).toBe(DEFAULT_GROUP_OFFER_DESCRIPTION);
    expect(offer.description).not.toContain('desktop_actions');
  });

  it('keeps that offer byte-identical when the key is on but desktop is disabled', () => {
    // Plan R1: the opt-in key has no effect while `permissions.desktop.enabled`
    // is false — the offer must not gain the group or lose anything else.
    const off = loadToolGroupOffer(makeRegistry({ wired: true }));
    const disabled = loadToolGroupOffer(
      makeRegistry({ wired: true, anthropicDesktop: true, desktopDisabled: true }),
    );
    expect(disabled).toEqual(off);
    expect(disabled.enum).not.toContain('desktop_actions');
    expect(disabled.description).not.toContain('desktop_actions');
  });

  it('advertises desktop_actions in the offer when the key is on and desktop is enabled', () => {
    const offer = loadToolGroupOffer(makeRegistry({ wired: true, anthropicDesktop: true }));
    expect(offer.enum).toEqual([
      'agents',
      'background',
      'code_intel',
      'computer_use',
      'desktop_actions',
      'editor_ui',
      'files',
      'git',
      'media',
      'memory',
      'notebook',
      'system',
    ]);
    // Exactly one line added to the key-off offer: the group's own purpose and
    // sorted member list, in its sorted position. Every other line is untouched.
    expect(offer.description.split('\n')).toEqual(
      DEFAULT_GROUP_OFFER_DESCRIPTION.split('\n').flatMap((line) =>
        line.startsWith('computer_use: ') ? [line, DESKTOP_ACTIONS_LINE] : [line],
      ),
    );
  });
});
