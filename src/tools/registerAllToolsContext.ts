/**
 * What `registerAllTools` is wired from, and the guards and live config reads
 * it derives from that wiring once, so no tool family re-derives them.
 *
 * Split out of `registerAllTools.ts` for the clone-ready function wave
 * (`docs/plans/CLONE_READY_PLAN.md`, set T3): that file was 407 code lines
 * before the split and 490 after one registration step per tool family, so the
 * option bag and the derived wiring moved here and the registration order
 * stayed where a reader checks it. Nothing here changed text, order or side
 * effect.
 */

import type * as vscode from 'vscode';
import type { RegisteredTool, ToolRegistry } from './ToolRegistry';
import type { SearchConfig, ForgeConfig } from '../config/types';
import type { LoadSkillProvider } from './loadSkillTool';
import type { IBackendPool } from '../backend/poolTypes';
import type { StartAgentAsk } from '../agentMesh/links/pendingAgentAsks';
import type { MessageChatSidebar } from './messageChatTool';
import type { SelfWindow } from '../agentMesh/bus/selfWindow';
import type { IndexManager } from '../search/IndexManager';
import type { JobStore } from '../jobs/JobStore';
import type {
  HostActivity,
  HostConversations,
  HostContext,
  HostSending,
} from '../sidebar/hostFacadeRoles';
import type { PdfPageRenderer } from './imageTool';
import type { MediaModelLifecycle } from './media/mediaGpuFreeing';
import type { BackendProcess } from '../system/SystemReport';
import type { UserQuestionService } from '../sidebar/UserQuestionService';
import type { UserNotificationService } from '../sidebar/UserNotificationService';
import type { ExfilTaintStore } from './exfilTaint';
import type { LazyToolGroupState } from './lazyToolGroups';
import { makeProblemWatcher } from './editDiagnostics';
import { ownerOnlySetFor, type OwnerOnlySet } from './ownerPaths';
import { applyOwnerOnlyWriteGuard } from './ownerPathsWriteGuard';
import { applyWorkFolderWriteGuard } from './workFolderWriteGuard';
import { openForgeFileRoots } from './ownerPathsOpen';
import { windowWorkspaceRoot } from '../util/WorkspacePaths';

/** Everything the tool set is wired from beyond the registry it fills: the two
 *  VS Code stores, the search and index services, the question and notification
 *  routes, and the optional seams a benchmark or audit host leaves out. */
export interface RegisterAllToolsOptions {
  exfilTaint: ExfilTaintStore;
  lazyToolGroups: LazyToolGroupState;
  workspaceState: vscode.Memento;
  secrets: vscode.SecretStorage;
  searchConfig: SearchConfig | undefined;
  indexManager: IndexManager;
  questions: UserQuestionService;
  notifications: UserNotificationService;
  getConfig?: (() => ForgeConfig) | undefined;
  backendProcesses?: (() => readonly BackendProcess[]) | undefined;
  resolveChatAttachment?: ((relativePath: string) => string) | undefined;
  jobs?:
    | {
        store: JobStore;
        hostFacade: () =>
          | (HostConversations & HostSending & HostContext & HostActivity)
          | undefined;
        /** The active config.yaml, for the owner-only guard below and
         *  `manage_jobs`' CLI-agent allowance. */
        configPath?: string | undefined;
      }
    | undefined;
  onForgetMemory?: ((key: string) => void) | undefined;
  /** The sidebar, for `message_chat` and `ask_agent`'s background starter. */
  messageChatSidebar?:
    | (() => (MessageChatSidebar & { startAgentAsk: StartAgentAsk }) | undefined)
    | undefined;
  /** This window's backend pool, for `message_chat action:new`'s model-slot
   *  read. Absent means the tool asks nothing of a slot table. */
  getBackendPool?: () => IBackendPool | undefined;
  /** This window's address on the agent bus, for `message_chat`'s peer
   *  branches. `vscode/agentMessagingSetup.ts` publishes it once the bus is
   *  mounted, so the composition root hands this as a getter. Absent means no
   *  bus here, which is the single-window behaviour `message_chat` had before
   *  cross-window messaging existed. */
  getSelfWindow?: () => SelfWindow | undefined;
  /**
   * The skills service (`src/skills/skillsService.ts`): the roots, the frozen
   * catalog and the reader behind `load_skill`. Optional because the benchmark
   * tool host and the audit registry build a registry without one; unwired, the
   * tool still answers, and answers the same way a user with skills on and
   * nothing installed does — "no skills installed".
   */
  skills?: LoadSkillProvider | undefined;
  pdfPageRenderer?: PdfPageRenderer | undefined;
  /**
   * The shipped media renderers: the adapters folder inside this extension's
   * install, and the model-lifecycle seam (loaded models, busy state, the
   * control server's unload) the tools drive to free a GPU. Supplied by
   * `vscode/toolActivationSetup.ts`, which owns both the pool and the extension
   * path; absent, no media tool is registered at all.
   */
  mediaTools?: { adaptersDir: string; lifecycle: MediaModelLifecycle } | undefined;
}

