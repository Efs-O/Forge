import { isJsonObject, parseJson } from '../util/jsonInput';
import { canonicalToolName } from '../tools/toolNameAliases';
import type { ToolRegistry } from '../tools/ToolRegistry';

/** Return the registered tool name for the activity row; preserve MCP names when they are registered.
 * Use aliases only for unregistered names so the row matches the tool that actually runs.
 */
export function activityToolName(name: string, toolRegistry: ToolRegistry): string {
  if (toolRegistry.get(name)) return name;
  return canonicalToolName(name) ?? name;
}

function extractPathOrPathsDetail(args: Record<string, unknown>): string | undefined {
  const path = args['path'] ?? args['file_path'] ?? args['directory'];
  if (typeof path === 'string') {
    const target = pathBasename(path);
    const edits = args['edits'];
    return target && Array.isArray(edits) && edits.length > 1
      ? `${target} · ${edits.length} edits`
      : target;
  }
  const paths = args['paths'];
  // This array belongs to git tools (`stage`, `restore_file`); malformed strings stay visible as supplied.
  if (typeof paths === 'string') return paths;
  if (Array.isArray(paths)) {
    const targets = paths
      .filter((value): value is string => typeof value === 'string' && value.length > 0)
      .map(pathBasename);
    return targets.length > 3
      ? `${targets.slice(0, 3).join(', ')} +${targets.length - 3} more`
      : targets.join(', ');
  }
  return undefined;
}

function extractCommandOrTextDetail(args: Record<string, unknown>): string {
  const cmd = args['command'];
  if (typeof cmd === 'string') {
    const rawArgs = args['args'];
    const commandArgs = Array.isArray(rawArgs)
      ? rawArgs.filter((arg): arg is string => typeof arg === 'string')
      : [];
    // `command` is a whole command line for `shell`, so it is shown as typed.
    return [cmd, ...commandArgs.map(displayArgument)].join(' ');
  }
  // Persisted calls may carry `prompt` at the top level or in each entry.
  const questions = args['questions'];
  if (Array.isArray(questions)) {
    const first = questions[0];
    if (isJsonObject(first)) {
      const asked = first['question'] ?? first['prompt'];
      if (typeof asked === 'string') return truncateDetail(asked);
    }
  }
  const short =
    args['query'] ?? args['pattern'] ?? args['message'] ?? args['text'] ?? args['prompt'];
  return typeof short === 'string' ? truncateDetail(short) : '';
}

function truncateDetail(text: string): string {
  return text.length > 50 ? text.slice(0, 50) + '…' : text;
}

/** Extracts a human-readable detail string from a tool call's argument JSON. */
export function extractToolDetail(argsJson: string): string {
  const parsed = parseJson(argsJson);
  if (!parsed.ok || !isJsonObject(parsed.value)) return '';
  const args = parsed.value;
  const model = args['model'];
  if (typeof model === 'string') {
    const focus = args['focus'];
    return typeof focus === 'string' ? `${model} · ${focus}` : model;
  }
  const pathDetail = extractPathOrPathsDetail(args);
  if (pathDetail !== undefined) return pathDetail;
  return extractCommandOrTextDetail(args);
}

function pathBasename(path: string): string {
  return path.split(/[\\/]/).pop() ?? path;
}

function displayArgument(value: string): string {
  return /\s/u.test(value) ? JSON.stringify(value) : value;
}
