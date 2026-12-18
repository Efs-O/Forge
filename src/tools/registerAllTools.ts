import * as vscode from 'vscode';
import type { ToolHandlerContext, ToolRegistry } from './ToolRegistry';
import { makeReadFileTool, makeWriteFileTool, makeGetEditorContextTool } from './builtinTools';
import { makeFindFilesTool } from './dirTools';
import { makeSearchCodeTool } from './searchCodeTool';
import { makeListDirectoryTool } from './listDirectoryTool';
import { makeCodeIntelTool } from './codeIntelTool';
import { makeApplyCodeActionTool } from './codeActionTools';
import { makeEditNotebookCellTool, makeReadNotebookTool } from './notebookTools';
import {
  makeShowDiffTool,
  makeOpenFileTool,
  makeNotifyUserTool,
  makeShowNotificationTool,
  makeOpenUrlTool,
} from './uxTools';
import { makeCopyToClipboardTool, makeReadClipboardTool } from './clipboardTools';
import { makeAskUserTool } from './askUserTool';
import { makeLoadSkillTool } from './loadSkillTool';
import { PowerControl } from '../system/PowerControl';
import { makeGetPowerInfoTool, makeScheduleWakeTool, makeSleepComputerTool } from './powerTools';
import { makeWebFetchTool } from './fetchTool';
import { makeWebSearchTool } from './searchTool';
import {
  makeRememberTool,
  makeRecallTool,
  makeListMemoriesTool,
  makeForgetTool,
} from './memoryTools';
import { makeEditFileTool } from './editFileTool';
import { makeMoveFileTool, makeDeleteFileTool, makeRenameSymbolTool } from './fileEditTools';
import { makeFormatFileTool } from './formatFileTool';
import { bundledRipgrepDir } from './RipgrepResolver';
import { makeShellTool } from './shellTool';
import { makeSystemStatusTool } from './systemStatusTool';
import { makeLoadToolGroupTool } from './toolGroupTools';
import { freeingForCall, type MediaFreeingWiring, type MediaToolDeps } from './media/mediaToolDeps';
import type { MediaGpuFreeingResult } from './media/mediaGpuFreeing';
import { makeManageJobsTool } from './jobTools';
import { makeAskAgentTool } from './askAgentTool';
import { makeListAgentTargetsTool } from './listAgentTargetsTool';
import { makeMessageChatTool } from './messageChatTool';
import { peerContextFor } from './messageChatPeers';
import { makeReadToolResultTool } from './toolResultTools';
import { makeUpdatePlanTool } from './planTools';
import { makeGitReadTool } from './gitReadTool';
import { makeBranchTool, makeStageTool, makeCommitTool, makeRestoreFileTool } from './gitTools';
import { makeSearchCodebaseTool } from './semanticSearchTool';
import { makeApplyLineEditsTool } from './structuredEditTool';
import { windowWorkspaceRoot } from '../util/WorkspacePaths';
import { currentWorkFolder, WORK_FOLDER_EXCLUDED_TOOLS } from '../util/workFolderScope';
import { makeViewImageTool } from './imageTool';
import { makeExportDocumentTool } from './exportDocumentTool';
import { makeSendFileTool } from './sendFileTool';
import { makeWaitTool } from './waitTool';
import { makeViewVideoTool } from './videoTool';
import { makeGenerateImageTool } from './imageGeneration/generateImageTool';
import { makeUpscaleImageTool, upscaleConfigFor } from './imageGeneration/upscaleImageTool';
import { makeRemoteMediaTools, remoteMediaActiveFor } from './remoteMedia/remoteMediaTools';
import { makeSetCheckinTool } from './setCheckinTool';
import { makeRenderHtmlToImageTool } from './renderHtmlToImageTool';
import { makeGenerateMusicTool } from './media/generateMusicTool';
import { makeGenerateVideoTool } from './media/generateVideoTool';
import { SdServerRegistry } from '../backend/sdServerRegistry';
import { makeImageSearchTool } from './imageSearch/imageSearchTool';
import { makeBrowserTools } from './browser/browserTools';
import { makeDesktopTools } from './desktop/desktopTools';
import { makeExecutionTool } from './backgroundExecutionTools';
import { makeAgentBoardTools } from './agentBoardTools';
import {
  createBoardCliWaker,
  findRecordedSessionInFacade,
} from '../agentMesh/board/agentBoardCliWake';
import { makeAskAgentRuntime } from '../agentMesh/links/askAgentRuntime';
import { AgentBoardStore, agentBoardKey } from '../agentMesh/board/agentBoardStore';
import { busPaths } from '../agentMesh/bus/agentBus';
import { makeNotifyOwner } from '../backend/agentNotifyRoute';
import { defaultOutboxDir } from '../jobs/JobOutbox';

