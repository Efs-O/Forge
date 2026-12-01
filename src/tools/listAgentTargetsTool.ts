import { z } from 'zod';
import { bridgeSurface } from '../agentMesh/bridge/agentBridgeRegistry';
import { effectiveParallelCapacity } from '../backend/parallelCapacity';
import { isManagedExternalModel } from '../backend/ExternalModelServers';
import * as vscode from 'vscode';
import { agentTargetCatalog, discoverAgentTargets } from '../agentMesh/links/agentTargets';
import { REMOTE_MEDIA_GROUP } from '../config/remoteMediaSchema';
import type { ForgeConfig } from '../config/types';
import { listEligibleDelegationTargets } from '../agentMesh/links/eligibility';
import { isCloudModelRoute } from '../llm/ModelRouteClassifier';
import type { RegisteredTool } from './ToolRegistry';

/**
 * Whether there is anyone this chat could hand work to besides itself: the
 * advertise predicate for `list_agent_targets`, and the check behind its
 * one-model notice.
 *
 * The union is three sources (AGENT_HANDOFF_SIMPLIFY_PLAN.md A4): a configured
 * model other than the one this chat runs on, a CLI agent (only reachable with
 * the bus on — `discoverAgentTargets` throws without it), or a paired machine
 * (only with the bridge on). With none of them the list would print a single
 * line saying "only this chat's model", and a schema paid on every round to
 * say that is a schema worth nothing.
 *
 * The `delegate` half of the predicate is not here: this tool declares
 * `permission: 'delegate'`, and `ToolRegistry.definitions()` filters on that,
 * so re-reading the switch would be a second owner of one decision.
 */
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

/**
 * Every configured model besides this chat's own, in config order
 * (`AGENT_HANDOFF_SIMPLIFY_PLAN.md` B item 2). Names are the canonical
 * `config.models[].name` entries, which `message_chat action:new model:`
 * accepts — it resolves through `resolveModelName`, the same fuzzy resolver
 * `resolveDelegationTarget` uses, so aliases, `short_names` and `model@profile`
 * would resolve too; the canonical name is what the caller never has to guess.
 *
 * `listEligibleDelegationTargets` is the eligibility check the retired
 * `ask_local_agent` used, so the list cannot name a model the pool would then
 * refuse to load.
 */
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
      // GPU user: it holds the card, so it is never "bills per call".
      if (entry && isManagedExternalModel(entry))
        return { name: target.name, kind: 'local' as const, note: EXTERNAL_NOTE };
      const cloud = isCloudModelRoute(target.route);
      return {
        name: target.name,
        kind: cloud ? ('cloud' as const) : ('local' as const),
        note: cloud ? CLOUD_NOTE : LOCAL_NOTE,
      };
    });
}

/**
 * The list's first line (B item 1): this chat's own model, and what starting a
 * second chat on it costs. Slot count comes from `effectiveParallelCapacity`,
 * the same function `BackendPool.parallelCapacity()` reads, so the number the
 * model is told is the number the pool will actually honour [S13]. A managed
 * external engine (Strata, Maya) holds the card alone, so it has no side-by-side
 * case at all and says so [T6].
 */
