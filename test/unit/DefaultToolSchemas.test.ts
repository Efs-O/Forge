import { createTestToolRegistry } from '../support/testToolRegistry';
import { beforeEach, describe, expect, it } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import { parse as parseYaml } from 'yaml';
import type * as vscode from 'vscode';
import { ForgeConfigSchema } from '../../src/config/schema';
import type { ForgeConfig } from '../../src/config/types';
import { testConfig } from '../support/configFixture';
import type { IndexManager } from '../../src/search/IndexManager';
import { UserQuestionService } from '../../src/sidebar/UserQuestionService';
import { UserNotificationService } from '../../src/sidebar/UserNotificationService';
import { ToolBudget } from '../../src/tools/ToolBudget';
import { registerAllTools } from '../../src/tools/registerAllTools';
import { ToolRegistry } from '../../src/tools/ToolRegistry';
import { resolveToolPermissions } from '../../src/tools/PermissionResolver';
import {
  activateLazyGroup,
  hiddenLazyToolNames,
  resetLazyToolGroups,
} from '../support/stateStores';
import { holdSchemaPropertiesUntilTruncation } from '../../src/agent/truncationRecovery';
import type { ToolDefinition } from '../../src/llm/types';
import { exfilTaintTestStore, lazyToolGroupTestState } from '../support/stateStores';

/**
 * What a fresh config actually offers the model, pinned name by name.
 *
 * `docs/plans/STANDARD_TOOL_SHAPES_PLAN.md` cut the default list from 27 tools
 * to 21 by moving the search and listing tools into the `files` group and two
 * coordination tools into `agents`. Hidden tools are dropped from the request
 * (`src/sidebar/turn/turnToolDefinitions.ts`), so a name that quietly joins or leaves
 * this set changes what every conversation pays — and a model-facing text that
 * still points at a now-hidden tool is a round the model spends discovering
 * that. This file is the gate for the offer; `RetiredArgumentWording.test.ts` is
 * the gate for the texts.
 *
 * The pipeline is the real one: `registerAllTools` → `resolveToolPermissions` on
 * a config with no `permissions` block → `hiddenLazyToolNames` →
 * `ToolBudget.filterDefinitions` → `holdSchemaPropertiesUntilTruncation` with the
 * rule `src/sidebar/turn/ModelTurn.ts` passes. Descriptions are not snapshotted here;
 * `ToolSchemaBudget.test.ts` prices those.
 */

const HELD_UNTIL_TRUNCATION = [{ tool: 'write_file', property: 'mode' }] as const;

/** A fresh config: search configured, no `permissions` block, no eager groups. */
function freshConfig(): ForgeConfig {
  return testConfig({
    models: [
      { name: 'primary', gguf_path: '/primary.gguf' },
      { name: 'worker', gguf_path: '/worker.gguf' },
    ],
  });
}

function makeRegistry(config: ForgeConfig): ToolRegistry {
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
  registerAllTools(registry, {
    exfilTaint: exfilTaintTestStore,
    lazyToolGroups: lazyToolGroupTestState,
    workspaceState,
    secrets,
    searchConfig: { provider: 'tavily', secret_key_name: 'audit-key' },
    indexManager,
    questions: new UserQuestionService(),
    notifications: new UserNotificationService(),
    getConfig: () => config,
  });
  return registry;
}

/**
 * The tool list one round of a conversation would send. A fresh registry per
 * call: `resetLazyToolGroups` in `beforeEach` clears the membership that
 * `ToolRegistry.register` records, and an empty membership hides nothing, which
 * would make every "is this hidden" assertion pass for the wrong reason.
 */
