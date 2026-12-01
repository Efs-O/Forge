import { z } from 'zod';
import { bridgeSurface } from '../agentBus/agentBridgeRegistry';
import * as vscode from 'vscode';
import { agentTargetCatalog, discoverAgentTargets } from '../agentLinks/agentTargets';
import { REMOTE_MEDIA_GROUP } from '../config/remoteMediaSchema';
import type { ForgeConfig } from '../config/types';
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
          'Discover CLI targets for ask_agent. Default: Codex models and supported efforts for a new task. Use kind existing_session for workspace sessions (availability and model/effort unverified). Pass a returned target_id; never edit config to select an agent. Local/cloud: list_delegation_targets.',
        parameters: {
          type: 'object',
          properties: {
            kind: {
              type: 'string',
              enum: ['new_task', 'existing_session'],
              description:
                'Default new_task lists model/effort pairs without scanning session history. existing_session lists exact workspace session ids.',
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
      const bridge = bridgeSurface();
      if (machine || bridge?.marker(context.conversation.id)) {
        if (kind === 'existing_session')
          return 'Error: the bridge exposes new tasks only, never owner sessions.';
        if (!bridge?.enabled())
          return 'Error: the agent bridge is disabled, unpaired or unavailable in this workspace.';
        return bridge.targets(context.conversation.id, machine, context.abortSignal);
      }
      const { targets, errors } = await discoverAgentTargets(
        getConfig(),
        cwd,
        context.abortSignal,
        kind,
      );
      const listed = agentTargetCatalog.publish(context.conversation.id, cwd, targets);
      // A laptop on the desktop relay sees only its own CLI installs, and a
      // laptop chat that found no target went and dialed the relay's own
      // endpoints — which load and unload the desktop's models. Say both.
      const onTheRelay = getConfig().groups?.[REMOTE_MEDIA_GROUP]?.endpoint !== undefined;
      return JSON.stringify({
        targets: listed.map(({ targetId, ...target }) => ({ target_id: targetId, ...target })),
        errors,
        expires_in_minutes: 10,
        usage:
          'Pass agent and target_id to ask_agent. new_task creates a separate session; existing_session addresses that identity without changing chat links. Model and effort of existing sessions are unknown; use new_task for a specified model/effort. Missing models are unavailable; do not change config or guess ids.',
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
