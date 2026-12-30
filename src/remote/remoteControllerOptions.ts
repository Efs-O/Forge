import * as path from 'path';
import type { ForgeConfig } from '../config/types';
import type { JobStore } from '../jobs/JobStore';
import {
  availableProfilesFor,
  expandAlias,
  mergeGroupsIntoModel,
  splitModelProfile,
} from '../config/ConfigResolver';
import { describeModelPickerModel } from '../chat/modelPicker';
import { RemoteAttachmentStore } from './RemoteAttachmentStore';
import type { ModelPickerDescriptor } from '../chat/modelPicker';
import { resolveWorkspaceAliases, type WorkspaceAliasTarget } from './RemoteWorkspaceDiscovery';
import { workspaceIdFor } from './RemoteWorkspaceHandoff';
import type { RemoteChannelName, WorkspaceSwitchModeChoice } from './types';
import { createRemoteModelSpeedReader } from './remoteModelSpeed';
import type { LatestRequestMemory } from '../sessions/latestRequestStats';
import { approvalEnvFor } from '../approval/chatApprovalRules';
import { approvalPolicyLinesForWorkspace } from '../approval/approvalPolicyRules';
import { checkMediaSetup } from '../media/mediaSetupCheck';

/**
 * What a RemoteController is configured with.
 *
 * Lives with its builder rather than with the class: every field here is
 * produced by `buildRemoteControllerOptions` below from one ForgeConfig read,
 * so a new option added to one and not the other is a type error in this file
 * instead of a silent gap two files apart.
 */
export interface RemoteControllerOptions {
  workspaceId: string;
  workspaceRoot?: string | undefined;
  mediaEnabled?: boolean;
  mediaSetupText?: string;
  queueLimit: number;
  maxMessageChars: number;
  rateLimitPerMinute: number;
  /** Snapshot of grouped model descriptors from the active Forge config. */
  modelEntries: readonly ModelPickerDescriptor[];
  getLatestModelSpeed?: ReturnType<typeof createRemoteModelSpeedReader> | undefined;
  configPath?: string | undefined;
  isModelLoaded?: ((modelName: string) => boolean) | undefined;
  attachmentStore?: RemoteAttachmentStore | undefined;
  attachmentsEnabled: boolean;
  acceptPdfAttachments: boolean;
  workspaceAliases: Readonly<Record<string, string>>;
  /** Alias whose configured path resolves to this window's root, if any. */
  currentWorkspaceAlias?: string | undefined;
  /** Display name of the folder this window has open, alias or not. */
  currentWorkspaceName?: string | undefined;
  getApprovalPolicyLines?: (() => readonly string[]) | undefined;
  workspaceNamesById?: Readonly<Record<string, string>>;
  switchWorkspace?:
    | ((
        alias: string,
        channel: RemoteChannelName,
        chatId: string,
        mode: WorkspaceSwitchModeChoice,
      ) => Promise<() => Promise<void>>)
    | undefined;
  /**
   * What the target window will load, checked before a switch is recorded: a
   * reason string means do not switch, `undefined` means the target can answer
   * the phone. See `remoteWorkspacePreflight`.
   */
  workspacePreflight?: (alias: string, channel: string) => string | undefined;
  /**
   * The window files' phone surface: `/workspace windows`, its Close button,
   * `/workspace cap`, and the check that refuses a `new-window` switch when
   * there is no room for another window. Built once per window in
   * `remoteRuntimeSetup.ts`, and read by the command layer only through this
   * field, so no command module touches the filesystem or PowerShell itself.
   */
  windowSurface?: import('./RemoteWindowRegistry').RemoteWindowSurface | undefined;
  inactivityTimeoutMinutes?: number;
  /** Seconds to keep a recognized /command before deleting it from Telegram; 0/absent disables. */
  deleteCommandMessagesAfter?: number;
  /** Seconds to keep Forge's reply to a /command before deleting it; 0/absent disables. */
  deleteCommandRepliesAfter?: number;
  /** Maximum non-transient messages delivered from a locked-chat backlog. */
  unlockBacklogMax: number;
  setInactivityTimeout?: ((minutes: number) => Promise<void>) | undefined;
  setRateLimit?: ((perMinute: number) => Promise<void>) | undefined;
  reloadWindow?: ((telegramChatId?: string) => Promise<void>) | undefined;
  onError?: (message: string) => void;
  /** Global spoken-reply toggle, persisted to config.yaml. */
  voiceToggle?: { get: () => boolean; set: (on: boolean) => Promise<void> };
  /**
   * The persistent-jobs surface (B3): the shared `JobStore` and whether jobs
   * are enabled in the active config. Present only when the runtime wired one
   * in; `/jobs` and `/job` are inert otherwise.
   */
  jobs?: { store: JobStore; enabled: boolean } | undefined;
}

