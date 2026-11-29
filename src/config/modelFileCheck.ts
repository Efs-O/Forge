/**
 * The files a configured model needs before its server can start.
 *
 * `message_chat action:new model:<name>` used to open the chat, report it
 * `running`, and let the first message die with no reason (`docs/FORGE_TOOL_BUGS.md`,
 * the `message_chat action:new` entry). Checking the paths the entry itself
 * names catches the common case here — a launcher or a GGUF file that a rename
 * or a disk cleanup removed — without waiting for the engine to fail.
 *
 * The entry is read through `mergeGroupsIntoModel`, because `provider`,
 * `gguf_path` and a launcher are routinely inherited from a `group` and only
 * merged at request time; reading the raw entry would check nothing for such a
 * model (the same mistake `BackendPool.isOllamaModel` documents).
 *
 * Scope, stated so it is not read as more than it is: this only sees paths
 * config names. A launcher that exists but whose own pre-flight fails (a
 * missing tokenizer inside its pack) is the engine's report to make, not this
 * check's.
 */
import * as fs from 'fs';
import { mergeGroupsIntoModel } from './ConfigResolver';
import type { ForgeConfig } from './types';

export interface MissingModelFile {
  /** The config field that names the file. */
  readonly field: string;
  readonly file: string;
}

/** A path a model or engine entry names, as opposed to a bare program name or a
 *  flag. Drive-absolute and `./`-relative paths count whatever their extension
 *  is (a launcher is routinely `server.py` or `server.exe`); anything else needs
 *  a separator and a known executable or data extension, so `cmd.exe`, `/c` and
 *  `x` stay out. */
const PATH_WITH_EXTENSION = /[\\/].*\.(gguf|vbs|bat|cmd|ps1|py|exe|sh)$/iu;
const DRIVE_ABSOLUTE = /^[A-Za-z]:[\\/]/u;
const RELATIVE_PATH = /^\.\.?[\\/]/u;
const UNC_PATH = /^\\\\/u;

/** Is this `start_command` / `stop_command` token a file to check? */
function isPathToken(token: string): boolean {
  return (
    PATH_WITH_EXTENSION.test(token) ||
    DRIVE_ABSOLUTE.test(token) ||
    RELATIVE_PATH.test(token) ||
    UNC_PATH.test(token)
  );
}

/** `start_command` / `stop_command` as they can reach a model: from its own
 *  entry, or folded in from its engine. */
function commandPaths(source: Record<string, unknown>): string[] {
  const found: string[] = [];
  for (const key of ['start_command', 'stop_command']) {
    const command = source[key];
    if (!Array.isArray(command)) continue;
    for (const token of command)
      if (typeof token === 'string' && isPathToken(token)) found.push(token);
  }
  return found;
}

/**
 * The first file a model requires and that does not exist. `undefined` when
 * every named path exists, or the entry names no file at all.
 */
export function firstMissingModelFile(
  config: ForgeConfig,
  modelName: string | undefined,
  exists: (file: string) => boolean = (file) => fs.existsSync(file),
): MissingModelFile | undefined {
  if (!modelName) return undefined;
  const entry = config.models.find((model) => model.name === modelName);
  if (!entry) return undefined;
  const resolved = mergeGroupsIntoModel(config, entry) as unknown as Record<string, unknown>;
  const candidates: { field: string; file: string }[] = [];
  for (const field of ['gguf_path', 'llama_server_binary']) {
    const file = resolved[field];
    if (typeof file === 'string' && file.length > 0) candidates.push({ field, file });
  }
  for (const file of commandPaths(resolved)) candidates.push({ field: 'start/stop command', file });
  return candidates.find(({ file }) => !exists(file));
}