/** The registry being filled, the wiring `registerAllTools` was handed, and the
 *  guards and live config reads derived once here so no tool family re-derives
 *  them. Each registration step takes this one record and reads the fields its
 *  own tools take; `guarded` is the owner-only + work-folder wrapper every
 *  file-mutating tool gets, and `ownerOnly` is read per call rather than per
 *  registration. */
export function buildToolRegistrationSteps(
  registry: ToolRegistry,
  options: RegisterAllToolsOptions,
) {
  const { exfilTaint, getConfig, jobs } = options;
  // config.yaml `extra_file_roots`: absolute folders outside the workspace that
  // delete_file and every file-writing tool may also reach. A getter, so a
  // config reload applies without re-registering the tools.
  const extraRoots = (): readonly string[] => [
    ...(getConfig?.().extra_file_roots ?? []),
    ...openForgeFileRoots(),
  ];
  // `tools.file_length_warning`, read live for the same reason: a config edit
  // changes the threshold without re-registering the tools. Absent block = off,
  // so a workspace that never set it gets the results it always got.
  const lengthWarning = () => getConfig?.().tools?.file_length_warning;
  // `tools.edit_diagnostics`, read live for the same reason. ON when absent —
  // the one `tools:` block that is, because two seconds per edit was priced
  // against the 271 `tsc`/`eslint` shell rounds the note replaces (`
  // editDiagnostics.ts`). A host with no language services gets a no-op watcher
  // from the same call, so the benchmark tool host waits for nothing and appends
  // nothing. `enabled: false` restores the write results these tools produced
  // before registration was centralized.
  const watchProblems = makeProblemWatcher({
    settings: () => getConfig?.().tools?.edit_diagnostics,
  });
  const secretDeps = { exfilTaint, ...(getConfig ? { getConfig } : {}) };
  /**
   * The paths an agent may not change: the config file this window loaded, the
   * workspace's `.forge/config.yaml`, and everything under `~/.forge/`
   * (`ownerPaths.ts`, Lane A of `docs/plans/OWNER_GUARDS_PLAN.md` item 4). Every
   * file-mutating tool below is wrapped to refuse one, in every mode, before any
   * card. Read per call rather than once at registration, because a workspace
   * folder can appear after activation and a wrapped tool must not refuse a path
   * it was never shown.
   *
   * Deliberately NOT wrapped, each one checked: `manage_jobs` writes `~/.forge/jobs/<id>.json` as its own state, and the
   * image tools declare no paths. Refusing those would refuse a feature, not a
   * risk — the guard is about an agent rewriting the rules it is judged by.
   * The config path comes from `jobs.configPath`, the same value extension.ts
   * threads to the jobs tools. It matters only while the policy file is
   * absent: `ownerOnlySetFor` asks whether `~/.forge/policy.yaml` exists on every
   * call, from this closure, so the wall on `config.yaml` comes back the moment the
   * owner deletes that file and goes the moment it exists — with no window reload
   * and nothing cached between decisions.
   */
  const ownerOnly = (): OwnerOnlySet => {
    const root = windowWorkspaceRoot();
    return ownerOnlySetFor({
      ...(jobs?.configPath ? { configPath: jobs.configPath } : {}),
      ...(root ? { workspaceRoot: root } : {}),
    });
  };
  const guarded = (tool: RegisteredTool): RegisteredTool =>
    applyWorkFolderWriteGuard(applyOwnerOnlyWriteGuard(tool, ownerOnly));
  return {
    registry,
    ...options,
    extraRoots,
    lengthWarning,
    watchProblems,
    secretDeps,
    ownerOnly,
    guarded,
  };
}

export type ToolRegistrationSteps = ReturnType<typeof buildToolRegistrationSteps>;
