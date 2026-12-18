import { z } from 'zod';
import { bridgeSurface } from '../agentMesh/bridge/agentBridgeRegistry';
import type { RegisteredTool, ToolHandlerContext } from './ToolRegistry';
import type { ToolDefinition } from '../llm/types';
import type { ForgeConfig } from '../config/types';
import { agentKindSchema } from '../agentMesh/links/chatAgentLinks';
import { sessionIdSchemas } from '../agentMesh/links/agentIdentitySchema';
import type { StartAgentAsk } from '../agentMesh/links/pendingAgentAsks';
import { MAX_QUESTION_CHARS } from '../agentMesh/bus/liveSessionLimit';

const baseRequestShape = z
  .object({
    agent: z.enum([...agentKindSchema.options, 'forge']),
    machine: z.enum(['desktop', 'laptop']).optional(),
    message: z.string().min(1).max(MAX_QUESTION_CHARS),
    subject: z.string().min(1).max(160).optional(),
    target_id: z.string().uuid().optional(),
    session_id: z.string().min(1).max(256).optional(),
  })
  .strict();

function refineAskRequest(
  value: { agent: string; target_id?: string | undefined; session_id?: string | undefined },
  context: z.RefinementCtx,
): void {
  if (value.target_id && value.session_id) {
    context.addIssue({
      code: 'custom',
      path: ['session_id'],
      message: 'Pass either target_id or session_id, not both.',
    });
  }
  if (value.session_id !== undefined && value.agent !== 'forge') {
    const parsedAgent = agentKindSchema.safeParse(value.agent);
    if (
      parsedAgent.success &&
      !sessionIdSchemas[parsedAgent.data].safeParse(value.session_id).success
    ) {
      context.addIssue({
        code: 'custom',
        path: ['session_id'],
        message: `Invalid session_id shape for ${value.agent}.`,
      });
    }
  }
}

const bridgeRequestSchema = baseRequestShape.superRefine(refineAskRequest);
const requestSchema = baseRequestShape
  .omit({ machine: true })
  .extend({ agent: agentKindSchema })
  .superRefine(refineAskRequest);

/**
 * `ask_agent` returns as soon as the ask is running: the sidebar's starter owns
 * the run (its own checkpoint and controller) and delivers the reply into the
 * chat as a message, so the asking turn keeps working instead of waiting.
 */
function describeAskAgent(
  definition: ToolDefinition,
  getConfig: () => ForgeConfig,
): ToolDefinition {
  if (!getConfig().agent_bridge?.enabled) return definition;
  const rawProperties = definition.function.parameters.properties;
  const properties =
    typeof rawProperties === 'object' && rawProperties !== null && !Array.isArray(rawProperties)
      ? rawProperties
      : {};
  const baseAgent =
    'agent' in properties && typeof properties['agent'] === 'object' && properties['agent'] !== null
      ? properties['agent']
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
              'Paired machine returned by list_agent_targets; requires target_id and an enabled bridge.',
          },
          agent: {
            ...baseAgent,
            enum: [...agentKindSchema.options, 'forge'],
            description:
              'Without machine, choose a linked Claude, Codex, Copilot, or Antigravity session. With machine and target_id, forge starts native Forge work; codex starts a separate NEW unrestricted CLI task only when receiving policy explicitly permits it. Bridged targets never address linked owner sessions.',
          },
        },
      },
    },
  };
}