/**
 * Shared by the controller-options builder and the runtime's workspace handoff:
 * discovered siblings merged under explicit config, re-scanned on each use so a
 * project created after this window opened is still reachable.
 */
export function workspaceAliases(
  config: ForgeConfig,
  workspaceRoot: string | undefined,
): Record<string, WorkspaceAliasTarget> {
  return resolveWorkspaceAliases(config.remote?.workspace_aliases ?? {}, workspaceRoot);
}

/**
 * Which alias this window is sitting in, and what to call it. Each alias path
 * is hashed exactly as extension.ts derives workspaceId, so the workspace list
 * can mark the entry the chat is actually in. The name falls back to the open
 * folder when no alias matches, so "where am I?" is never blank just because
 * this project was reached outside the alias list.
 */
export function currentWorkspaceIdentity(
  aliases: Record<string, WorkspaceAliasTarget>,
  workspaceId: string,
  workspaceRoot: string | undefined,
): { alias?: string; name?: string } {
  const current = Object.entries(aliases).find(
    ([, value]) => workspaceIdFor(value.path) === workspaceId,
  );
  if (current) return { alias: current[0], name: current[1].display_name };
  if (workspaceRoot) return { name: path.basename(path.resolve(workspaceRoot)) };
  return {};
}

/** Enabled transport names for a config; empty when remote is off. */
export function transportNames(config: ForgeConfig): string[] {
  if (config.remote?.enabled !== true) return [];
  return (['telegram'] as const).filter((name) => config.remote?.[name].enabled === true);
}

/**
 * The `/speed` role: the one read the speed reader needs. Its own interface so
 * the options bag declares it through `extends` (which counts zero members for
 * the DepsBagSize ratchet) instead of growing the flat bag below.
 *
 * @public Exported for the DepsBagSize guard, which counts exported bags.
 */
export interface RemoteModelSpeedDeps {
  /** Newest finished request per model, fed from the capture bus since this process started (`/speed`). */
  latestRequests: LatestRequestMemory;
}

/**
 * The `/speed` reader, typed against its role alone. It reads the request memory and the live
 * config's alias table; nothing else from the options bag reaches it.
 */
export function speedReaderFor(
  deps: RemoteModelSpeedDeps,
  config: ForgeConfig,
): ReturnType<typeof createRemoteModelSpeedReader> {
  return createRemoteModelSpeedReader(
    deps.latestRequests,
    (modelName) => splitModelProfile(expandAlias(config, modelName)).base,
  );
}

/**
 * Dependencies the runtime hands the options builder. Built once and kept
 * stable: the callbacks close over live runtime state (the applied config for
 * the voice toggle, the handoff path) rather than a config snapshot, so a value
 * like `voice.output.enabled` is read at call time, not frozen at build time.
 */
export interface RemoteControllerOptionsDeps extends RemoteModelSpeedDeps {
  workspaceId: string;
  workspaceRoot?: string | undefined;
  configPath?: string | undefined;
  isModelLoaded?: ((modelName: string) => boolean) | undefined;
  setInactivityTimeout?: ((minutes: number) => Promise<void>) | undefined;
  setRateLimit?: ((perMinute: number) => Promise<void>) | undefined;
  reloadWindow?: ((telegramChatId?: string) => Promise<void>) | undefined;
  onError: (message: string) => void;
  /** Live read of the applied config's voice output flag. */
  voiceOutputEnabled: () => boolean;
  setVoiceOutput: (on: boolean) => Promise<void>;
  /** True when a config path is wired; enables the persisted /voice toggle. */
  hasConfigPath: boolean;
  /** Bound to the runtime's handoff; the config is applied by the builder. */
  switchWorkspace: (
    config: ForgeConfig,
    alias: string,
    channel: RemoteChannelName,
    chatId: string,
    mode: WorkspaceSwitchModeChoice,
  ) => Promise<() => Promise<void>>;
  /** The same preflight, with the alias resolved against the applied config. */
  workspacePreflight?: (config: ForgeConfig, alias: string, channel: string) => string | undefined;
  /** The window files' phone surface, passed straight through to the command layer. */
  windowSurface?: import('./RemoteWindowRegistry').RemoteWindowSurface | undefined;
  /**
   * The shared `JobStore` (B3), created once in extension.ts and passed to
   * both the scheduler and the `manage_jobs` tool. Stable across config
   * reloads; the `enabled` flag is read live from the config in the builder.
   */
  jobsStore?: JobStore | undefined;
}

/**
 * Maps a validated ForgeConfig to the controller's options. Pure with respect
 * to its inputs: no runtime fields beyond the stable deps bundle, so a newly
 * created sibling project appears after a config edit or window reload — not
 * instantly. Making the alias list lazy would have meant a callback type and
 * touching a dozen controller fixtures for a refresh nobody asked for.
 */
