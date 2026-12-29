/**
 * The agent messaging family registration: `message_chat`, the agent-board
 * tools that wake through its send path, `list_agent_targets` and
 * `ask_agent`. Moved out of `registerAllTools.ts` for its line limit; the
 * orchestrator calls this in the same position the family kept, so the tool
 * list order and the KV-cache prefix are unchanged.
 */
import { makeAskAgentTool } from './askAgentTool';
import { makeListAgentTargetsTool } from './listAgentTargetsTool';
import { makeMessageChatTool } from './messageChatTool';
import { peerContextFor } from './messageChatPeers';
import { deliverBoardCliNotice, makeAgentBoardTools } from './agentBoardTools';
import {
  createBoardCliWaker,
  findRecordedSessionInFacade,
} from '../agentMesh/board/agentBoardCliWake';
import { makeAskAgentRuntime } from '../agentMesh/links/askAgentRuntime';
import { AgentBoardStore, agentBoardKey } from '../agentMesh/board/agentBoardStore';
import { busPaths } from '../agentMesh/bus/agentBus';
import { makeNotifyOwner } from '../backend/agentNotifyRoute';
import { defaultOutboxDir } from '../jobs/JobOutbox';
import { windowWorkspaceRoot } from '../util/WorkspacePaths';
import type { ToolRegistrationSteps } from './registerAllToolsContext';

/** Agent messaging: `message_chat`, the agent-board tools that wake through
 *  its send path, `list_agent_targets` and `ask_agent`. */
export function registerAgentMessagingTools(ctx: ToolRegistrationSteps): void {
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
      getWorkspaceRoot: windowWorkspaceRoot,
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
          onNotice: (notice) =>
            deliverBoardCliNotice(() => messageChatSidebar?.(), senderConversationId, notice),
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
