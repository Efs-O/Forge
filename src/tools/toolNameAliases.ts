/**
 * Names from the coding agents a model was trained on, answered by the tool that
 * does the job here.
 *
 * The tool layer grew its names by inherited default (no commit in this repo
 * records a naming decision), so a model that reaches for `grep_search`, `bash`
 * or `create_file` is not confused — it is speaking another dialect. Answering
 * the dialect once, in code, is cheaper than teaching every model the same
 * lesson again in prompt text: the audit behind the streamline plan counted
 * seven chats where a model typed a foreign name and got `unknown tool`.
 *
 * Matching is EXACT and case-sensitive. There is no fuzzy matching on purpose:
 * `edit_file` deliberately does not accept `apply_patch`, because the same verb
 * with a different argument shape would take the call and then fail on the
 * payload, which reads worse than a refusal that names the tool.
 *
 * Aliases are never advertised, so they cost zero prompt tokens. Every hit is
 * counted in a file the next session can read, so the next expansion is a
 * decision from data — and a name that never fires is evidence that models did
 * not know it after all.
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import type { ToolCall } from '../llm/types';
import { getLogger } from '../util/logger';
import { describeError } from '../util/describeError';
import { writeFileAtomicSync } from '../util/atomicWrite';
import { isJsonObject, parseJson, parseJsonValue } from '../util/jsonInput';
import { errorCode } from '../util/errorCode';

const log = getLogger();

/** Alias name → the tool that answers it. Exact match, one target per name. */
export const TOOL_NAME_ALIASES: Readonly<Record<string, string>> = {
  // Codex CLI and Cursor dialects.
  bash: 'shell',
  create_file: 'write_file',
  codebase_search: 'search_codebase',
  file_search: 'find_files',
  glob: 'find_files',
  ls: 'list_directory',
  // Claude Code's background-output reader used its own tool name.
  // merged its job into `execution` (AGENT_HANDOFF_SIMPLIFY_PLAN.md G), whose verb
  // lives in an argument — hence `ALIAS_ACTIONS` below.
  BashOutput: 'execution',
  // Keep the former name so saved sessions, other
  // agents and models trained on the old dialect keep working after the rename.
  search_code: 'grep_search',
};

/**
 * The `action` an alias has to add to the call, for a tool whose verbs live in an
 * argument. `BashOutput` was a whole tool, so a call that arrives under it carries
 * no action; without this it lands on `execution` and is refused for an argument
 * the caller never had a chance to send. A call that already names an action keeps
 * its own — the model meant something specific.
 */
const ALIAS_ACTIONS: Readonly<Record<string, string>> = {
  BashOutput: 'watch',
};

export type ToolNameAliasHit = { readonly alias: string; readonly tool: string };

/** The canonical name for a foreign name, or undefined when it is not an alias. */
export function canonicalToolName(name: string): string | undefined {
  return Object.hasOwn(TOOL_NAME_ALIASES, name) ? TOOL_NAME_ALIASES[name] : undefined;
}

/**
 * Rewrite one tool call's name in place, before any gate sees it, so approval,
 * the budget, the handler and the result message all judge the real tool.
 * Returns what it changed, or undefined when the name was already canonical.
 */
export function applyToolNameAlias(call: ToolCall): ToolNameAliasHit | undefined {
  const tool = canonicalToolName(call.function.name);
  if (!tool) return undefined;
  const alias = call.function.name;
  call.function.name = tool;
  const action = ALIAS_ACTIONS[alias];
  if (action !== undefined) addActionArgument(call, action);
  return { alias, tool };
}

/**
 * Add the merged tool's `action` to a call that had none. Written on the raw
 * `arguments` string, because this runs before anything parses it: a payload this
 * cannot read is left exactly as it came, so the registry's own parse refusal is
 * what the model sees rather than a silently rewritten call.
 */
function addActionArgument(call: ToolCall, action: string): void {
  let parsed: unknown;
  try {
    parsed = parseJsonValue(call.function.arguments.trim() === '' ? '{}' : call.function.arguments);
  } catch {
    return;
  }
  if (!isJsonObject(parsed)) return;
  if (typeof parsed['action'] === 'string' && parsed['action'].length > 0) return;
  parsed['action'] = action;
  call.function.arguments = JSON.stringify(parsed);
}

/**
 * Where the counts live: one small JSON file, rewritten whole, so the record has
 * a fixed size no long chat can grow — unlike an append log, which would be a
 * second transcript. `~/.forge/tool-usage/`, and not a "telemetry" directory:
 * nothing here is sent anywhere, and this repo's instruction file says no
 * telemetry, so the path says what it is — a ledger the owner can open.
 */
export function aliasUsageFile(): string {
  // The one override, so a suite run does not inflate the counts the report reads.
  const override = process.env.FORGE_TOOL_ALIAS_FILE;
  if (override) return override;
  return path.join(os.homedir(), '.forge', 'tool-usage', 'tool-name-aliases.json');
}

/**
 * Add one hit to the counts. Never throws: a model's call must not fail because
 * the counter could not be written, and a lost count is not worth a retry.
 */
export function recordToolNameAliasHit(hit: ToolNameAliasHit, file = aliasUsageFile()): void {
  try {
    let counts: Record<string, number> = {};
    try {
      const parsed = parseJson(fs.readFileSync(file, 'utf8'));
      if (!parsed.ok) {
        log.warn(
          `[toolNameAliases] usage file ${file} is not valid JSON; resetting counts: ${describeError(parsed.error)}`,
        );
      } else if (isJsonObject(parsed.value)) {
        counts = Object.fromEntries(
          Object.entries(parsed.value).filter(
            (entry): entry is [string, number] => typeof entry[1] === 'number',
          ),
        );
      }
    } catch (error) {
      if (errorCode(error) !== 'ENOENT') {
        log.warn(
          `[toolNameAliases] usage file read failed; resetting counts: ${describeError(error)}`,
        );
      }
    }
    counts[hit.alias] = (counts[hit.alias] ?? 0) + 1;
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const body = `${JSON.stringify({ ...counts, last_hit: new Date().toISOString() }, null, 2)}\n`;
    writeFileAtomicSync(file, body);
  } catch (error) {
    // The tool call already ran, but the usage record is lost.
    log.warn(`[toolNameAliases] usage file write failed: ${describeError(error)}`);
  }
}
