import { randomUUID } from 'crypto';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import { findConfigPath } from '../config/ConfigLoader';
import type { ForgeConfig } from '../config/types';
import { expandAlias, mergeGroupsIntoModel, splitModelProfile } from '../config/ConfigResolver';
import { JobStore } from '../jobs/JobStore';
import { JobScheduler } from '../jobs/JobScheduler';
import { isHomeWindow } from '../jobs/jobsHome';
import type { IBackendPool } from '../backend/poolTypes';
import { llamaBinaryImpact } from '../backend/restartBackend';
import { SharedRuntimeRegistry } from '../backend/SharedRuntimeRegistry';
import { clearWakesIfUnowned } from '../jobs/schedulerWakes';
import { PowerControl } from '../system/PowerControl';
import type { SidebarProvider } from '../sidebar/SidebarProvider';
import { forgeLocalRoot, modelPinnedBinaries } from '../jobs/actions/stagedBuild';
import { cliAgentSkip } from '../jobs/cliAgentGate';
import { jobDefaultModel } from '../config/jobsSchema';
import { extractZip, makeSetBinary, runCommand, sha256File } from '../jobs/actions/llamacppIo';
import { detectStaleBuild, showStaleBuildWarning } from './staleBuild';
import { getLogger } from '../util/logger';
import { logDetachedRejection } from '../util/detachedPromise';

/** Wire the lease-owned scheduler; when disabled, remove stale wake tasks only if no window holds the lease. */

export interface JobsSetup {
  /** The shared job store, so the `manage_jobs` tool edits the same files the scheduler watches. */
  readonly store: JobStore;
  /** Reconcile the recurring wake task after a config reload. */
  onConfigReloaded(): void;
  /** Stop the scheduler and release its lease; resolves once the release has run. */
  stop(): Promise<void>;
  dispose(): void;
}

function modelForGpuGate(
  config: ForgeConfig,
  name: string,
): ForgeConfig['models'][number] | undefined {
  const expanded = expandAlias(config, name);
  const { base } = splitModelProfile(expanded);
  const model = config.models.find((candidate) => candidate.name === base);
  return model ? mergeGroupsIntoModel(config, model) : undefined;
}

function buildSharedJobRunnerDeps(
  getConfig: () => ForgeConfig,
  sidebar: SidebarProvider,
  externalTurnHolds: SharedRuntimeRegistry,
  pool: IBackendPool | undefined,
) {
  return {
    host: () => sidebar.getHostFacade(),
    pool: () => pool,
    externalTurnHolds: () => externalTurnHolds.externalTurnHolders(),
    defaultModel: () => jobDefaultModel(getConfig()),
    // Asked at every job start. The toast is the wiring's side effect, so
    // the runner only has to prepend what comes back: a job that fails in a
    // window that has not been reloaded since an upgrade reports the real
    // cause, not the config error the old build produced.
    staleWindow: () => {
      const notice = detectStaleBuild();
      if (notice)
        logDetachedRejection(showStaleBuildWarning(notice), 'vscode: warn about a stale build');
      return notice;
    },
    gpuGate: {
      config: () => getConfig().jobs?.gpu_gate,
      model: (name: string) => modelForGpuGate(getConfig(), name),
      loadedModels: () => {
        const config = getConfig();
        return (pool?.loadedModelNames() ?? []).flatMap((name) => {
          const model = modelForGpuGate(config, name);
          return model ? [model] : [];
        });
      },
      runningEngines: async (signal?: AbortSignal) => {
        const config = getConfig();
        const names = (await pool?.runningExternalNames(signal)) ?? [];
        return names.flatMap((name) => {
          const model = modelForGpuGate(config, name);
          return model ? [model] : [];
        });
      },
      activeModel: () => getConfig().active_model ?? undefined,
    },
    cliAgentSkip: (model: string, at: number, late: boolean) =>
      cliAgentSkip(getConfig(), model, at, late),
    notifyLocal: (message: string) => void vscode.window.showInformationMessage(message),
    now: () => Date.now(),
  };
}

function buildLlamacppRunner(
  getConfig: () => ForgeConfig,
  sidebar: SidebarProvider,
  configPath: string,
) {
  return {
    localRoot: forgeLocalRoot(),
    getLlamacppConfig: () => {
      const c = getConfig();
      return {
        currentBinary: c.llama_server?.binary,
        modelBinaries: modelPinnedBinaries(c),
        embeddings: c.embeddings,
        llama_server: c.llama_server,
      };
    },
    runCommand,
    sha256File,
    extractZip,
    setBinary: makeSetBinary(configPath),
    restartModel: (modelName: string) => sidebar.restartModel(modelName),
    activeModel: () => getConfig().active_model ?? undefined,
    llamaBinaryImpact: (name: string) => llamaBinaryImpact(getConfig(), name),
  };
}

