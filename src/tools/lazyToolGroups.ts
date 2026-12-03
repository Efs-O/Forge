import type { ToolDefinition } from '../llm/types';

/**
 * Demand-loaded groups. Tools stay registered and dispatchable; this module
 * controls only which schemas are advertised in each conversation.
 */

/** MCP tools load on demand in a group named for their server unless `eager: true`; names colliding with built-in groups are prefixed with `mcp-`. */

/** Frequent conversational tools stay eager; rarer families load on demand to avoid repeating schema cost on every turn. Count use only while a tool is offered, and count shell workarounds as demand (`src/sessions/toolUsage.ts`). */
const NATIVE_GROUP_BY_TOOL: ReadonlyMap<string, string> = new Map([
  ...[
    'browser_open',
    'browser_close',
    'browser_navigate',
    'browser_tabs',
    'browser_click',
    'browser_drag',
    'browser_hover',
    'browser_inspect',
    'browser_press',
    'browser_screenshot',
    'browser_scroll',
    'browser_type',
    'desktop_capture',
    'desktop_windows',
    'desktop_focus_window',
    'desktop_move_mouse',
    'desktop_click',
    'desktop_drag',
    'desktop_scroll',
    'desktop_type',
    'desktop_press',
  ].map((name) => [name, 'computer_use'] as const),
  ...[
    'view_image',
    'view_video',
    'generate_image',
    'upscale_image',
    'image_search',
    'send_file',
    'render_html_to_image',
    'export_document',
    // The shipped render tools join the group with it: registered only while
    // `media.enabled` is true (docs/plans/MEDIA_SHIPPED_PLAN.md §1), and a
    // coding conversation that never renders should not pay their schemas.
    'generate_video',
    'generate_music',
  ].map((name) => [name, 'media'] as const),
  ...[
    'get_editor_context',
    'show_diff',
    'open_file',
    'open_url_in_browser',
    'show_notification',
    'copy_to_clipboard',
    'read_clipboard',
  ].map((name) => [name, 'editor_ui'] as const),
  ...['get_power_info', 'schedule_wake', 'sleep_computer'].map((name) => [name, 'system'] as const),
  ...['read_notebook', 'edit_notebook_cell'].map((name) => [name, 'notebook'] as const),
  // File discovery tools load on demand; projects can opt back in with `tool_groups.eager: [files]`.
  ...[
    'move_file',
    'apply_line_edits',
    'restore_file',
    'list_directory',
    'find_files',
    'grep_search',
  ].map((name) => [name, 'files'] as const),
  ...['git_read', 'stage', 'commit', 'branch'].map((name) => [name, 'git'] as const),
  ...['rename_symbol', 'apply_code_action', 'format_file', 'search_codebase'].map(
    (name) => [name, 'code_intel'] as const,
  ),
  ...['remember', 'recall', 'list_memories', 'forget'].map((name) => [name, 'memory'] as const),
  ...['execution', 'wait'].map((name) => [name, 'background'] as const),
  // Handoff tools are eager; job scheduling stays grouped because it is less common and has a large schema.
  ...['manage_jobs'].map((name) => [name, 'agents'] as const),
  ['get_system_status', 'system'],
]);

/**
 * Every built-in group name, lower-cased, so an MCP server cannot be given one.
 * Built from the map's own values: a group added here needs no second list.
 */
const NATIVE_GROUP_NAMES: ReadonlySet<string> = new Set(
  [...new Set(NATIVE_GROUP_BY_TOOL.values())].map((group) => group.toLowerCase()),
);

/** Tools actually registered or bridged in, per group. */
const membersByGroup = new Map<string, Set<string>>();
const activeByConversation = new Map<string, Set<string>>();
/**
 * Per-turn `tool_groups.schemas_in_result`: while it is on, the conversation's
 * tool list must not grow, so a group loaded in it is advertised by nothing but
 * the schemas in its own load result.
 */
const schemasInResultByConversation = new Set<string>();
/**
 * Groups loaded while that flag was on: active, and hidden from the `tools`
 * array because their schemas live only in a tool result. This set is what
 * keeps them hidden, and what promotes or deactivates them later.
 */