export function currentModelLine(config: ForgeConfig): { name: string; note: string } | undefined {
  const name = config.active_model;
  if (!name) return undefined;
  const model = (config.models ?? []).find((entry) => entry.name === name);
  if (!model) return { name, note: "this chat's model; it is not in the config's model list" };
  if (isManagedExternalModel(model))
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

export function makeListAgentTargetsTool(
  getConfig: () => ForgeConfig,
  getWorkspaceRoot = () => vscode.workspace.workspaceFolders?.[0]?.uri.fsPath,
): RegisteredTool {
  const tool: RegisteredTool = {
    definition: {
      type: 'function',
      function: {
        name: 'list_agent_targets',
        description:
          'The one list of everyone this chat can hand work to: its own model, the other ' +
          'configured models, the installed CLI agents, and paired machines. Start a model with ' +
          'message_chat action:new and model; start a CLI target with ask_agent and target_id. ' +
          'Never read config.yaml to find a name, and never guess one.',
        parameters: {
          type: 'object',
          properties: {
            kind: {
              type: 'string',
              enum: ['new_task', 'existing_session'],
              description:
                'Default new_task lists CLI model/effort pairs for a fresh session, with no scan of session history. existing_session lists exact workspace session ids.',
            },
          },
          required: [],
          additionalProperties: false,
        },
      },
    },
    describe: () => {
      if (!getConfig().agent_bridge?.enabled) return tool.definition;
      const definition = tool.definition;
      return {
        ...definition,
        function: {
          ...definition.function,
          parameters: {
            ...definition.function.parameters,
            properties: {
              ...(definition.function.parameters.properties as Record<string, unknown>),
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
    },
    permission: 'delegate',
    autoApprove: true,
    // 2026-12-01 (plan A4): advertised whenever there is anyone to reach —
    // Forge's own models need no bus, so the old bus-only rule hid the one
    // list that names them.
    advertise: () => hasHandoffTargets(getConfig()),
    handler: async (args, context) => {
      const { kind, machine } = z
        .object({
          kind: z.enum(['new_task', 'existing_session']).default('new_task'),
          machine: z.enum(['desktop', 'laptop']).optional(),
        })
        .strict()
        .parse(args);
      const cwd = getWorkspaceRoot();
      if (!context?.conversation || !cwd)
        return 'Error: list_agent_targets requires an active chat and workspace folder.';
      const config = getConfig();
      const bridge = bridgeSurface();
      if (machine || bridge?.marker(context.conversation.id)) {
        if (kind === 'existing_session')
          return 'Error: the bridge exposes new tasks only, never owner sessions.';
        if (!bridge?.enabled())
          return 'Error: the agent bridge is disabled, unpaired or unavailable in this workspace.';
        return bridge.targets(context.conversation.id, machine, context.abortSignal);
      }
      // A2: a CLI agent is reachable only through the bus, and `discoverAgentTargets`
      // throws without it, so the bus-off config skips that source instead of
      // answering its own list with an error. Forge's own models need no bus.
      const busOn = config.agent_bus?.enabled === true;
      const { targets, errors } = busOn
        ? await discoverAgentTargets(config, cwd, context.abortSignal, kind)
        : { targets: [], errors: [] };
      const listed = busOn ? agentTargetCatalog.publish(context.conversation.id, cwd, targets) : [];
      const models = handoffModelLines(config);
      const currentModel = currentModelLine(config);
      // B's one-line answer: with nothing but this chat's model, the whole list
      // would be a sentence saying so, so it says only that.
      if (models.length === 0 && listed.length === 0 && errors.length === 0)
        return NO_OTHER_HANDOFF_TARGET;
      // A laptop on the desktop relay sees only its own CLI installs, and a
      // laptop chat that found no target went and dialed the relay's own
      // endpoints — which load and unload the desktop's models. Say both.
      const onTheRelay = config.groups?.[REMOTE_MEDIA_GROUP]?.endpoint !== undefined;
      return JSON.stringify({
        current_model: currentModel,
        models,
        // The bus mark B asks for: it is the difference between "ask_agent can
        // reach these" and "these are not reachable from this chat at all".
        cli_agents: {
          bus_on: busOn,
          targets: listed.map(({ targetId, ...target }) => ({ target_id: targetId, ...target })),
        },
        errors,
        expires_in_minutes: 10,
        usage:
          'A model: message_chat action:new with model set to its name. A CLI target: pass agent and target_id to ask_agent. new_task creates a separate session; existing_session addresses that identity without changing chat links. Model and effort of existing sessions are unknown; use new_task for a specified model/effort. Missing models are unavailable; do not change config or guess ids.',
        ...(onTheRelay
          ? {
              machine_note:
                "These targets run on this machine only. Agents on the desktop this laptop connects to (its Forge chats, Codex and Claude sessions) cannot be reached from here: ask the user to run that task on the desktop. Do not call the desktop relay's endpoints yourself; they load and unload the desktop's models.",
            }
          : {}),
      });
    },
  };
  return tool;
}
