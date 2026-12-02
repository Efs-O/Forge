import type { ToolBudget } from '../../tools/ToolBudget';
import type { ToolPermission, ToolRegistry } from '../../tools/ToolRegistry';
import { hiddenLazyToolNames, lazyGroupForTool, lazyGroupNames } from '../../tools/lazyToolGroups';

/** Known tool names from saved conversations and the consolidated tools that replace them. */
export const RETIRED_TOOLS: Readonly<
  Record<string, { readonly tool: string; readonly note: string }>
> = {
  exec_command: { tool: 'shell', note: 'one command line in "command"' },
  append_file: { tool: 'write_file', note: 'mode: "append"' },
  create_directory: {
    tool: 'write_file',
    note: 'parents come with any write; shell mkdir for a bare folder',
  },
  run_terminal: { tool: 'shell', note: 'one command line in "command"' },
  query_powershell: { tool: 'shell', note: 'one command line in "command"' },
  run_tests: { tool: 'shell', note: 'one command line in "command"' },
  run_build: { tool: 'shell', note: 'one command line in "command"' },
  git_status: { tool: 'git_read', note: 'operation="status"' },
  git_log: { tool: 'git_read', note: 'operation="log"' },
  git_diff: { tool: 'git_read', note: 'operation="diff"' },
  git_blame: { tool: 'git_read', note: 'operation="blame"' },
  git_show: { tool: 'git_read', note: 'operation="show"' },
  get_code_actions: { tool: 'code_intel', note: 'operation="code_actions"' },
  get_diagnostics: { tool: 'code_intel', note: 'operation="diagnostics"' },
  get_document_symbols: { tool: 'code_intel', note: 'operation="document_symbols"' },
  get_workspace_symbols: { tool: 'code_intel', note: 'operation="workspace_symbols"' },
  get_hover: { tool: 'code_intel', note: 'operation="hover"' },
  go_to_definition: { tool: 'code_intel', note: 'operation="definition"' },
  find_references: { tool: 'code_intel', note: 'operation="references"' },
  find_implementations: { tool: 'code_intel', note: 'operation="implementations"' },
  // The two active-editor writers, retired 2026-11-13 (19 and 13 calls in the whole
  // archive, all of them harness probes). A model that still reaches for one is
  // sent to the tool that names the file it writes.
  replace_selection: { tool: 'edit_file', note: 'file_path and old_string/new_string' },
  insert_code: { tool: 'edit_file', note: 'file_path and old_string/new_string' },
  // The two delegation tools, retired 2026-12-01 (AGENT_HANDOFF_SIMPLIFY_PLAN.md D).
  // One chat can hand work to a model with `message_chat action:"new"` and to a CLI
  // agent with `ask_agent`; `list_agent_targets` names both, so a chat that reaches
  // for either of the old names gets the call that lists everyone instead of an
  // unknown-tool answer.
  ask_local_agent: { tool: 'message_chat', note: 'action: "new" with "model"' },
  list_delegation_targets: {
    tool: 'list_agent_targets',
    note: 'every model and agent in one list',
  },
  // The three tab tools, merged into `browser_tabs` on 2026-12-01
  // (AGENT_HANDOFF_SIMPLIFY_PLAN.md G): one tool per thing you do to the tabs, and
  // the action names which. A chat that still writes the old name gets the call
  // that does it, with the action spelled out.
  browser_select_tab: { tool: 'browser_tabs', note: 'action: "select"' },
  browser_new_tab: { tool: 'browser_tabs', note: 'action: "new"' },
  browser_close_tab: { tool: 'browser_tabs', note: 'action: "close"' },
  // The two branch tools, merged into `branch` on 2026-12-01
  // (AGENT_HANDOFF_SIMPLIFY_PLAN.md G). A saved approval rule for
  // `tool:create_branch` or `tool:switch_branch` matches nothing after this: the
  // widened key is `tool:branch`, and the owner allows that once.
  create_branch: { tool: 'branch', note: 'action: "create"' },
  switch_branch: { tool: 'branch', note: 'action: "switch"' },
  // The three background-job tools, merged into `execution` on 2026-12-01
  // (AGENT_HANDOFF_SIMPLIFY_PLAN.md G). `monitor_execution` is the name saved
  // sessions and other agents still use most, so its note has to name the action
  // and not just the tool.
  list_executions: { tool: 'execution', note: 'action: "list"' },
  monitor_execution: { tool: 'execution', note: 'action: "watch"' },
  stop_execution: { tool: 'execution', note: 'action: "stop"' },
};

/**
 * Whether this request already lists `name`, so a "load the group first" hint
 * would be a false instruction. `isLazyGroupActive` cannot answer this: it
 * records only explicit loads, so an eager group (`background`, `memory`) reads
 * as unloaded and the model spends a round loading what it already holds.
 * `hiddenLazyToolNames` is the predicate the request builder itself uses
 * (`turnToolDefinitions.ts:52`), and `eligible` adds the permission,
 * availability and budget cuts this round already applied.
 */
