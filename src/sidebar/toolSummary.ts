import { isJsonObject, parseJson } from '../tools/jsonInput';
import { canonicalToolName } from '../tools/toolNameAliases';
import type { ToolRegistry } from '../tools/ToolRegistry';

/** Return the registered tool name for the activity row; preserve MCP names when they are registered.
 * Use aliases only for unregistered names so the row matches the tool that actually runs.
 */
export function activityToolName(name: string, toolRegistry: ToolRegistry): string {
  if (toolRegistry.get(name)) return name;
  return canonicalToolName(name) ?? name;
}

/** Extracts a human-readable detail string from a tool call's argument JSON. */
export function extractToolDetail(argsJson: string): string {
  const parsed = parseJson(argsJson);
  if (parsed.ok && isJsonObject(parsed.value)) {
    const args = parsed.value;
    const model = args['model'];
    if (typeof model === 'string') {
      const focus = args['focus'];
      return typeof focus === 'string' ? `${model} · ${focus}` : model;
    }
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
      if (targets.length > 3) {
        return `${targets.slice(0, 3).join(', ')} +${targets.length - 3} more`;
      }
      return targets.join(', ');
    }
    const cmd = args['command'];
    if (typeof cmd === 'string') {
      const rawArgs = args['args'];
      const commandArgs = Array.isArray(rawArgs)
        ? rawArgs.filter((arg): arg is string => typeof arg === 'string')
        : [];
      // `command` is a whole command line for `shell`, so it is shown as typed;
      // quoting it hid the `cd … &&` prefix from the webview's label shortener.
      return [cmd, ...commandArgs.map(displayArgument)].join(' ');
    }
    // Persisted calls may carry `prompt` at the top level or in each entry, so keep those question labels readable.
    const questions = args['questions'];
    if (Array.isArray(questions)) {
      const first = questions[0];
      if (first !== null && typeof first === 'object' && !Array.isArray(first)) {
        const entry = first as Record<string, unknown>;
        const asked = entry['question'] ?? entry['prompt'];
        if (typeof asked === 'string') {
          return asked.length > 50 ? asked.slice(0, 50) + '…' : asked;
        }
      }
    }
    const short =
      args['query'] ?? args['pattern'] ?? args['message'] ?? args['text'] ?? args['prompt'];
    if (typeof short === 'string') return short.length > 50 ? short.slice(0, 50) + '…' : short;
  }
  return '';
}

function pathBasename(path: string): string {
  return path.split(/[\\/]/).pop() ?? path;
}

function displayArgument(value: string): string {
  return /\s/u.test(value) ? JSON.stringify(value) : value;
}
