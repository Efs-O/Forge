/**
 * The three routes that send from one agent session to another (`relayAgent`,
 * `directAgent`, `steer`), bound to one window's facade, bus folder, CLI
 * runtime and sender wake.
 */
import type { AgentRoutesDeps } from '../../backend/agentRoutesDeps';
import type { ForgeConfig } from '../../config/types';
import { makeAgentToAgentRelay, makeAgentToAgentSteer } from './agentToAgentRelay';
import type { AskAgentRuntime } from './askAgentService';
import { startDirectAsk } from './directAgentAsk';
import type { SenderWake } from './senderWakeRequest';

export function makeAgentSendRoutes(host: {
  getFacade: Parameters<typeof makeAgentToAgentRelay>[0];
  getConfig(): ForgeConfig;
  root(): string;
  workspace: string;
  runtime: AskAgentRuntime;
  wakeSender: SenderWake | undefined;
}): Required<Pick<AgentRoutesDeps, 'relayAgent' | 'directAgent' | 'steer'>> {
  const { getFacade, getConfig, workspace, runtime, wakeSender } = host;
  return {
    relayAgent: makeAgentToAgentRelay(getFacade, host.root(), workspace, runtime, wakeSender),
    directAgent: (sender, target, text, options) =>
      startDirectAsk(
        {
          getConfig,
          root: host.root(),
          workspace,
          runtime,
          ...(wakeSender ? { wakeSender } : {}),
        },
        sender,
        target,
        text,
        options,
      ),
    // F2: `forge.sh steer <name> <agent>` had no handler in any window, so every
    // agent steer answered `no relay available to deliver to "<agent>"` while
    // steering Forge worked. The steer withdraws this chat's in-flight request
    // to that agent and runs its own text as the next relay.
    steer: makeAgentToAgentSteer(getFacade, host.root(), workspace, runtime, wakeSender),
  };
}
