import type { HostActivity, HostConversations } from '../sidebar/hostFacadeRoles';
import type { IBackendPool } from '../backend/poolTypes';
import type { ExternalTurnHold } from '../backend/SharedRuntimeRegistry';
import type { GpuGateConfig, ModelConfig } from '../config/types';
import type { GpuInfo } from '../system/systemProbes';
import type { JobFile } from './jobSchema';
import { gpuGateReason } from './gpuIdleGate';
import { USER_QUIET_MS, canStartNow, jobHoldRule, userQuietGate } from './agentTaskAdmission';
import { modelDemandOnSameServer } from '../agentMesh/bus/laneCap';
import { supportsSharedModelSlots } from '../backend/strataStatus';

/** The GPU/slot gate a retitle pass may opt into. Owned here so the gate and
 *  the code that reads it sit together, and `RetitleDeps` can name it without
 *  importing the runner. */
export interface RetitleGpuGate {
  config: () => GpuGateConfig | undefined;
  model: (name: string) => ModelConfig | undefined;
  loadedModels: () => readonly ModelConfig[];
  /** The model a chat that pins none runs on (`config.active_model`): scopes
   *  the slot check to this model's server. */
  activeModel?: () => string | undefined;
  signal?: () => AbortSignal;
  probe?: (signal?: AbortSignal) => Promise<GpuInfo[]>;
  wait?: (ms: number, signal?: AbortSignal) => Promise<void>;
  fetchImpl?: typeof fetch;
}

/** Exactly what the admission gate reads, so the runner keeps its private state. */
export interface RetitleAdmissionContext {
  host: () => (HostConversations & HostActivity) | undefined;
  pool: () => IBackendPool | undefined;
  gpuGate?: RetitleGpuGate | undefined;
  jobsRoot: string;
  now: () => number;
  externalTurnHolds: () => readonly ExternalTurnHold[];
  loadAll: () => Promise<JobFile[]>;
}

/** The conversations every job owns, so no pass renames a chat a job is using. */
export async function jobConversationIds(loadAll: () => Promise<JobFile[]>): Promise<Set<string>> {
  return new Set(
    (await loadAll()).flatMap((jf) =>
      [jf.state.conversation_id, jf.state.task_run?.conversation_id].filter(
        (id): id is string => typeof id === 'string' && id.length > 0,
      ),
    ),
  );
}

/** Reuses agent-task slot admission before the pass and every API request. */
export async function retitleAdmissionReason(
  context: RetitleAdmissionContext,
  model: string,
  startedAt: number,
  checkQuiet: boolean,
): Promise<string | undefined> {
  const host = context.host();
  const pool = context.pool();
  if (!host) return 'the sidebar host is unavailable';
  if (!pool) return 'the backend pool is unavailable';
  const gpu = context.gpuGate;
  const gpuModel = gpu?.model(model);
  return gpuGateReason(
    {
      jobsRoot: context.jobsRoot,
      model: gpuModel,
      gpuGate: gpu?.config(),
      loadedModels: gpu?.loadedModels ?? ((): readonly ModelConfig[] => []),
      now: context.now,
      ...(gpu?.signal ? { signal: gpu.signal() } : {}),
      ...(gpu?.probe ? { probe: gpu.probe } : {}),
      ...(gpu?.wait ? { wait: gpu.wait } : {}),
      ...(gpu?.fetchImpl ? { fetchImpl: gpu.fetchImpl } : {}),
    },
    async (slots) => {
      const status = host.status();
      // The slot count is per model server, exactly as the agent-task runner
      // scopes it: chats running on another engine leave this pass alone.
      const gate = context.gpuGate;
      const sameServerDemand = gate
        ? modelDemandOnSameServer({
            resolveModel: gate.model,
            conversations: status.conversations,
            ids: status.modelDemandConversationIds,
            model,
            defaultModel: gate.activeModel?.(),
          })
        : status.modelDemandConversationIds;
      const admission = canStartNow({
        jobModel: model,
        ownConversationId: null,
        pool,
        streamingConversationIds: status.streamingConversationIds,
        sharedSlots: slots,
        externalHolds: context.externalTurnHolds(),
        modelDemandConversationIds: status.modelDemandConversationIds,
        sameServerModelDemandConversationIds: sameServerDemand,
        requireVerifiedSharedSlots: supportsSharedModelSlots(gpuModel),
        holdRule: jobHoldRule(gpuModel, gate?.model),
      });
      if (!admission.start) return admission.reason;
      if (!checkQuiet || slots) return undefined;
      const recent = status.conversations.filter((c) => startedAt - c.updatedAt < USER_QUIET_MS);
      if (recent.length === 0) return undefined;
      return userQuietGate(recent, await jobConversationIds(context.loadAll), startedAt);
    },
  );
}