function offeredDefinitions(
  config: ForgeConfig,
  conversationId: string,
  eagerGroups: readonly string[] = [],
  unlocked = false,
): ToolDefinition[] {
  const registry = makeRegistry(config);
  const permissions = resolveToolPermissions(config);
  const hidden = hiddenLazyToolNames(conversationId, new Set(), new Set(eagerGroups));
  const budget = new ToolBudget({});
  const advertised = registry
    .definitions(permissions)
    .filter(({ function: { name } }) => !hidden.has(name));
  return holdSchemaPropertiesUntilTruncation(
    budget.filterDefinitions(advertised),
    HELD_UNTIL_TRUNCATION,
    unlocked,
  );
}

function offeredNames(
  config: ForgeConfig,
  conversationId: string,
  eagerGroups: readonly string[] = [],
): string[] {
  return offeredDefinitions(config, conversationId, eagerGroups).map(
    (definition) => definition.function.name,
  );
}

function offeredDefinition(definitions: readonly ToolDefinition[], name: string): ToolDefinition {
  const definition = definitions.find((candidate) => candidate.function.name === name);
  if (!definition) throw new Error(`${name} is not in the offer`);
  return definition;
}

function propertiesOf(definitions: readonly ToolDefinition[], name: string): string[] {
  const parameters = offeredDefinition(definitions, name).function.parameters as {
    properties?: Record<string, unknown>;
  };
  return Object.keys(parameters.properties ?? {}).sort();
}

function requiredOf(definitions: readonly ToolDefinition[], name: string): string[] {
  const parameters = offeredDefinition(definitions, name).function.parameters as {
    required?: string[];
  };
  return [...(parameters.required ?? [])];
}

/**
 * The plan's first table, as of 2026-12-01
 * (`docs/plans/AGENT_HANDOFF_SIMPLIFY_PLAN.md` decision 3): `message_chat`,
 * `list_agent_targets` and `notify_user` joined the default offer, which made it
 * 24 names; merging the three background-job tools into `execution` on
 * 2026-12-01 brought it to 22. `grep_search`, `find_files` and `list_directory`
 * are deliberately absent: they load with a group. `execution` is present because
 * `background` is eager.
 * `manage_jobs` is absent — the one tool left in
 * `agents`. `ask_agent` and `set_checkin` are ungrouped too, but this config
 * has neither `agent_bus` nor `elapsed_time_note`, so their own predicates
 * hide them.
 */
const DEFAULT_TOOL_NAMES = [
  'ask_user',
  'code_intel',
  'delete_file',
  'edit_file',
  'execution',
  'forget',
  'list_agent_targets',
  'list_memories',
  'load_skill',
  'load_tool_group',
  'message_chat',
  'notify_user',
  'read_file',
  'read_tool_result',
  'recall',
  'remember',
  'shell',
  'update_plan',
  'wait',
  'web_fetch',
  'web_search',
  'write_file',
];

const FILES_GROUP_MEMBERS = [
  'move_file',
  'restore_file',
  'apply_line_edits',
  'list_directory',
  'find_files',
  'grep_search',
];

beforeEach(() => {
  resetLazyToolGroups();
});