import { makeAllowCliAgents } from '../jobs/cliAgentGate';
import { logDetachedRejection } from '../util/detachedPromise';
import { getLogger } from '../util/logger';
import {
  buildToolRegistrationSteps,
  type RegisterAllToolsOptions,
  type ToolRegistrationSteps,
} from './registerAllToolsContext';

export function isToolAdvertisedInCurrentWorkFolder(name: string): boolean {
  return !(currentWorkFolder() && WORK_FOLDER_EXCLUDED_TOOLS.has(name));
}

/** v0.1 builtins: read a file, look at the editor, and the four render/deliver
 *  tools that need no config block to exist. */
function registerBuiltinFileTools(ctx: ToolRegistrationSteps): void {
  const {
    registry,
    secretDeps,
    getConfig,
    pdfPageRenderer,
    notifications,
    extraRoots,
    guarded,
    lengthWarning,
    watchProblems,
  } = ctx;
  registry.register(makeReadFileTool(secretDeps));
  registry.register(makeViewImageTool(getConfig, pdfPageRenderer));
  // Registered unconditionally, unlike generate_image: send_file reads a file
  // and delivers it, so it needs no config block to exist — the same reasoning
  // as view_image two lines up. Gating it on getConfig would silently drop the
  // tool wherever that getter is not supplied. `notifications` is a required
  // argument of this signature, so the delivery dependency is always present.
  registry.register(
    makeSendFileTool({ ...(getConfig ? { getConfig } : {}), notifications, extraRoots }),
  );
  // Registered unconditionally, beside send_file: it needs no config block to
  // exist. `browser.channel` is read to locate the binary and falls back to
  // 'chrome', and a missing binary errors at call time naming the fix. It is
  // deliberately NOT gated by permissions.browser.enabled -- that gate is for
  // interactive browsing, and this is a render engine (headless, JS disabled,
  // network blocked, per-call). See docs/plans/SEND_FILE_AND_RENDER_HTML_PLAN.md.
  registry.register(
    makeRenderHtmlToImageTool({
      ...(getConfig ? { getConfig } : {}),
      notifications,
    }),
  );
  // Registered unconditionally: getConfig is optional on this signature, and
  // gating on it would silently drop the tool wherever it is not supplied.
  registry.register(makeViewVideoTool(getConfig ? () => getConfig().video : undefined));
  registry.register(guarded(makeWriteFileTool(extraRoots, lengthWarning, watchProblems)));
  registry.register(makeGetEditorContextTool());
}

/** v0.5 read-only: the tools that change nothing on disk, plus `ask_user`,
 *  `load_skill` and `notify_user`, which sit here for the historical reason the
 *  version note carries. */
function registerReadOnlyTools(ctx: ToolRegistrationSteps): void {
  const { registry, secretDeps, indexManager, questions, skills, notifications } = ctx;
  registry.register(makeListDirectoryTool());
  registry.register(makeFindFilesTool());
  registry.register(makeSearchCodeTool(undefined, secretDeps));
  registry.register(makeReadToolResultTool());
  registry.register(makeUpdatePlanTool());
  registry.register(makeSearchCodebaseTool(indexManager));
  registry.register(makeCodeIntelTool());
  registry.register(makeReadNotebookTool());
  registry.register(makeShowDiffTool());
  registry.register(makeOpenFileTool());
  registry.register(makeAskUserTool(questions));
  // Skills: eager and ungrouped, beside `ask_user` (`lazyToolGroups.ts`'s
  // membership map deliberately has no entry for it). A skill the model cannot
  // see cannot be asked for, and its catalog line is already in the prompt, so
  // holding this tool back would make half the catalog unreachable for a
  // `load_tool_group` round. Ungrouped means the schema is on every turn when
  // skills are on -- which is why `skills.enabled: false` opts out of the schema.
  registry.register(
    makeLoadSkillTool(
      skills ?? {
        isEnabled: () => true,
        listCatalogEntries: () => [],
        loadSkillByName: async () => null,
      },
    ),
  );
  registry.register(makeNotifyUserTool(notifications));
}