const resultSchemaGroupsByConversation = new Map<string, Set<string>>();
/**
 * The definitions this chat's text-form calls may be typed and admitted from,
 * set once per turn: `load_tool_group` prints schemas from it, so its result
 * names only tools this chat may actually call.
 */
const textCallCatalogByConversation = new Map<string, readonly ToolDefinition[]>();

/** Uses the configured server name as its lazy group, prefixing native-group collisions with `mcp-`; `undefined` means the server is eager. */
export function lazyGroupForServer(serverName: string, eager = false): string | undefined {
  if (eager) return undefined;
  return NATIVE_GROUP_NAMES.has(serverName.toLowerCase()) ? `mcp-${serverName}` : serverName;
}

export function lazyGroupForTool(toolName: string): string | undefined {
  return NATIVE_GROUP_BY_TOOL.get(toolName) ?? groupForMember(toolName);
}

function groupForMember(toolName: string): string | undefined {
  for (const [group, members] of membersByGroup) if (members.has(toolName)) return group;
  return undefined;
}

/** Records a native tool from the static membership map when it is registered. */
export function recordNativeLazyTool(toolName: string): void {
  const group = NATIVE_GROUP_BY_TOOL.get(toolName);
  if (group) recordLazyGroupTool(group, toolName);
}

/** Records one successfully bridged tool as a member of an MCP group. */
export function recordLazyGroupTool(group: string, toolName: string): void {
  const members = membersByGroup.get(group) ?? new Set<string>();
  members.add(toolName);
  membersByGroup.set(group, members);
}

export function lazyGroupNames(): string[] {
  return [...membersByGroup.keys()].filter((group) => isLazyGroupAvailable(group)).sort();
}

export function lazyGroupMembers(group: string): string[] {
  return [...(membersByGroup.get(group) ?? [])].sort();
}

export function isLazyGroupAvailable(group: string): boolean {
  return (membersByGroup.get(group)?.size ?? 0) > 0;
}

export function hasAvailableLazyGroup(): boolean {
  return lazyGroupNames().length > 0;
}

export function activateLazyGroup(
  conversationId: string,
  group: string,
  opts?: { schemasInResult?: boolean },
): void {
  const active = activeByConversation.get(conversationId) ?? new Set<string>();
  active.add(group);
  activeByConversation.set(conversationId, active);
  if (opts?.schemasInResult === true) {
    const groups = resultSchemaGroupsByConversation.get(conversationId) ?? new Set<string>();
    groups.add(group);
    resultSchemaGroupsByConversation.set(conversationId, groups);
  }
}

export function isLazyGroupActive(conversationId: string, group: string): boolean {
  return activeByConversation.get(conversationId)?.has(group) === true;
}

/**
 * A group whose tools this conversation's tool list already holds, so loading it
 * again must not move it into the result-schema set: that hides tools the model
 * has been calling, and this turn's text-call catalog holds only unlisted tools,
 * so every member would come back named "not allowed in this chat".
 *
 * Two views, each with what it can prove. The hidden-name set covers the groups
 * this module knows are always listed: eager by default, or activated while the
 * flag was off. The turn's own catalog is the authoritative list of what the
 * request does NOT hold, so it also covers a group made eager by
 * `tool_groups.eager` or named in `tools:` -- config this module cannot see.
 * An empty catalog means no turn has recorded one yet, so nothing is claimed.
 */
export function isListedLazyGroup(conversationId: string, group: string): boolean {
  const members = lazyGroupMembers(group);
  if (members.length === 0) return false;
  const hidden = hiddenLazyToolNames(conversationId);
  if (members.some((name) => !hidden.has(name))) return true;
  const catalog = textCallCatalog(conversationId);
  if (catalog.length === 0) return false;
  const unlisted = new Set(catalog.map((definition) => definition.function.name));
  return !members.some((name) => unlisted.has(name));
}

/** Clears loaded schemas when their conversation is cleared or deleted. */
export function deactivateLazyGroups(conversationId: string): void {
  activeByConversation.delete(conversationId);
  schemasInResultByConversation.delete(conversationId);
  resultSchemaGroupsByConversation.delete(conversationId);
  textCallCatalogByConversation.delete(conversationId);
}

/** Records this turn's `schemas_in_result`. Turning it off mid-chat promotes
 *  the groups it had hidden: they join the tool list, one cold re-read, which
 *  is today's cost for a group load. */
