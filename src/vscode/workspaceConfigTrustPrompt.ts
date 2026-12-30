/**
 * The VS Code side of the workspace config trust gate: a live reader of the owner's
 * decisions, the one modal that asks, the reload trigger, and the forget command.
 * The rules live in `src/config/workspaceConfigTrust.ts` and the record shape in
 * `src/config/workspaceConfigTrustRecord.ts`.
 */
import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import type { PendingTrust } from '../config/workspaceConfigTrust';
import {
  WORKSPACE_TRUST_STATE_KEY,
  approvalFor,
  declinedFor,
  forgetAllApprovals,
  parseTrustRecord,
  unionApproval,
  unionDeclined,
  type ConfigTrustSource,
  type WorkspaceTrustRecord,
} from '../config/workspaceConfigTrustRecord';
import { resolveExplicitConfigPath } from '../config/ConfigLoader';
import { getLogger } from '../util/logger';

export const FORGET_WORKSPACE_TRUST_COMMAND = 'forge.forgetWorkspaceConfigApprovals';
const TRUST_BUTTON = 'Trust these settings';
const KEEP_OFF_BUTTON = 'Keep them off';
/** Decision key for a config whose only held-back part is its permissions block. */
const PERMISSIONS_DECISION = 'permissions:default';

/** The parts of the extension context this gate uses. A test passes a plain object
 *  with these two members; the real `vscode.ExtensionContext` satisfies it. */
export interface WorkspaceConfigTrustContext {
  readonly globalState: {
    get(key: string): unknown;
    update(key: string, value: unknown): Thenable<void>;
  };
  readonly subscriptions: { dispose(): unknown }[];
}

export interface WorkspaceConfigTrust {
  /** Pass to `loadConfig` / `loadConfigDetailed` for every load. */
  trust: ConfigTrustSource;
  /** Fires when the owner's decision changes, so the watcher reloads. */
  reloadRequests: vscode.Event<void>;
  /** Show the modal for held-back items. Only activation and the watcher call this.
   *  Resolves true when the owner trusts the items now; false when they are kept
   *  off, dismissed, not asked (already declined), or not asked in Restricted Mode. */
  offer(workspaceForgeDir: string, pending: PendingTrust): Thenable<boolean>;
}

/** Realpath when it resolves, else the resolved path: a missing folder then simply
 *  matches no record and stays gated. */
export function realpathOf(dir: string): string {
  try {
    return fs.realpathSync.native(dir);
  } catch {
    return path.resolve(dir);
  }
}

/**
 * The folder the `forge.configFile` setting names, read live. A config loaded from
 * that folder was chosen by the owner, so it is trusted like global storage. Trust
 * follows how the file was found, never where it lives.
 */
function explicitConfigFolder(): string | undefined {
  const raw = vscode.workspace.getConfiguration('forge').get<string>('configFile');
  const file = raw ? resolveExplicitConfigPath(raw) : null;
  return file ? realpathOf(path.dirname(file)) : undefined;
}

/**
 * A live reader of the owner's decisions for one window, without registering anything.
 * Callers that load a config outside activation use this: each call reads the record.
 */
export function workspaceConfigTrustSource(
  context: WorkspaceConfigTrustContext,
  workspaceForgeDir: string | undefined,
): ConfigTrustSource {
  return (storagePath) => {
    if (!workspaceForgeDir || realpathOf(storagePath) !== realpathOf(workspaceForgeDir)) {
      return { source: 'global' };
    }
    // Found through the owner's explicit setting: not a discovered workspace config.
    if (explicitConfigFolder() === realpathOf(storagePath)) return { source: 'global' };
    if (!vscode.workspace.isTrusted) return { source: 'workspace', approval: undefined };
    const record = parseTrustRecord(context.globalState.get(WORKSPACE_TRUST_STATE_KEY));
    return { source: 'workspace', approval: approvalFor(record, realpathOf(workspaceForgeDir)) };
  };
}

/**
 * Wire the gate into one window. The reader decides per storage path: the workspace's
 * own `.forge` folder is gated, everything else is global. In Restricted Mode the
 * workspace reads as unapproved and no prompt is shown.
 */
export function createWorkspaceConfigTrust(
  context: WorkspaceConfigTrustContext,
  workspaceForgeDir: string | undefined,
): WorkspaceConfigTrust {
  const emitter = new vscode.EventEmitter<void>();
  const readRecord = (): WorkspaceTrustRecord =>
    parseTrustRecord(context.globalState.get(WORKSPACE_TRUST_STATE_KEY));
  const writeRecord = (next: WorkspaceTrustRecord): Thenable<void> =>
    context.globalState.update(WORKSPACE_TRUST_STATE_KEY, next);

  const trust = workspaceConfigTrustSource(context, workspaceForgeDir);

  const offer = (folder: string, pending: PendingTrust): Thenable<boolean> => {
    if (!vscode.workspace.isTrusted) return Promise.resolve(false);
    const key = realpathOf(folder);
    const record = readRecord();
    const declined = new Set(declinedFor(record, key));
    const itemIds = [...pending.newPrograms, ...pending.newEndpoints];
    const askIds = itemIds.length > 0 ? itemIds : [PERMISSIONS_DECISION];
    // Declined items are not asked about again; a new one is.
    if (askIds.every((id) => declined.has(id))) return Promise.resolve(false);
    const detail = [
      ...pending.lines,
      '',
      'Until you trust them, these stay off: Forge does not start the programs or connect to the hosts above, and the permissions block is read-only.',
    ].join('\n');
    return vscode.window
      .showWarningMessage(
        "Forge found settings in this workspace's .forge/config.yaml that run programs, connect to hosts, or set blocks your policy file would normally govern.",
        { modal: true, detail },
        TRUST_BUTTON,
        KEEP_OFF_BUTTON,
      )
      .then(async (choice) => {
        if (choice === TRUST_BUTTON) {
          const at = new Date().toISOString();
          await writeRecord(
            unionApproval(
              readRecord(),
              key,
              { programs: pending.newPrograms, endpoints: pending.newEndpoints },
              at,
            ),
          );
          emitter.fire();
          return true;
        }
        // Keep them off, or dismissed (Escape, closing the window): both mean no.
        await writeRecord(unionDeclined(readRecord(), key, askIds));
        return false;
      });
  };

  context.subscriptions.push(
    emitter,
    vscode.workspace.onDidGrantWorkspaceTrust(() => emitter.fire()),
    vscode.commands.registerCommand(FORGET_WORKSPACE_TRUST_COMMAND, async () => {
      await writeRecord(forgetAllApprovals());
      getLogger().info('Forge: workspace config approvals forgotten');
      emitter.fire();
      void vscode.window.showInformationMessage(
        'Forge: workspace config approvals forgotten. Workspace settings that run programs, connect to hosts or set policy blocks ask again.',
      );
    }),
  );
  return { trust, reloadRequests: emitter.event, offer };
}

/** The first workspace folder's `.forge` directory: the only config the gate holds back. */
export function workspaceForgeDirOf(): string | undefined {
  const folder = vscode.workspace.workspaceFolders?.[0];
  return folder ? path.join(folder.uri.fsPath, '.forge') : undefined;
}