/** Power, wait, notification, clipboard, the two web tools, the memory tools,
 *  and web search — the system surface, registered while its dependency exists. */
function registerSystemAndWebTools(ctx: ToolRegistrationSteps): void {
  const {
    registry,
    exfilTaint,
    getConfig,
    extraRoots,
    secrets,
    searchConfig,
    workspaceState,
    onForgetMemory,
  } = ctx;
  // Power control. One PowerControl instance for all three: it is stateless,
  // and a second one would be a second owner of the same spawn sites.
  const power = new PowerControl();
  registry.register(makeGetPowerInfoTool(power));
  registry.register(makeScheduleWakeTool(power));
  registry.register(makeSleepComputerTool(power));
  registry.register(makeWaitTool());
  registry.register(makeShowNotificationTool());
  registry.register(makeCopyToClipboardTool());
  registry.register(makeReadClipboardTool());
  registry.register(
    makeOpenUrlTool({ exfilTaint, ...(getConfig ? { getConfig } : {}), extraRoots }),
  );
  registry.register(makeWebFetchTool({ exfilTaint, ...(getConfig ? { getConfig } : {}) }));
  registry.register(makeRememberTool(workspaceState));
  registry.register(makeRecallTool(workspaceState));
  registry.register(makeListMemoriesTool(workspaceState));
  registry.register(makeForgetTool(workspaceState, onForgetMemory));
  if (searchConfig) {
    registry.register(makeWebSearchTool(secrets, searchConfig));
  }
}

/** v0.6 write tools: every file-mutating tool, each wrapped in the owner-only
 *  and work-folder guards. */
function registerFileWriteTools(ctx: ToolRegistrationSteps): void {
  const {
    registry,
    extraRoots,
    lengthWarning,
    watchProblems,
    guarded,
    getConfig,
    messageChatSidebar,
  } = ctx;
  registry.register(
    guarded(
      makeExportDocumentTool({
        ...(getConfig ? { getConfig } : {}),
        extraRoots,
        clankerMode: (conversationId) =>
          messageChatSidebar?.()?.getHostFacade().clankerMode(conversationId) ?? false,
      }),
    ),
  );
  registry.register(guarded(makeEditFileTool(extraRoots, lengthWarning, watchProblems)));
  registry.register(guarded(makeApplyLineEditsTool(extraRoots, lengthWarning, watchProblems)));
  registry.register(guarded(makeMoveFileTool(extraRoots)));
  registry.register(guarded(makeDeleteFileTool(extraRoots)));
  registry.register(guarded(makeFormatFileTool(extraRoots)));
  registry.register(guarded(makeRenameSymbolTool(extraRoots)));
  registry.register(guarded(makeApplyCodeActionTool(extraRoots)));
  registry.register(guarded(makeEditNotebookCellTool()));
}

/** v0.7 exec + git: the shell (with the same owner-only wall, as a
 *  classification rather than a wrapper), background execution, system status,
 *  and the five git tools. */
function registerExecAndGitTools(ctx: ToolRegistrationSteps): void {
  const {
    registry,
    exfilTaint,
    getConfig,
    messageChatSidebar,
    secretDeps,
    backendProcesses,
    guarded,
    ownerOnly,
  } = ctx;
  registry.register(
    makeShellTool({
      exfilTaint,
      ...(getConfig ? { getConfig } : {}),
      clankerMode: (conversationId) =>
        messageChatSidebar?.()?.getHostFacade().clankerMode(conversationId) ?? false,
      ripgrepDir: () => bundledRipgrepDir(vscode.env.appRoot),
      // Shell writes, copies, moves and removals can reach the same protected paths.
      // Refused as a `refused`
      // classification, so `autoApproveIf` answers it and no card is raised in
      // any mode, and the handler throws the rule's own text.
      ownerOnly: () => ownerOnly().roots,
    }),
  );
  registry.register(makeExecutionTool());
  registry.register(makeSystemStatusTool(backendProcesses ? { backendProcesses } : {}));
  registry.register(makeGitReadTool(secretDeps));
  registry.register(makeBranchTool());
  registry.register(makeStageTool());
  registry.register(makeCommitTool());
  registry.register(guarded(makeRestoreFileTool()));
}

/** The image tools and the `sd-server` children they dispatch to. Returns the
 *  server registry so `registerAllTools` can hand it back for disposal on
 *  deactivate, and the media tools below can read the same handles. */