function advertisedInRequest(
  name: string,
  eligible: readonly { readonly function: { readonly name: string } }[],
  conversationId: string | undefined,
): boolean {
  return (
    eligible.some((definition) => definition.function.name === name) &&
    !hiddenLazyToolNames(conversationId).has(name)
  );
}

export function retiredToolResult(
  name: string,
  maxChars: number,
  context: {
    registry: ToolRegistry;
    allowed: Set<ToolPermission>;
    budget: ToolBudget | undefined;
    convId: string | undefined;
    unavailableTools: ReadonlyMap<string, string> | undefined;
  },
): string | undefined {
  const retired = Object.hasOwn(RETIRED_TOOLS, name) ? RETIRED_TOOLS[name] : undefined;
  if (!retired) return undefined;

  const result = `Error: unknown tool "${name}"`;
  const definitions = context.registry
    .definitions(context.allowed)
    .filter((definition) => !context.unavailableTools?.has(definition.function.name));
  const eligible = context.budget?.filterDefinitions(definitions) ?? definitions;
  const group = lazyGroupForTool(retired.tool);
  const canLoadGroup =
    group !== undefined &&
    !advertisedInRequest(retired.tool, eligible, context.convId) &&
    context.convId !== undefined &&
    lazyGroupNames().includes(group) &&
    eligible.some((definition) => definition.function.name === 'load_tool_group');
  const groupHint = canLoadGroup
    ? `; group "${group}" is unloaded; call load_tool_group with "${group}"`
    : '';
  const withHint = `${result}; it was replaced by "${retired.tool}" (${retired.note})${groupHint}.`;
  return withHint.length <= maxChars ? withHint : result;
}

const UNKNOWN_TOOL_HINT_MAX_CHARS = 200;
const UNKNOWN_TOOL_HINT_MIN_PREFIX_CHARS = 5;

/**
 * The tool named by the first word of a name that is not a tool (`shell_file`).
 *
 * The prefix rule below stays silent here: no live tool starts with the whole
 * name the model typed, so it has nothing to compare against and the row comes
 * back bare. Measured 2026-11-16: one such call, answered with no suggestion at
 * all. Only the first underscore-separated word counts, and only when it is
 * exactly one live tool's name — `file` on its own matches a dozen tools, and a
 * guess that wide is one the model should not follow.
 */
function firstWordToolName(
  eligible: readonly { readonly function: { readonly name: string } }[],
  name: string,
): string | undefined {
  const word = name.split('_')[0];
  if (!word || word.length < UNKNOWN_TOOL_HINT_MIN_PREFIX_CHARS) return undefined;
  const hits = eligible.filter((definition) => definition.function.name === word);
  return hits.length === 1 ? hits[0]?.function.name : undefined;
}

/**
 * What the model is told when it calls a tool that is not there.
 *
 * Kept beside `retiredToolResult` because both answer the same question — "this
 * name is not a tool you can call, so what should the model do instead?" — and a
 * model that gets a bare `unknown tool` goes hunting for a workaround. When
 * exactly one live tool starts with the name it typed, that is the answer; when
 * the tool sits behind an unloaded group, the row has to say how to get it, or
 * the model retries the same blind call.
 */
export function unknownToolResult(
  name: string,
  registry: ToolRegistry,
  allowed: Set<ToolPermission>,
  budget: ToolBudget | undefined,
  convId: string | undefined,
  unavailableTools: ReadonlyMap<string, string> | undefined,
): string {
  const result = `Error: unknown tool "${name}"`;
  const retired = retiredToolResult(name, UNKNOWN_TOOL_HINT_MAX_CHARS, {
    registry,
    allowed,
    budget,
    convId,
    unavailableTools,
  });
  if (retired) return retired;
  if (name.length < UNKNOWN_TOOL_HINT_MIN_PREFIX_CHARS) return result;

  const definitions = registry
    .definitions(allowed)
    .filter((definition) => !unavailableTools?.has(definition.function.name));
  const eligible = budget?.filterDefinitions(definitions) ?? definitions;
  const matches = eligible.filter(
    (definition) => definition.function.name !== name && definition.function.name.startsWith(name),
  );
  const candidate =
    matches.length === 1 ? matches[0]?.function.name : firstWordToolName(eligible, name);
  if (!candidate) return result;
  const group = lazyGroupForTool(candidate);
  let hint: string;
  if (group && !advertisedInRequest(candidate, eligible, convId)) {
    const canLoadGroup =
      convId !== undefined &&
      lazyGroupNames().includes(group) &&
      eligible.some((definition) => definition.function.name === 'load_tool_group');
    if (!canLoadGroup) return result;
    hint = `; group "${group}" is unloaded; call load_tool_group with "${group}" first to use "${candidate}"`;
  } else {
    hint = `; did you mean "${candidate}"?`;
  }
  const withHint = `${result}${hint}`;
  return withHint.length <= UNKNOWN_TOOL_HINT_MAX_CHARS ? withHint : result;
}
