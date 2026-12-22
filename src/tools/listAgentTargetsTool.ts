import { z } from 'zod';
import { bridgeSurface } from '../agentMesh/bridge/agentBridgeRegistry';
import { effectiveParallelCapacity } from '../backend/parallelCapacity';
import { isManagedExternalModel } from '../backend/ExternalModelServers';
import {
  agentTargetCatalog,
  discoverAgentTargets,
  type AgentTarget,
} from '../agentMesh/links/agentTargets';
import type { AgentKind, AgentLinks } from '../agentMesh/links/chatAgentLinks';
import { listSessions } from '../agentMesh/links/chatAgentSessions';
import { describeLinkedSessionLiveness } from '../agentMesh/links/linkedSessionLiveness';
import { mergeGroupsIntoModel } from '../config/ConfigResolver';
import { REMOTE_MEDIA_GROUP } from '../config/remoteMediaSchema';
import type { ForgeConfig } from '../config/types';
import { listEligibleDelegationTargets } from '../agentMesh/links/eligibility';
import { isCloudModelRoute } from '../llm/ModelRouteClassifier';
import type { RegisteredTool } from './ToolRegistry';
import { defaultWorkspaceRoot } from '../util/WorkspacePaths';

/** Advertises when another configured model, a reachable CLI agent, or a paired machine exists; the registry owns delegate-permission filtering. */
export function hasHandoffTargets(config: ForgeConfig): boolean {
  const active = config.active_model;
  const otherModel = (config.models ?? []).some(
    (model) => model.provider !== 'cli' && model.name !== active,
  );
  return otherModel || config.agent_bus?.enabled === true || config.agent_bridge?.enabled === true;
}

/** One configured model in the list, with what it costs to use. */
export interface HandoffModelLine {
  name: string;
  /** `cloud` bills per call; `local` loads weights into GPU memory. */
  kind: 'cloud' | 'local';
  note: string;
}

const CLOUD_NOTE = 'bills per call';
const LOCAL_NOTE = 'loads into GPU memory next to what is running; needs a free model slot';
// A managed external engine (Strata, Maya) is not "next to" anything: its own
// server process holds the card, so a second one is a swap, not a side-by-side.
const EXTERNAL_NOTE =
  'on its own engine, which holds the GPU; it cannot start while another model is loaded';

/** Lists eligible configured models other than this chat's model, using canonical config names accepted by `message_chat`. */
export function handoffModelLines(config: ForgeConfig): HandoffModelLine[] {
  // A config with no model entries at all (a test fixture, or a config still
  // being written) is the empty list, not a throw: `listEligibleDelegationTargets`
  // walks `config.models` directly.
  const entries = config.models ?? [];
  if (entries.length === 0) return [];
  return listEligibleDelegationTargets({ ...config, models: entries })
    .filter((target) => target.provider !== 'cli' && target.name !== config.active_model)
    .map((target) => {
      const entry = entries.find((model) => model.name === target.name);
      // A managed external engine (Strata, Maya) is a cloud PROVIDER but a local
      // GPU user: it holds the card, so it is never "bills per call". The check
      // reads the MERGED entry — `unload_path` and `start_command` live on the
      // engine, and the raw config entry carries only the engine name — the same
      // fold `messageChatModelGates` reads.
      if (entry && isManagedExternalModel(mergeGroupsIntoModel(config, entry)))
        return { name: target.name, kind: 'local' as const, note: EXTERNAL_NOTE };
      const cloud = isCloudModelRoute(target.route);
      return {
        name: target.name,
        kind: cloud ? ('cloud' as const) : ('local' as const),
        note: cloud ? CLOUD_NOTE : LOCAL_NOTE,
      };
    });
}

/** Reports this chat's model and parallel capacity from the same resolver the pool uses; managed external engines expose no side-by-side capacity. */
export function currentModelLine(config: ForgeConfig): { name: string; note: string } | undefined {
  const name = config.active_model;
  if (!name) return undefined;
  const model = (config.models ?? []).find((entry) => entry.name === name);
  if (!model) return { name, note: "this chat's model; it is not in the config's model list" };
  // The same fold as the models list: an engine's `unload_path` is not on the
  // raw entry, so this chat's own engine-backed model reads as external only
  // after the engine is merged in.
  if (isManagedExternalModel(mergeGroupsIntoModel(config, model)))
    return {
      name,
      note: "this chat's model, on an external engine: a worker on another local model replaces this one",
    };
  const slots = safeParallelCapacity(config, name);
  const cost =
    slots !== undefined && slots > 1
      ? `With ${slots} slots, a worker and this chat run side by side; with one, they take turns.`
      : 'With one slot, a worker and this chat take turns.';
  return {
    name,
    note: `this chat's model; a new chat on it loads nothing new. ${cost}`,
  };
}

