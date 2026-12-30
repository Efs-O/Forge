/** Preflight a target workspace before switching transports. Check the config
 * the target window will actually load; ignore folder-level `forge.configFile`
 * overrides because that setting is machine-scoped. Resolve workspace files
 * through their first folder. Refuse targets whose config disables remote service.
 */
import * as fs from 'fs';
import * as path from 'path';
import { findConfigPathFor, loadConfig } from '../config/ConfigLoader';
import { GLOBAL_CONFIG_TRUST } from '../config/workspaceConfigTrustRecord';
import { getLogger } from '../util/logger';
import { describeError, errorMessage } from '../util/describeError';
import { isJsonObject, parseJson } from '../util/jsonInput';
import type { ForgeConfig } from '../config/types';
import { errorCode } from '../util/errorCode';

export interface WorkspacePreflightDeps {
  /** The alias's configured path — a folder, or a `.code-workspace` file. */
  targetPath: string;
  /** The channel this chat is on — Telegram, the only transport left: remote on
   *  but this channel off still cannot answer, and that is the owner's whole
   *  reason for switching. `fake` is the test channel and has no config of its
   *  own, so it is not a switch target. */
  channel: 'telegram';
  globalStoragePath: string;
  /** The user-scope `forge.configFile`, read by the vscode layer: the target
   *  window reads the same user settings this window does, and nothing else
   *  can set this machine-scoped setting, so this is the whole of it. */
  userConfigFileSetting?: string | undefined;
}

export type WorkspacePreflight =
  | { ok: true; configPath: string | null }
  | { ok: false; reason: string };

const isWorkspaceFile = (targetPath: string): boolean =>
  targetPath.toLowerCase().endsWith('.code-workspace');

/** Read a JSON file VS Code allows comments and trailing commas in —
 *  `.code-workspace` files are JSONC, and a commented one is not a broken one,
 *  so stripping comments is what makes this agree with the target window. A
 *  file that still will not parse yields `null`, which is what a window that
 *  cannot read it has: no folders, and nothing to resolve. */
function readJsonObject(file: string): Record<string, unknown> | null {
  let text: string;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (error) {
    // A workspace file that is not there has no folders, which is what the
    // target window has too; anything else is worth naming once.
    if (errorCode(error) !== 'ENOENT') {
      getLogger().warn(`[remote] could not read ${file}: ${describeError(error)}`);
    }
    return null;
  }
  const parsed = parseJson(stripJsonComments(text));
  if (!parsed.ok || !isJsonObject(parsed.value)) return null;
  return parsed.value;
}

/** Strip the `//` and `/* * /` comments and trailing commas VS Code allows in
 *  JSONC, without eating a `//` that is inside a string. */
function stripJsonComments(text: string): string {
  let out = '';
  let inString = false;
  let escaped = false;
  let index = 0;
  while (index < text.length) {
    const char = text[index];
    if (inString) {
      out += char;
      if (escaped) escaped = false;
      else if (char === '\\') escaped = true;
      else if (char === '"') inString = false;
      index += 1;
      continue;
    }
    if (char === '"') {
      inString = true;
      out += char;
      index += 1;
      continue;
    }
    if (char === '/' && text[index + 1] === '/') {
      while (index < text.length && text[index] !== '\n') index += 1;
      continue;
    }
    if (char === '/' && text[index + 1] === '*') {
      index += 2;
      while (index < text.length && !(text[index] === '*' && text[index + 1] === '/')) index += 1;
      index += 2;
      continue;
    }
    out += char;
    index += 1;
  }
  return out.replace(/,\s*([}\]])/g, '$1');
}

/** A workspace file's first folder entry, as `vscode.workspace.workspaceFolders`
 *  would report it: `path` is relative to the workspace file itself, `uri` is
 *  only readable here when it names a local file. Anything else — a remote or
 *  virtual folder, a malformed entry, no folders — yields `null`, which is what
 *  the target window has too: no root, so only global storage is left. */
function firstWorkspaceFolder(file: string): string | null {
  const doc = readJsonObject(file);
  const entry = Array.isArray(doc?.folders) ? doc?.folders[0] : undefined;
  if (!isJsonObject(entry)) return null;
  if (typeof entry.path === 'string') return path.resolve(path.dirname(file), entry.path);
  if (typeof entry.uri === 'string' && /^file:\/\//i.test(entry.uri)) {
    try {
      // `path.resolve` also puts a drive letter back in upper case, which is
      // how `pathToFileURL` reported it lowercased, so the root this check uses
      // is byte-identical to the one the target window sees.
      return path.resolve(
        decodeURIComponent(new URL(entry.uri).pathname.replace(/^\/(?=[A-Za-z]:)/, '')),
      );
    } catch {
      return null;
    }
  }
  return null;
}

/** The folder the target window will treat as its workspace root, which is
 *  where its `.forge/config.yaml` sits. */
function workspaceRootOf(targetPath: string): string | null {
  return isWorkspaceFile(targetPath) ? firstWorkspaceFolder(targetPath) : targetPath;
}

const labelOf = (targetPath: string): string => path.basename(targetPath.replace(/[/\\]+$/, ''));

/** What the target window will load, and whether it can serve the phone. */
export function preflightRemoteWorkspaceSwitch(deps: WorkspacePreflightDeps): WorkspacePreflight {
  const workspaceRoot = workspaceRootOf(deps.targetPath);
  const configPath = findConfigPathFor(
    workspaceRoot,
    deps.globalStoragePath,
    deps.userConfigFileSetting ?? null,
  );
  const target = labelOf(deps.targetPath);
  if (!configPath) {
    return {
      ok: false,
      reason:
        `${target} has no Forge config to load — ` +
        (workspaceRoot
          ? `${workspaceRoot} has no .forge/config.yaml and global storage has none either`
          : 'its folders cannot be read from here and global storage has no Forge config') +
        ', so the window that opens it could not answer the phone.',
    };
  }
  let config: ForgeConfig;
  try {
    // Read-only: checks the remote-enabled flag and the model list; this load starts and connects nothing.
    config = loadConfig(path.dirname(configPath), { trust: GLOBAL_CONFIG_TRUST });
  } catch (err) {
    return {
      ok: false,
      reason: `${target} loads ${configPath}, which will not parse: ${errorMessage(err).replace(/\n/g, ' ')}`,
    };
  }
  if (config.remote?.enabled !== true) {
    return {
      ok: false,
      reason:
        `${target} starts with remote off (${configPath}). Your phone would move to a window ` +
        'that never starts a transport — set remote.enabled: true there first.',
    };
  }
  if (config.remote[deps.channel].enabled !== true) {
    return {
      ok: false,
      reason:
        `${target} starts with ${deps.channel} off (${configPath}), so this chat would have ` +
        `nothing to answer it. Set remote.${deps.channel}.enabled: true there first.`,
    };
  }
  return { ok: true, configPath };
}