export function buildRemoteControllerOptions(
  config: ForgeConfig,
  deps: RemoteControllerOptionsDeps,
): RemoteControllerOptions {
  const remote = config.remote;
  if (!remote) throw new Error('Forge remote configuration is unavailable.');
  const aliases = workspaceAliases(config, deps.workspaceRoot);
  const preflightWorkspace = deps.workspacePreflight;
  const approvalContext = approvalEnvFor({
    getConfig: () => config,
    ...(deps.workspaceRoot ? { workspaceRoot: deps.workspaceRoot } : {}),
    ...(deps.configPath ? { configPath: deps.configPath } : {}),
  }).ctx;
  return {
    workspaceId: deps.workspaceId,
    ...(deps.workspaceRoot ? { workspaceRoot: deps.workspaceRoot } : {}),
    mediaEnabled: config.media?.enabled === true,
    mediaSetupText: checkMediaSetup(config.media, deps.workspaceRoot ?? '', {
      stillBackendNames:
        config.image_generation?.backends
          .filter((backend) => backend.provider === 'sdcpp')
          .map((backend) => backend.name) ?? [],
    }).text,
    queueLimit: remote.queue_limit,
    maxMessageChars: remote.max_message_chars,
    rateLimitPerMinute: remote.rate_limit_per_minute,
    modelEntries: config.models.map((model) => ({
      ...describeModelPickerModel(mergeGroupsIntoModel(config, model)),
      ...(() => {
        const profiles = availableProfilesFor(config, model.name);
        return profiles.length > 0 ? { profiles } : {};
      })(),
    })),
    getLatestModelSpeed: speedReaderFor(deps, config),
    ...(deps.configPath ? { configPath: deps.configPath } : {}),
    getApprovalPolicyLines: () =>
      approvalPolicyLinesForWorkspace(config.approvals, deps.workspaceRoot, approvalContext),
    ...(deps.isModelLoaded ? { isModelLoaded: deps.isModelLoaded } : {}),
    ...(deps.workspaceRoot
      ? { attachmentStore: new RemoteAttachmentStore(deps.workspaceRoot) }
      : {}),
    attachmentsEnabled: remote.attachments.enabled,
    acceptPdfAttachments: remote.attachments.accept_pdf,
    workspaceAliases: Object.fromEntries(
      Object.entries(aliases).map(([alias, value]) => [alias, value.display_name]),
    ),
    workspaceNamesById: Object.fromEntries(
      Object.entries(aliases).map(([alias, value]) => [
        workspaceIdFor(value.path),
        value.display_name || alias,
      ]),
    ),
    ...(() => {
      const { alias, name } = currentWorkspaceIdentity(
        aliases,
        deps.workspaceId,
        deps.workspaceRoot,
      );
      return {
        ...(alias ? { currentWorkspaceAlias: alias } : {}),
        ...(name ? { currentWorkspaceName: name } : {}),
      };
    })(),
    // The config is applied here, not by the caller: deps.switchWorkspace is
    // stable and the builder binds the current config at build time.
    switchWorkspace: (alias, channel, chatId, mode) =>
      deps.switchWorkspace(config, alias, channel, chatId, mode),
    ...(preflightWorkspace
      ? {
          workspacePreflight: (alias: string, channel: string) =>
            preflightWorkspace(config, alias, channel),
        }
      : {}),
    ...(deps.windowSurface ? { windowSurface: deps.windowSurface } : {}),
    inactivityTimeoutMinutes: remote.auth.inactivity_timeout_minutes,
    deleteCommandMessagesAfter: remote.delete_command_messages_after,
    deleteCommandRepliesAfter: remote.delete_command_replies_after,
    unlockBacklogMax: remote.unlock_backlog_max,
    setInactivityTimeout: deps.setInactivityTimeout,
    setRateLimit: deps.setRateLimit,
    reloadWindow: deps.reloadWindow,
    onError: deps.onError,
    // The persistent-jobs surface (B3). The store is a stable object from the
    // runtime; `enabled` is read live from the config so a reload that turns
    // jobs off disables /jobs and /job without a transport rebuild.
    ...(deps.jobsStore
      ? { jobs: { store: deps.jobsStore, enabled: config.jobs?.enabled === true } }
      : {}),
    ...(deps.hasConfigPath
      ? {
          voiceToggle: {
            // Live read, not a snapshot: the applied config can change under a
            // running transport without a rebuild.
            get: () => deps.voiceOutputEnabled(),
            set: (on: boolean) => deps.setVoiceOutput(on),
          },
        }
      : {}),
  };
}
