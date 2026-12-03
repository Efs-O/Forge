import type { RemoteCommandContext } from './RemoteCommandHandler';
import type { CommandCleanupScheduler } from './CommandCleanupScheduler';
import {
  admitRemotePrompt,
  resumeRemoteConversation,
  type RemotePromptAdmissionDeps,
} from './RemotePromptAdmission';
import type { RemoteControllerOptions } from './remoteControllerOptions';
import type { RemoteInboundEvent } from './types';

/** Shared workspace dependencies for command and selection handlers. */
export function workspaceContextOf(
  options: RemoteControllerOptions,
): Pick<
  RemoteCommandContext,
  | 'workspaceId'
  | 'currentWorkspaceAlias'
  | 'currentWorkspaceName'
  | 'getApprovalPolicyLines'
  | 'switchWorkspace'
  | 'workspacePreflight'
  | 'windowSurface'
> {
  return {
    // The workspace this window has open: a `new-window` switch has to know
    // which conversations are bound here to say what moving the channel does to
    // them. It rides along here because `RemoteController.ts` is at the ESLint
    // line stop and cannot take another field at its own call site.
    workspaceId: options.workspaceId,
    ...(options.workspacePreflight ? { workspacePreflight: options.workspacePreflight } : {}),
    ...(options.windowSurface ? { windowSurface: options.windowSurface } : {}),
    ...(options.currentWorkspaceAlias
      ? { currentWorkspaceAlias: options.currentWorkspaceAlias }
      : {}),
    ...(options.currentWorkspaceName ? { currentWorkspaceName: options.currentWorkspaceName } : {}),
    ...(options.getApprovalPolicyLines
      ? { getApprovalPolicyLines: options.getApprovalPolicyLines }
      : {}),
    ...(options.switchWorkspace ? { switchWorkspace: options.switchWorkspace } : {}),
  };
}

export interface RemoteCommandDepsSource {
  isNotifyOn(chatId: string): boolean;
  setNotify(chatId: string, on: boolean): void;
  isMirrorOn(chatId: string): boolean;
  setMirror(chatId: string, on: boolean): void;
  /** Read at resume time, not captured at dispatch: options can change in between. */
  promptDeps: () => RemotePromptAdmissionDeps & {
    restoreConversation: (conversationId: string) => Promise<unknown>;
  };
}

export interface RemoteCommandDeps {
  channel: RemoteCommandContext['channel'];
  store: RemoteCommandContext['store'];
  host: RemoteCommandContext['host'];
  signal: AbortSignal;
  commandCleanup: CommandCleanupScheduler;
  options: () => RemoteControllerOptions;
  totpEnrolled: NonNullable<RemoteCommandContext['totpEnrolled']>;
  contactCommands?: RemoteCommandContext['contactCommands'];
}

export function buildRemoteCommandDeps(
  deps: RemoteCommandDeps,
  event: Extract<RemoteInboundEvent, { kind: 'text' }>,
  source: RemoteCommandDepsSource,
): RemoteCommandContext {
  const options = deps.options();
  return {
    channel: deps.commandCleanup.trackReplies(deps.channel, event.text),
    store: deps.store,
    host: deps.host,
    signal: deps.signal,
    commandCleanup: deps.commandCleanup,
    // Read through deps.options() rather than the `options` captured above, so
    // a command running after a config reload reports through the current
    // options object — the same reason every other option here is read live.
    onError: (message) => deps.options().onError?.(message),
    inactivityTimeoutMinutes: options.inactivityTimeoutMinutes ?? 30,
    rateLimitPerMinute: options.rateLimitPerMinute,
    modelEntries: options.modelEntries,
    ...(options.getLatestModelSpeed ? { getLatestModelSpeed: options.getLatestModelSpeed } : {}),
    ...(options.configPath ? { configPath: options.configPath } : {}),
    ...(options.isModelLoaded ? { isModelLoaded: options.isModelLoaded } : {}),
    workspaceAliases: options.workspaceAliases,
    totpEnrolled: deps.totpEnrolled,
    ...workspaceContextOf(options),
    notifyMute: {
      get: (chatId) => source.isNotifyOn(chatId),
      set: (chatId, on) => source.setNotify(chatId, on),
    },
    mirrorToggle: {
      get: (chatId) => source.isMirrorOn(chatId),
      set: (chatId, on) => source.setMirror(chatId, on),
    },
    ...(options.switchWorkspace ? { switchWorkspace: options.switchWorkspace } : {}),
    ...(options.setInactivityTimeout ? { setInactivityTimeout: options.setInactivityTimeout } : {}),
    ...(options.setRateLimit ? { setRateLimit: options.setRateLimit } : {}),
    ...(options.reloadWindow ? { reloadWindow: options.reloadWindow } : {}),
    ...(options.voiceToggle ? { voiceToggle: options.voiceToggle } : {}),
    ...(options.jobs ? { jobs: options.jobs } : {}),
    ...(deps.contactCommands ? { contactCommands: deps.contactCommands } : {}),
    mediaCommands: {
      enabled: options.mediaEnabled === true,
      setupText: options.mediaSetupText ?? 'Media setup status is unavailable in this window.',
      queue: (event, text, dedupKey, kind) =>
        admitRemotePrompt(
          event,
          text,
          dedupKey,
          source.promptDeps(),
          undefined,
          (prompt, attachments) => {
            const eligible = attachments.filter((attachment) =>
              kind === 'video'
                ? attachment.mediaType.startsWith('image/')
                : attachment.mediaType.startsWith('audio/'),
            );
            if (eligible.length === 0) return prompt;
            return [
              prompt,
              'Telegram input file in this workspace:',
              ...eligible.map(
                (attachment) =>
                  `- .forge/remote-inbox/${attachment.relativePath} (${attachment.mediaType})`,
              ),
            ].join('\n');
          },
        ),
    },
    resumeCurrent: (resumeEvent, resumeDedupKey) =>
      resumeRemoteConversation(resumeEvent, resumeDedupKey, source.promptDeps()),
  };
}