/** `effectiveParallelCapacity` reads `config.llama_server` directly, and a config
 *  still being written may not have it; the slot count is then simply not named. */
function safeParallelCapacity(config: ForgeConfig, name: string): number | undefined {
  try {
    return effectiveParallelCapacity(config, name);
  } catch {
    return undefined;
  }
}

/** The one-line answer B asks for when there is nothing besides this chat's model. */
export const NO_OTHER_HANDOFF_TARGET = 'Only this chat\u2019s model is configured.';

function describeListAgentTargets(
  definition: RegisteredTool['definition'],
  getConfig: () => ForgeConfig,
): RegisteredTool['definition'] {
  if (!getConfig().agent_bridge?.enabled) return definition;
  const rawProperties = definition.function.parameters.properties;
  const properties =
    typeof rawProperties === 'object' && rawProperties !== null && !Array.isArray(rawProperties)
      ? rawProperties
      : {};
  return {
    ...definition,
    function: {
      ...definition.function,
      parameters: {
        ...definition.function.parameters,
        properties: {
          ...properties,
          machine: {
            type: 'string',
            enum: ['desktop', 'laptop'],
            description:
              'Configured paired machine. Lists native Forge and policy-approved NEW unrestricted Codex tasks, never linked owner sessions. Never dial model/control ports yourself.',
          },
        },
      },
    },
  };
}

interface LinkedSessionSummary {
  session_id: string;
  title: string;
  state: 'live' | 'idle' | 'resumable';
  /** The one line that says whether the linked session is live now, and what to
   *  do when it is not: the chat reads this before it asks, so it never goes
   *  looking for the session on disk. */
  liveness: string;
}

async function buildLinkedSummary(
  agentLinks: AgentLinks | undefined,
  listed: readonly AgentTarget[],
): Promise<Partial<Record<AgentKind, LinkedSessionSummary>>> {
  const linked: Partial<Record<AgentKind, LinkedSessionSummary>> = {};
  if (!agentLinks) return linked;
  for (const link of Object.values(agentLinks)) {
    if (!link) continue;
    const match = listed.find(
      (t) =>
        t.kind === 'existing_session' && t.agent === link.kind && t.sessionId === link.sessionId,
    );
    const liveness = await describeLinkedSessionLiveness(link.kind, link);
    linked[link.kind] = {
      session_id: link.sessionId,
      title: link.title,
      state: match?.state ?? 'resumable',
      liveness: liveness.line,
    };
  }
  return linked;
}

function serializeListedTarget({
  targetId,
  sessionId,
  thisChat,
  folderUnknown,
  ...target
}: AgentTarget) {
  return {
    ...(target.kind === 'new_task' ? { target_id: targetId } : {}),
    ...(sessionId !== undefined ? { session_id: sessionId } : {}),
    ...(thisChat !== undefined ? { this_chat: thisChat } : {}),
    ...(folderUnknown ? { folder_unknown: true } : {}),
    ...target,
  };
}

async function runBridgeList(
  bridge: NonNullable<ReturnType<typeof bridgeSurface>>,
  conversationId: string,
  kind: 'new_task' | 'existing_session' | undefined,
  machine: 'desktop' | 'laptop' | undefined,
  signal: AbortSignal | undefined,
): Promise<string> {
  if (kind === 'existing_session') {
    return 'Error: the bridge exposes new tasks only, never owner sessions.';
  }
  if (!bridge.enabled()) {
    return 'Error: the agent bridge is disabled, unpaired or unavailable in this workspace.';
  }
  return bridge.targets(conversationId, machine, signal);
}