function registerImageTools(ctx: ToolRegistrationSteps): SdServerRegistry | undefined {
  const { registry, getConfig, secrets, notifications, resolveChatAttachment } = ctx;
  // F-22 (2026-12-14): the free-on-refusal seam for the image tools, wired from
  // the same lifecycle the media tools use, through the same helper they use —
  // `freeingForCall` owns which own-model guards apply, so a second copy of the
  // wiring cannot drift from them. Absent (no media wiring) = gate only, exactly
  // today's behaviour.
  const mediaWiring = ctx.mediaTools;
  const freeingWiring: MediaFreeingWiring | undefined =
    mediaWiring && getConfig ? { lifecycle: mediaWiring.lifecycle, getConfig } : undefined;
  const freeCardsForMedia = freeingWiring
    ? async (
        cards: readonly number[],
        context: ToolHandlerContext | undefined,
        signal?: AbortSignal,
      ): Promise<MediaGpuFreeingResult> =>
        freeingForCall(freeingWiring, context).free(cards, signal)
    : undefined;
  // Self-suppressing until config.yaml has an image_generation block, so a
  // config without one keeps the tool list -- and the KV prefix -- unchanged.
  //
  // The `sd-server` children are built here, beside the tool that dispatches to
  // them, and returned: `registerAllTools` is called once per activation and the
  // tool reads the live config through `getConfig`, so a config reload never
  // re-registers the tool. The registry is what makes ledger row 1 true -- the
  // caller disposes it on deactivate and calls `applyForgeConfig` on reload, so
  // removing or editing an `sdcpp` backend stops its process instead of leaking
  // a server that holds VRAM forever.
  let sdServers: SdServerRegistry | undefined;
  if (getConfig) {
    sdServers = new SdServerRegistry(getConfig());
    // A laptop whose images are rendered on its desktop takes these two tool
    // names from the local ones: the registry refuses a duplicate name, so the
    // remote variants are registered INSTEAD. They stay out of the model's list
    // until the desktop answers its media capabilities — their `advertise`
    // predicate — which is why the fetch below is not awaited.
    const remoteMedia = remoteMediaActiveFor(getConfig())
      ? makeRemoteMediaTools({ getConfig })
      : undefined;
    if (!remoteMedia) {
      registry.register(
        makeGenerateImageTool({
          getConfig,
          secrets,
          notifications,
          sdServers: () => sdServers?.handles() ?? new Map(),
          ...(freeCardsForMedia ? { freeCardsForMedia } : {}),
        }),
      );
    }
    // Same self-suppression, keyed on an image_search block.
    registry.register(
      makeImageSearchTool({
        getConfig,
        secrets,
        notifications,
        ...(resolveChatAttachment ? { resolveAttachment: resolveChatAttachment } : {}),
      }),
    );
    // Registered ONLY when `image_generation.upscale` is configured — not merely
    // self-suppressing — because one more tool is a schema on every turn and a
    // cold re-prefill when the list changes (plan §4c "Tool budget"). A config
    // without the block never sees its tokens. The tool also carries an
    // `advertise` predicate: `registerAllTools` runs once per activation, so
    // that is what suppresses it after the owner deletes the block and reloads
    // config.yaml without reloading the window.
    if (upscaleConfigFor(getConfig()) && !remoteMedia) {
      registry.register(
        makeUpscaleImageTool({
          getConfig,
          notifications,
          ...(freeCardsForMedia ? { freeCardsForMedia } : {}),
        }),
      );
    }
    if (remoteMedia) {
      for (const tool of remoteMedia.tools) registry.register(tool);
      logDetachedRejection(remoteMedia.refresh(), 'tools: refresh remote media');
    }
  }
  return sdServers;
}

/** Persistent agent jobs (B2). */
function registerJobTools(ctx: ToolRegistrationSteps): void {
  const { registry, jobs, getConfig } = ctx;
  // Self-suppressing until a `jobs:` block is
  // present, so a config without one keeps the tool list unchanged. The tool
  // needs `getConfig` for its advertise predicate, so it is registered only
  // when both the jobs wiring and a config getter are supplied.
  if (jobs && getConfig) {
    registry.register(
      makeManageJobsTool({
        store: jobs.store,
        getConfig,
        ...(jobs.hostFacade ? { hostFacade: jobs.hostFacade } : {}),
        ...(jobs.configPath ? { allowCliAgents: makeAllowCliAgents(jobs.configPath) } : {}),
      }),
    );
  }
}