describe('the default tool offer (STANDARD_TOOL_SHAPES_PLAN.md phase 1 task 7)', () => {
  it('offers exactly the 22 default names', () => {
    const names = offeredNames(freshConfig(), 'default-offer-fresh').sort();
    expect(names).toEqual(DEFAULT_TOOL_NAMES);
    expect(names).toHaveLength(22);
    for (const hidden of ['grep_search', 'find_files', 'list_directory', 'manage_jobs'])
      expect(names, `${hidden} must not be in the default offer`).not.toContain(hidden);
    expect(names).toContain('execution');
  });

  it('offers the five hand-off tools without a load round, on the fresh install shape', () => {
    // AGENT_HANDOFF_SIMPLIFY_PLAN.md acceptance: a fresh config with two
    // models, the bus on and `elapsed_time_note` present puts all five in the
    // first request, and `manage_jobs` is not there.
    const fresh: ForgeConfig = {
      ...freshConfig(),
      agent_bus: {
        enabled: true,
        claude_cli: 'claude',
        codex_cli: 'codex',
        copilot_cli: 'copilot',
        copilot_model: '',
        antigravity_cli: 'agy',
        antigravity_ide_store: 'antigravity',
      },
      elapsed_time_note: { after_minutes: 30 },
    };
    const names = offeredNames(fresh, 'handoff-default-offer');
    for (const name of [
      'ask_agent',
      'message_chat',
      'list_agent_targets',
      'notify_user',
      'set_checkin',
    ])
      expect(names, name).toContain(name);
    expect(names).not.toContain('manage_jobs');
  });

  it('offers set_checkin on the shipped starter config, with nothing added by the test', () => {
    // The other route to a fresh install is the file itself: AI_SETUP.md Step 2
    // says "Write the config from `config/starter/llama-cpp.yaml`". `set_checkin`
    // hides behind the `elapsed_time_note` block, so the block has to be in the
    // file for a real user to get the tool — reading the shipped YAML is what
    // pins that, and a commented-out line would drop this test.
    const template = ForgeConfigSchema.parse(
      parseYaml(
        fs.readFileSync(path.join(__dirname, '../../config/starter/llama-cpp.yaml'), 'utf8'),
      ),
    ) as ForgeConfig;
    expect(template.elapsed_time_note).toEqual({ after_minutes: 60 });
    expect(offeredNames(template, 'starter-offer')).toContain('set_checkin');
  });

  it('offers the reshaped tools with exactly their advertised properties and required list', () => {
    const windows = process.platform === 'win32';
    const offered = offeredDefinitions(freshConfig(), 'reshaped-shapes');
    const expected: Record<string, { properties: string[]; required: string[] }> = {
      read_file: { properties: ['file_path', 'limit', 'offset', 'pages'], required: ['file_path'] },
      // `mode` is held back until a call is cut off, so the offer has no mode.
      write_file: { properties: ['content', 'file_path'], required: ['file_path', 'content'] },
      edit_file: {
        properties: ['file_path', 'new_string', 'old_string', 'replace_all'],
        required: ['file_path', 'old_string', 'new_string'],
      },
      delete_file: { properties: ['path', 'recursive', 'to_trash'], required: ['path'] },
      shell: {
        properties: [
          'command',
          'cwd',
          'notify_on_exit',
          'run_in_background',
          'timeout',
          ...(windows ? ['shell'] : []),
        ].sort(),
        required: ['command'],
      },
      update_plan: { properties: ['explanation', 'plan'], required: ['plan'] },
      ask_user: { properties: ['questions'], required: ['questions'] },
    };
    for (const [name, shape] of Object.entries(expected)) {
      expect(propertiesOf(offered, name), `${name} properties`).toEqual(shape.properties);
      expect(requiredOf(offered, name), `${name} required`).toEqual(shape.required);
    }
  });

  it('declares every required name in its own properties', () => {
    const offered = offeredDefinitions(freshConfig(), 'required-declared');
    expect(offered.length).toBeGreaterThan(0);
    for (const definition of offered) {
      const parameters = definition.function.parameters as {
        properties?: Record<string, unknown>;
        required?: string[];
      };
      for (const key of parameters.required ?? []) {
        expect(
          parameters.properties ?? {},
          `${definition.function.name} requires "${key}", which is not declared`,
        ).toHaveProperty(key);
      }
    }
  });

  it('holds write_file.mode out of the offer and unlocks it after a truncation', () => {
    // The internal schema keeps it: the handler still accepts `mode`, and the
    // recovery calls replay through it.
    const internal = makeRegistry(freshConfig()).get('write_file');
    expect(
      (internal!.definition.function.parameters as { properties: Record<string, unknown> })
        .properties,
    ).toHaveProperty('mode');
    const offered = offeredDefinitions(freshConfig(), 'mode-held');
    expect(propertiesOf(offered, 'write_file')).not.toContain('mode');
    // The recovery round asks the same pipeline with the flag on, so it gets the
    // registry's own schema back rather than one already stripped of `mode`.
    const unlocked = offeredDefinitions(freshConfig(), 'mode-held', [], true);
    expect(propertiesOf(unlocked, 'write_file')).toContain('mode');
  });

  it('tells the model it never sets web_fetch https_only itself', () => {
    // A GLM quiz set the flag by hand. It is Forge's own guard for
    // remote-facing fetches (src/tools/contactWebTools.ts), so the description
    // has to say the model leaves it alone.
    const offered = offeredDefinitions(freshConfig(), 'https-only-flag');
    const parameters = offered.find((definition) => definition.function.name === 'web_fetch')!
      .function.parameters as { properties: { https_only: { description: string } } };
    expect(parameters.properties.https_only.description).toBe(
      'Never set it yourself: Forge sets it for remote-facing fetches. When true, a non-https URL is refused, and so is any redirect target that is not https.',
    );
  });

  it('says read_file limit is a line count, never an end line', () => {
    // A GLM quiz on 0.17.233 asked for lines 40-60 as offset: 40, limit: 60 and
    // got 40 lines instead of 21. The example spells out the arithmetic the
    // handler does (`end = offset + limit - 1`, src/tools/readFileTool.ts).
    const offered = offeredDefinitions(freshConfig(), 'limit-is-a-count');
    const parameters = offeredDefinition(offered, 'read_file').function.parameters as {
      properties: { limit: { description: string } };
    };
    expect(parameters.properties.limit.description).toBe(
      'Optional line count, not an end line: to read lines 40-60 send offset: 40, limit: 21.',
    );
  });

  it('offers all six files tools the round after load_tool_group "files"', () => {
    const conversationId = 'files-group-loaded';
    expect(offeredNames(freshConfig(), conversationId)).not.toContain('grep_search');
    const registry = makeRegistry(freshConfig());
    activateLazyGroup(conversationId, 'files');
    const names = offeredNames(freshConfig(), conversationId);
    for (const member of FILES_GROUP_MEMBERS)
      expect(names, `files member ${member}`).toContain(member);
    // Loading one group does not open the others.
    expect(names).not.toContain('git_read');
    expect(registry.names()).toContain('grep_search');
  });

  it('offers the files tools from the first round when tool_groups.eager names files', () => {
    const names = offeredNames(freshConfig(), 'files-eager-config', ['files']);
    for (const member of FILES_GROUP_MEMBERS) expect(names, member).toContain(member);
  });

  it('offers the board tools from the agents group this harness registers', () => {
    // 2026-12-01 (AGENT_HANDOFF_SIMPLIFY_PLAN.md decision 3, step D):
    // `ask_agent`, `message_chat`, `list_agent_targets`, `notify_user` and
    // `set_checkin` are advertised on every request, and `ask_local_agent` and
    // `list_delegation_targets` left the registry. The board tools are lazy
    // members of `agents`; `manage_jobs` still needs a wired job store, which
    // this harness does not build.
    const wired: ForgeConfig = {
      ...freshConfig(),
      agent_bus: {
        enabled: true,
        claude_cli: 'claude',
        codex_cli: 'codex',
        copilot_cli: 'copilot',
        copilot_model: '',
        antigravity_cli: 'agy',
        antigravity_ide_store: 'antigravity',
      },
    };
    const conversationId = 'agents-group-shape';
    const plain = offeredNames(wired, conversationId);
    expect(plain).toContain('message_chat');
    expect(plain).toContain('list_agent_targets');
    expect(plain).toContain('notify_user');
    const registry = makeRegistry(wired);
    activateLazyGroup(conversationId, 'agents');
    const offered = offeredNames(wired, conversationId);
    expect(offered).toContain('board_post');
    expect(offered).toContain('board_read');
    expect(offered).toHaveLength(plain.length + 2);
    expect(registry.names()).not.toContain('ask_local_agent');
    expect(registry.names()).not.toContain('list_delegation_targets');
  });
});