async function runAskAgent(
  options: { getConfig: () => ForgeConfig; getStarter: () => StartAgentAsk | undefined },
  args: Record<string, unknown>,
  context?: ToolHandlerContext,
): Promise<string> {
  const parsed: z.infer<typeof bridgeRequestSchema> = options.getConfig().agent_bridge?.enabled
    ? bridgeRequestSchema.parse(args)
    : requestSchema.parse(args);
  const machine = parsed.machine;
  if (!context?.conversation) return 'Error: ask_agent requires an active chat turn.';
  const bridge = bridgeSurface();
  if (machine || bridge?.marker(context.conversation.id)) {
    if (!bridge?.enabled()) {
      return 'Error: the agent bridge is disabled, unpaired or unavailable in this workspace.';
    }
    if (!parsed.target_id || (parsed.agent !== 'forge' && parsed.agent !== 'codex')) {
      return 'Error: bridged asks require an explicitly discovered forge/codex new-task target_id.';
    }
    return bridge.ask(
      context.conversation.id,
      {
        agent: parsed.agent,
        targetId: parsed.target_id,
        message: parsed.message,
        ...(machine ? { machine } : {}),
      },
      context.abortSignal,
    );
  }
  if (parsed.agent === 'forge') {
    return 'Error: forge requires machine and target_id from list_agent_targets.';
  }
  const start = options.getStarter();
  if (!start) return 'Error: ask_agent: the Forge sidebar is not ready in this window.';
  return start(context.conversation.id, {
    agent: parsed.agent,
    message: parsed.message,
    ...(parsed.subject ? { subject: parsed.subject } : {}),
    ...(parsed.target_id ? { targetId: parsed.target_id } : {}),
    ...(parsed.session_id ? { sessionId: parsed.session_id } : {}),
  });
}

export function makeAskAgentTool(options: {
  getConfig: () => ForgeConfig;
  getStarter: () => StartAgentAsk | undefined;
}): RegisteredTool {
  const definition = {
    type: 'function',
    function: {
      name: 'ask_agent',
      description:
        "Ask the Claude, Codex, Copilot, or Antigravity session linked to this chat; a missing link creates one. When the user names only Claude (or Codex, Copilot, Antigravity), call ask_agent with that agent directly; call list_agent_targets first only for a named model, effort or session, or a fresh separate session. An Antigravity chat the owner linked from the IDE takes the turn in that chat, which shows it only after its window is reloaded. For a specific model/effort or session, call list_agent_targets and pass its target_id; never edit config to select an agent. Returns at once; reply arrives here as a message. Keep working; do not ask again. If blocked, end your turn; reply starts a new one. Do not edit files you asked it to change. Use the agent or model the user named. If none: ask with `ask_user`, this chat's model recommended; if `ask_user` is not available or this chat runs in Clanker, use this chat's model.",
      parameters: {
        type: 'object',
        properties: {
          agent: {
            type: 'string',
            enum: agentKindSchema.options,
            description:
              'Choose which linked CLI agent to ask: `claude` is Claude Code, `codex` is Codex CLI, `copilot` is Copilot CLI, and `antigravity` is Antigravity CLI. A missing link for the chosen agent creates one.',
          },
          message: {
            type: 'string',
            minLength: 1,
            maxLength: MAX_QUESTION_CHARS,
            description:
              'The task in full. The session you hand it to does not see this chat, so ' +
              'everything it needs — the files, what to check, what to report — goes in ' +
              'this text.',
          },
          subject: {
            type: 'string',
            minLength: 1,
            maxLength: 160,
            description:
              'A short label for the task. It names the delegated session and is written ' +
              'as `Subject:` above the message.',
          },
          target_id: {
            type: 'string',
            description:
              "Leave out target_id to reach this chat's linked session; use it only to pick a target from list_agent_targets, which expires after 50 minutes.",
          },
          session_id: {
            type: 'string',
            minLength: 1,
            maxLength: 256,
            description:
              'Reach a specific session by id (from a previous reply or list_agent_targets); mutually exclusive with target_id.',
          },
        },
        required: ['agent', 'message'],
        additionalProperties: false,
      },
    },
  } satisfies ToolDefinition;
  const tool: RegisteredTool = {
    definition,
    describe: () => describeAskAgent(definition, options.getConfig),
    permission: 'delegate',
    /** The message goes to a session this chat does not control, and what comes
     *  back is that session's answer: `untrustedExitPolicy.ts` cards this in a
     *  chat that has read a page or a secret, and lets it run asking nothing in a
     *  clean one. */
    reachesOut: 'cross_chat',
    // A CLI agent is reachable only through the bus or the bridge, so this
    // stays the gate (AGENT_HANDOFF_SIMPLIFY_PLAN.md A2): with the bus off the
    // tool would advertise and then refuse every call. The `delegate` half of
    // the predicate is the registry's, through `permission: 'delegate'`.
    advertise: () =>
      options.getConfig().agent_bus?.enabled === true ||
      options.getConfig().agent_bridge?.enabled === true,
    handler: (args, context?: ToolHandlerContext) => runAskAgent(options, args, context),
  };
  return tool;
}