/** Agent messaging: `message_chat`, the agent-board tools that wake through
 *  its send path, `list_agent_targets` and `ask_agent`. */
function registerAgentMessagingTools(ctx: ToolRegistrationSteps): void {
  const { registry, messageChatSidebar, getConfig, getBackendPool, getSelfWindow, exfilTaint } =
    ctx;
  // Self-suppressing until `agent_bus.enabled`, so a config
  // without it keeps the tool list unchanged. The board wake shares its send
  // path and per-sender counters instead of maintaining another chat map.
  const messageChatTool = makeMessageChatTool({
    getSidebar: messageChatSidebar ?? (() => undefined),
    ...(getConfig ? { getConfig } : {}),
    ...(getBackendPool ? { getBackendPool } : {}),
    // This window's bus address, gated on `agent_bus.enabled` exactly as the
    // tool's own fallback was: nothing published here, or the config off,
    // leaves every peer branch closed.
    getPeerContext: () => peerContextFor(getConfig, getSelfWindow?.()),
    exfilTaint,
  });
  registry.register(messageChatTool);
  if (getConfig) {
    let boardStore: Promise<AgentBoardStore> | undefined;
    const boardCliWaker = createBoardCliWaker({
      runtime: makeAskAgentRuntime({ getConfig }),
      getConfig,
      workspaceRoot: windowWorkspaceRoot(),
      findRecordedSession: (agent, sessionId) =>
        findRecordedSessionInFacade(messageChatSidebar?.()?.getHostFacade(), agent, sessionId),
    });
    for (const boardTool of makeAgentBoardTools({
      getConfig,
      getStore: () => {
        boardStore ??= (async () => {
          const root = windowWorkspaceRoot();
          if (!root) throw new Error('No workspace folder open for the agent board.');
          return new AgentBoardStore({ root: busPaths().root, board: await agentBoardKey(root) });
        })().catch((error: unknown) => {
          boardStore = undefined;
          throw error;
        });
        return boardStore;
      },
      wake: (target, text, context) =>
        context?.conversationId
          ? messageChatTool.boardWake(target, text, context.conversationId, context.abortSignal)
          : Promise.resolve('Error: board_post requires an active chat turn.'),
      wakeCli: (store, senderConversationId) =>
        boardCliWaker({
          store,
          onNotice: (notice) => {
            const sidebar = messageChatSidebar?.();
            if (!sidebar) {
              getLogger().warn(
                `[board] could not deliver board notice to ${senderConversationId}: sidebar unavailable`,
              );
              return;
            }
            logDetachedRejection(
              sidebar.deliverChatMessage(notice, senderConversationId).then((delivery) => {
                if (delivery.kind === 'refused') {
                  getLogger().warn(
                    `[board] board notice delivery to ${senderConversationId} refused: ${delivery.error}`,
                  );
                }
              }),
              `board: deliver notice to ${senderConversationId}`,
            );
          },
        }),
      getChatTitle: (conversationId) =>
        messageChatSidebar?.()
          ?.getHostFacade()
          .status()
          .conversations.find((conversation) => conversation.id === conversationId)?.title,
      ...(getConfig
        ? {
            notifyOwner: async (text: string) =>
              makeNotifyOwner(getConfig, defaultOutboxDir())('agent-board', text),
          }
        : {}),
    }))
      registry.register(boardTool);
    registry.register(makeListAgentTargetsTool(getConfig));
    registry.register(
      makeAskAgentTool({
        getConfig,
        getStarter: () => messageChatSidebar?.()?.startAgentAsk,
      }),
    );
  }
}

/** The model's own check-in timer. */
function registerCheckinTool(ctx: ToolRegistrationSteps): void {
  const { registry, getConfig } = ctx;
  // Always registered; its `advertise` predicate
  // reads the live config, so the tool is offered only while the
  // `elapsed_time_note` block exists and a config without it never pays the
  // schema. Registering only when the block existed at activation meant adding
  // the block later did nothing until a window reload.
  if (getConfig) {
    registry.register(makeSetCheckinTool({ getConfig }));
  }
}