async function runListAgentTargets(
  getConfig: () => ForgeConfig,
  getWorkspaceRoot: typeof defaultWorkspaceRoot,
  args: Record<string, unknown>,
  context: Parameters<RegisteredTool['handler']>[1],
): Promise<string> {
  const { kind, machine } = z
    .object({
      kind: z.enum(['new_task', 'existing_session']).optional(),
      machine: z.enum(['desktop', 'laptop']).optional(),
    })
    .strict()
    .parse(args);
  const cwd = getWorkspaceRoot();
  if (!context?.conversation || !cwd) {
    return 'Error: list_agent_targets requires an active chat and workspace folder.';
  }
  const config = getConfig();
  const bridge = bridgeSurface();
  if (bridge && (machine || bridge.marker(context.conversation.id))) {
    return runBridgeList(bridge, context.conversation.id, kind, machine, context.abortSignal);
  }
  if (machine) {
    return 'Error: the agent bridge is disabled, unpaired or unavailable in this workspace.';
  }
  // A2: a CLI agent is reachable only through the bus, and `discoverAgentTargets`
  // throws without it, so the bus-off config skips that source instead of
  // answering its own list with an error. Forge's own models need no bus.
  const busOn = config.agent_bus?.enabled === true;
  const { targets, errors, moreSessions } = busOn
    ? await discoverAgentTargets(
        config,
        cwd,
        context.abortSignal,
        kind,
        undefined,
        listSessions(context.conversation),
      )
    : { targets: [], errors: [], moreSessions: {} };
  const listed = busOn ? agentTargetCatalog.publish(context.conversation.id, cwd, targets) : [];
  const models = handoffModelLines(config);
  const currentModel = currentModelLine(config);
  const linked = await buildLinkedSummary(context.conversation.agentLinks, listed);
  // B's one-line answer: with nothing but this chat's model, the whole list
  // would be a sentence saying so, so it says only that.
  if (
    models.length === 0 &&
    listed.length === 0 &&
    errors.length === 0 &&
    Object.keys(linked).length === 0
  ) {
    return NO_OTHER_HANDOFF_TARGET;
  }
  // A laptop on the desktop relay sees only its own CLI installs, and a
  // laptop chat that found no target went and dialed the relay's own
  // endpoints — which load and unload the desktop's models. Say both.
  const onTheRelay = config.groups?.[REMOTE_MEDIA_GROUP]?.endpoint !== undefined;
  return JSON.stringify({
    current_model: currentModel,
    models,
    linked,
    // The bus mark B asks for: it is the difference between "ask_agent can
    // reach these" and "these are not reachable from this chat at all".
    cli_agents: {
      bus_on: busOn,
      targets: listed.map(serializeListedTarget),
    },
    more_sessions: moreSessions ?? {},
    errors,
    usage:
      'A model: message_chat action:new with model set to its name. A CLI target: new_task rows → pass agent and target_id; existing_session rows → pass agent and session_id. new_task creates a separate session; existing_session addresses that identity without changing chat links. Model and effort of existing sessions are unknown; use new_task for a specified model/effort. Missing models are unavailable; do not change config or guess ids. A claude new_task target starts a fresh, separate Claude Code session.',
    ...(onTheRelay
      ? {
          machine_note:
            "These targets run on this machine only. Agents on the desktop this laptop connects to (its Forge chats, Codex and Claude sessions) cannot be reached from here: ask the user to run that task on the desktop. Do not call the desktop relay's endpoints yourself; they load and unload the desktop's models.",
        }
      : {}),
  });
}

export function makeListAgentTargetsTool(
  getConfig: () => ForgeConfig,
  getWorkspaceRoot = defaultWorkspaceRoot,
): RegisteredTool {
  const tool: RegisteredTool = {
    definition: {
      type: 'function',
      function: {
        name: 'list_agent_targets',
        description:
          'The one list of everyone this chat can hand work to: its own model, the other ' +
          'configured models, the installed CLI agents, and paired machines. Start a model with ' +
          'message_chat action:new and model; ask a CLI target with ask_agent using target_id ' +
          '(new_task) or session_id (existing_session). Never read config.yaml to find a name, and never guess one. ' +
          'Each linked row carries a liveness line: whether that linked session is live now, and what to do when it is not — do not search the disk for it.',
        parameters: {
          type: 'object',
          properties: {
            kind: {
              type: 'string',
              enum: ['new_task', 'existing_session'],
              description:
                'new_task lists only targets that start a new session; existing_session lists the sessions you can ask now; leave kind out to see both.',
            },
          },
          required: [],
          additionalProperties: false,
        },
      },
    },
    describe: () => describeListAgentTargets(tool.definition, getConfig),
    permission: 'delegate',
    autoApprove: true,
    // Advertised whenever there is anyone to reach —
    // Forge's own models need no bus, so the old bus-only rule hid the one
    // list that names them.
    advertise: () => hasHandoffTargets(getConfig()),
    handler: (args, context) => runListAgentTargets(getConfig, getWorkspaceRoot, args, context),
  };
  return tool;
}