function buildJobScheduler(params: {
  context: vscode.ExtensionContext;
  getConfig: () => ForgeConfig;
  workspaceId: string;
  instanceId: string;
  sidebar: SidebarProvider;
  store: JobStore;
  power: PowerControl;
  externalTurnHolds: SharedRuntimeRegistry;
  pool: IBackendPool | undefined;
  configPath: string | undefined;
}): JobScheduler {
  const {
    context,
    getConfig,
    workspaceId,
    instanceId,
    sidebar,
    store,
    power,
    externalTurnHolds,
    pool,
    configPath,
  } = params;
  const shared = buildSharedJobRunnerDeps(getConfig, sidebar, externalTurnHolds, pool);
  return new JobScheduler({
    store,
    power,
    getConfig: () => {
      const jobs = getConfig().jobs;
      return {
        allowedHosts: jobs?.allowed_hosts ?? [],
        maxConcurrent: jobs?.max_concurrent ?? 2,
      };
    },
    getApprovalPolicy: () => getConfig().approvals,
    workspaceId,
    instanceId,
    leaseDirectory: store.root,
    notifyLocal: shared.notifyLocal,
    // Every report also lands in the job's own chat as a notice row, so the
    // window the owner reads shows what their phone showed them.
    postToJobChat: (conversationId, text) =>
      sidebar.getHostFacade().showConversationNotice(conversationId, text),
    busy: () => {
      // A turn streaming anywhere means the GPU is busy: a summarize must not
      // compete with a live chat, and sleep_if_idle must not suspend a box the
      // user is actively using.
      const { modelDemandConversationIds } = sidebar.getHostFacade().status();
      return modelDemandConversationIds.length > 0 ? 'model work is active' : undefined;
    },
    summarize: async (prompt) => sidebar.runPromptToMarkdown(prompt),
    // The agent-task runner (AGENT_TASK_JOBS_PLAN phase 3). Wired whenever a
    // host facade is available; the runner records a failed run when the
    // backend pool is absent. The config path is optional: without it the
    // step-7 rollback simply has nothing to restore.
    agentTask: {
      ...shared,
      store,
      power,
      outboxDir: store.outboxDir,
      busy: () => {
        const { modelDemandConversationIds } = sidebar.getHostFacade().status();
        return modelDemandConversationIds.length > 0 ? 'model work is active' : undefined;
      },
      ...(configPath ? { configPath } : {}),
    },
    // The `retitle` action: the daily pass that names the chats still called
    // after their first prompt. Wired only when this window has a workspace
    // and a storage folder, because both are what the scan reads.
    retitle: {
      ...shared,
      store,
      dirs: () => {
        const storageDir = context.storageUri?.fsPath;
        const workspacePath = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
        return storageDir && workspacePath
          ? {
              storageDir,
              logsDirectory: path.join(os.homedir(), '.forge', 'sessions'),
            }
          : undefined;
      },
      summarize: async (prompt, modelName) => sidebar.runPromptToMarkdown(prompt, { modelName }),
      outboxDir: store.outboxDir,
      busy: () => {
        const { streamingConversationIds } = sidebar.getHostFacade().status();
        return streamingConversationIds.length > 0 ? 'a turn is streaming' : undefined;
      },
    },
    // The only mutating action (B5). Wired only when a config path is known:
    // without it there is no `llama_server.binary` to switch, so a
    // llamacpp_update job records the change but does not mutate the machine.
    ...(configPath ? { llamacpp: buildLlamacppRunner(getConfig, sidebar, configPath) } : {}),
  });
}