/** Browser and desktop tools (plan §4.2). */
function registerBrowserAndDesktopTools(ctx: ToolRegistrationSteps): void {
  const { registry, getConfig } = ctx;
  // Registered when a config getter exists; the
  // `browser` permission (deny-by-default) filters advertisement and dispatch, so
  // a config without `permissions.browser.enabled` advertises none of them and
  // the native prefix stays byte-identical for existing users.
  if (getConfig) {
    for (const tool of makeBrowserTools(getConfig)) registry.register(tool);
    // Desktop tools (plan §4.2): same pattern; `desktop` permission +
    // `advertise: isWin` (B7) filter advertisement and dispatch.
    for (const tool of makeDesktopTools(getConfig)) registry.register(tool);
  }
}

/** The shipped media renderers (docs/plans/MEDIA_SHIPPED_PLAN.md §1), sharing
 *  the `sd-server` handles the image tools built. */
function registerShippedMediaTools(
  ctx: ToolRegistrationSteps,
  sdServers: SdServerRegistry | undefined,
): void {
  const { registry, mediaTools, getConfig, notifications } = ctx;
  // Registered
  // ONLY while `media.enabled` is true: a config without media pays no schema,
  // and each tool also carries an `advertise` predicate so turning media off in
  // a reloaded config hides it without a window reload. They are appended after
  // the image tools and before `load_tool_group`, keeping the native prefix
  // byte-identical for existing users.
  if (mediaTools && getConfig) {
    const mediaDeps: MediaToolDeps = {
      getConfig,
      adaptersDir: mediaTools.adaptersDir,
      lifecycle: mediaTools.lifecycle,
      deliverMediaFile: async (event) => {
        const result = await notifications.deliverFile({
          conversationId: event.conversationId,
          text: event.text,
          mediaFile: {
            kind: event.kind,
            workspacePath: event.workspacePath,
            ...(event.previewPath ? { previewPath: event.previewPath } : {}),
          },
        });
        // The refusal reason travels with the count: a run that told the chat "no
        // remote chat is watching" when it was this turn's file limit that stopped
        // the send would be telling the same class of lie the discarded count did.
        return result.kind === 'queued'
          ? { chats: result.chats }
          : { chats: 0, reason: result.reason };
      },
      // A staged run that dies before its render stage has no completion notice
      // to carry its failure, so it says so through the same text path (BL-033).
      notifyChainFailure: async (event) => {
        await notifications.notify({
          conversationId: event.conversationId,
          text:
            `Forge: media run ${event.runId} did not finish — ${event.reason}. ` +
            `Run folder: ${event.runDir}.`,
        });
      },
      ...(getConfig().image_generation
        ? { sdServers: () => sdServers?.handles() ?? new Map() }
        : {}),
    };
    if (getConfig().media?.enabled) {
      registry.register(makeGenerateVideoTool(mediaDeps));
      registry.register(makeGenerateMusicTool(mediaDeps));
    }
  }
}

/** `load_tool_group`, registered last so the tool list above it — the native
 *  prefix the KV cache holds — stays byte-identical. */
function registerLoadToolGroupTool(ctx: ToolRegistrationSteps): void {
  const { registry, lazyToolGroups } = ctx;
  // Registered last, and self-suppressing until a lazy group is actually
  // bridged in: definitions() follows insertion order, so appending here
  // leaves the native prefix above byte-identical for the KV cache.
  registry.register(
    makeLoadToolGroupTool(lazyToolGroups, (name) => {
      const tool = registry.get(name);
      return (
        tool !== undefined &&
        isToolAdvertisedInCurrentWorkFolder(name) &&
        (tool.advertise === undefined || tool.advertise())
      );
    }),
  );
}

export function registerAllTools(
  registry: ToolRegistry,
  options: RegisterAllToolsOptions,
): SdServerRegistry | undefined {
  const ctx = buildToolRegistrationSteps(registry, options);
  // The order below is the tool list's order, and the KV cache cares about it:
  // each step registers its family in the order the families were registered
  // before this split, and `load_tool_group` still goes last.
  registerBuiltinFileTools(ctx);
  registerReadOnlyTools(ctx);
  registerSystemAndWebTools(ctx);
  registerFileWriteTools(ctx);
  registerExecAndGitTools(ctx);
  const sdServers = registerImageTools(ctx);
  registerJobTools(ctx);
  registerAgentMessagingTools(ctx);
  registerCheckinTool(ctx);
  registerBrowserAndDesktopTools(ctx);
  registerShippedMediaTools(ctx, sdServers);
  registerLoadToolGroupTool(ctx);
  return sdServers;
}