export function setSchemasInResult(conversationId: string, on: boolean): void {
  if (!on) {
    schemasInResultByConversation.delete(conversationId);
    promoteResultSchemaGroups(conversationId);
    return;
  }
  schemasInResultByConversation.add(conversationId);
}

export function isSchemasInResult(conversationId: string): boolean {
  return schemasInResultByConversation.has(conversationId);
}

/** Flag off mid-chat: the loaded groups stay active, so they appear in the tool
 *  list from the next request instead of only in an old tool result. */
export function promoteResultSchemaGroups(conversationId: string): void {
  resultSchemaGroupsByConversation.delete(conversationId);
}

/** Compaction summarises the schemas in the load results away, so the groups
 *  deactivate: the model loads one again and gets its schemas again. */
export function forgetResultSchemaGroups(conversationId: string): void {
  const groups = resultSchemaGroupsByConversation.get(conversationId);
  if (!groups) return;
  const active = activeByConversation.get(conversationId);
  for (const group of groups) active?.delete(group);
  resultSchemaGroupsByConversation.delete(conversationId);
}

/** Members of result-schema groups that this turn still keeps out of the list,
 *  so a request's tool set and its text-call set cannot disagree about them. */
export function resultSchemaToolNames(
  conversationId: string | undefined,
  eagerNames: ReadonlySet<string> = new Set(),
  eagerGroups: ReadonlySet<string> = new Set(),
): ReadonlySet<string> {
  const groups =
    conversationId === undefined ? undefined : resultSchemaGroupsByConversation.get(conversationId);
  if (groups === undefined || groups.size === 0) return new Set();
  const hidden = hiddenLazyToolNames(conversationId, eagerNames, eagerGroups);
  const names = new Set<string>();
  for (const group of groups) {
    for (const name of membersByGroup.get(group) ?? []) {
      if (hidden.has(name)) names.add(name);
    }
  }
  return names;
}

/** The definitions this chat's text-form calls are typed from and printed by. */
export function setTextCallCatalog(conversationId: string, defs: readonly ToolDefinition[]): void {
  textCallCatalogByConversation.set(conversationId, defs);
}

export function textCallCatalog(conversationId: string): readonly ToolDefinition[] {
  return textCallCatalogByConversation.get(conversationId) ?? [];
}

/** Hidden names omit explicitly allowlisted tools: config is an eager opt-in. */
export function hiddenLazyToolNames(
  conversationId: string | undefined,
  eagerNames: ReadonlySet<string> = new Set(),
  eagerGroups: ReadonlySet<string> = new Set(),
): ReadonlySet<string> {
  const hidden = new Set<string>();
  for (const [group, members] of membersByGroup) {
    // `background` and `memory` stay eager: `background` holds what a long turn
    // needs without a load round (including `execution`, which a turn
    // that backgrounded a command needs on the next round); `memory` joined on 2026-11-23, when it
    // was 38 of 51 group loads in 80 chats, each a cold re-read (`delete_file` is eager for
    // its own reason — it is ungrouped, and it is the alternative every rm /
    // Remove-Item refusal names). `files` left this list on 2026-11-28
    // (STANDARD_TOOL_SHAPES_PLAN.md phase 1 task 7): models already search and
    // list through the shell about 10 to 1, so a coding round that does need a
    // structured file tool pays one load round. `media` left this list on 2026-10-29; a
    // profile that renders or reviews images restores it with
    // `tool_groups.eager: [media]`.
    const eagerByDefault = group === 'background' || group === 'memory';
    if (
      eagerByDefault ||
      eagerGroups.has(group) ||
      (conversationId !== undefined &&
        isLazyGroupActive(conversationId, group) &&
        !resultSchemaGroupsByConversation.get(conversationId)?.has(group))
    )
      continue;
    for (const name of members) {
      if (!eagerNames.has(name)) hidden.add(name);
    }
  }
  return hidden;
}

/** Test seam: drops bridged/registered membership and every activation. */
export function resetLazyToolGroups(): void {
  membersByGroup.clear();
  activeByConversation.clear();
  schemasInResultByConversation.clear();
  resultSchemaGroupsByConversation.clear();
  textCallCatalogByConversation.clear();
}