function createJobsSetupController(params: {
  getConfig: () => ForgeConfig;
  workspaceId: string;
  instanceId: string;
  store: JobStore;
  power: PowerControl;
  makeScheduler: () => JobScheduler;
}): JobsSetup {
  const { getConfig, workspaceId, instanceId, store, power, makeScheduler } = params;
  const log = getLogger();
  let started = false;
  let scheduler: JobScheduler | undefined;
  let loggedNonHome = false;
  const reportNonHome = (): void => {
    const config = getConfig();
    const homeWorkspace = config.jobs?.home_workspace;
    if (loggedNonHome || homeWorkspace === undefined || isHomeWindow(config, workspaceId)) {
      return;
    }
    loggedNonHome = true;
    log.info(`jobs run in the window for ${homeWorkspace}; this window does not schedule`);
  };
  const startIfEnabled = (): void => {
    if (started || !isHomeWindow(getConfig(), workspaceId) || getConfig().jobs?.enabled !== true) {
      return;
    }
    started = true;
    const instance = makeScheduler();
    scheduler = instance;
    // Watch whether or not this window won the lease: the reconcile is a
    // no-op without it, and a non-owner that takes over later must not need
    // a second install.
    instance.watch();
    void instance.start().catch((err) => {
      started = false;
      void vscode.window.showErrorMessage(
        `Forge jobs scheduler failed to start: ${err instanceof Error ? err.message : String(err)}`,
      );
    });
  };
  // Jobs off here: remove a stale wake task, unless a live window owns it.
  const clearStaleWakes = (): Promise<void> =>
    !isHomeWindow(getConfig(), workspaceId) || process.platform !== 'win32'
      ? Promise.resolve()
      : clearWakesIfUnowned({ power, directory: store.root, workspaceId, instanceId })
          .then(() => undefined)
          .catch((err: Error) => {
            void vscode.window.showErrorMessage(
              `Forge jobs: could not remove the scheduled wake task: ${err.message}`,
            );
          });
  if (!isHomeWindow(getConfig(), workspaceId)) reportNonHome();
  else if (getConfig().jobs?.enabled === true) startIfEnabled();
  else logDetachedRejection(clearStaleWakes(), 'vscode: clear stale wakes');

  const stopScheduler = (): Promise<void> => {
    const stopping = scheduler?.stop() ?? Promise.resolve();
    if (scheduler) {
      scheduler = undefined;
      started = false;
      store.unwatch();
    }
    return stopping;
  };
  const stopForGood = async (): Promise<void> => {
    store.unwatch();
    await scheduler?.stop();
  };

  return {
    store,
    onConfigReloaded: () => {
      if (!isHomeWindow(getConfig(), workspaceId)) {
        reportNonHome();
        void stopScheduler().catch((err: Error) => {
          void vscode.window.showErrorMessage(
            `Forge jobs scheduler did not stop cleanly: ${err.message}`,
          );
        });
        return;
      }
      // A reload can disable jobs (delete the task) or change the schedule
      // (re-register it). Reconcile either way; a no-op when there is no lease.
      if (getConfig().jobs?.enabled !== true) {
        const stopping = stopScheduler();
        // After our own lease is released, so an owner can clear its task.
        void stopping.then(clearStaleWakes, (err: Error) => {
          void vscode.window.showErrorMessage(
            `Forge jobs scheduler did not stop cleanly: ${err.message}`,
          );
        });
        return;
      }
      startIfEnabled();
      logDetachedRejection(scheduler?.reconcileWakes(), 'vscode: reconcile scheduled wakes');
    },
    stop: stopForGood,
    dispose: () => {
      // A lease that fails to release at shutdown was an unhandled rejection (U20-05).
      logDetachedRejection(
        stopForGood().catch((err: Error) => {
          void vscode.window.showErrorMessage(
            `Forge jobs scheduler did not stop cleanly: ${err.message}`,
          );
        }),
        'vscode: stop the jobs scheduler',
      );
    },
  };
}

/**
 * Set up wake reconciliation and start the scheduler when `jobs.enabled`.
 */
export function setupJobs(
  context: vscode.ExtensionContext,
  getConfig: () => ForgeConfig,
  workspaceId: string,
  sidebar: SidebarProvider,
  store: JobStore = new JobStore(),
  pool?: IBackendPool,
): JobsSetup {
  // BL-112: wire the quarantine toast once per window, at activation, on the
  // process-wide channel every JobStore instance reports through. The scheduler
  // may never start (non-home window, jobs disabled), and manage_jobs and the
  // resumed-run reconciliation hold stores of their own; all must still toast.
  JobStore.setQuarantineNotifier((name, reason) => {
    const short = reason.replace(/\s+/g, ' ');
    void vscode.window.showWarningMessage(
      `Forge quarantined a corrupt job definition (${name}): ${short}`,
    );
  });
  // The config path the `llamacpp_update` action switches. Derived the same
  // way `extension.ts` derives it (workspace `.forge/`, then global storage),
  // so the action stays wired without a 6th arg that would push `extension.ts`
  // past its 500-line stop. `setupJobs` runs only after activation found a
  // config, so this resolves to the same path.
  const configPath =
    findConfigPath(
      context.globalStorageUri.fsPath,
      vscode.workspace.getConfiguration('forge').get<string>('configFile'),
    ) ?? undefined;
  // One owner of the power spawn sites, shared with the tool and the remote
  // commands: PowerControl is stateless, so a second instance would be a
  // second owner of the same `schtasks`/`powercfg` sites.
  const power = new PowerControl();
  // The machine-wide managed-external turn holds, so a job's pre-run unload does
  // not cut off a chat another window is holding for a turn (BL-025). This is a
  // second, stateless instance of the reader the pool uses: `backendPoolSetup.ts`
  // creates its own with the same default root, so both read one folder, and
  // `externalTurnHolders()` only reads records and reclaims dead ones. It is not
  // passed in: `store` and `pool` are both optional, so a seventh argument could
  // only be optional too, and an unwired one would make the check vanish.
  const externalTurnHolds = new SharedRuntimeRegistry();
  const instanceId = randomUUID();

  const makeScheduler = (): JobScheduler =>
    buildJobScheduler({
      context,
      getConfig,
      workspaceId,
      instanceId,
      sidebar,
      store,
      power,
      externalTurnHolds,
      pool,
      configPath,
    });

  const setup = createJobsSetupController({
    getConfig,
    workspaceId,
    instanceId,
    store,
    power,
    makeScheduler,
  });
  context.subscriptions.push(setup);
  return setup;
}
