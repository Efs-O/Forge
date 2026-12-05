import type { ForgeConfig } from '../config/types';
import type { RegisteredTool, ToolHandlerContext } from './ToolRegistry';
import { actionFlags, messageChatDefinition } from './messageChatSchema';
import {
  createMessageChatActions,
  pruneMessageChatWindow,
  type MessageChatActionSidebar,
  type MessageChatWindow,
} from './messageChatActions';
import { discoverPeers, type PeerContext } from './messageChatPeers';
import type { IBackendPool } from '../backend/poolTypes';
import {
  buildMessageChatBaseContext,
  messageChatNewChatsPerHour,
  parseMessageChatArguments,
  resolveMessageChatUniverse,
  type MessageChatCall,
} from './messageChatCall';
import {
  runMessageChatListAction,
  runMessageChatViewAction,
  runMessageChatNewAction,
  runMessageChatSteerAction,
  runMessageChatSendAction,
} from './messageChatDispatch';
import { createBoardWaker } from './messageChatBoardWake';
import { messageChatApprovalCard } from './messageChatApproval';

/** The sidebar seam the tool dispatches through, re-exported so the tests and
 *  the wiring name it from the tool that uses it. */
export type MessageChatSidebar = MessageChatActionSidebar;
export type MessageChatTool = RegisteredTool & {
  boardWake: (
    targetId: string,
    text: string,
    senderId: string,
    signal?: AbortSignal,
  ) => Promise<string>;
};

export function makeMessageChatTool(options: {
  getSidebar: () => MessageChatSidebar | undefined;
  getConfig?: () => ForgeConfig;
  now?: () => number;
  /** This window's bus address, or undefined while the bus is off — which is
   *  also the shape a test uses to say "no other windows exist here". Defaults
   *  to the live bus folder and window id. */
  getPeerContext?: () => PeerContext | undefined;
  /** How the other windows are found. Overridable so a test can say "there is
   *  one peer, holding these chats" without a real bus folder and a socket. */
  discoverPeers?: typeof discoverPeers;
  /** This window's backend pool, for the `action:new` slot read. Absent means
   *  there is no slot table here, which is how a test says "ask nothing". */
  getBackendPool?: () => IBackendPool | undefined;
  exfilTaint?: import('./exfilTaint').ExfilTaintStore;
}): MessageChatTool {
  const windows = new Map<string, MessageChatWindow>();
  const now = options.now ?? Date.now;
  const actions = createMessageChatActions();
  // This window's bus address. Undefined while the bus is off, which keeps
  // every peer branch off and `list` printing exactly what it printed before
  // cross-window messaging existed. The composition root supplies it
  // (`registerAllTools` reads the address `vscode/agentMessagingSetup.ts`
  // published); nothing means no bus here.
  const peerContext = (): PeerContext | undefined => options.getPeerContext?.();
  const listPeers = options.discoverPeers ?? discoverPeers;
  const windowFor = (senderId: string): MessageChatWindow => {
    let window = windows.get(senderId);
    if (!window) {
      window = { sentAt: [], wakesAt: [], newChatsAt: [], steersAt: [], unclaimed: [] };
      windows.set(senderId, window);
    }
    return window;
  };

  // The `board_post` wake path lives in `messageChatBoardWake.ts`; it counts
  // against the same rolling windows this tool's actions do, so it takes
  // `windowFor` and `now` from here rather than keeping its own.
  const boardWake = createBoardWaker({
    getSidebar: options.getSidebar,
    ...(options.getConfig ? { getConfig: options.getConfig } : {}),
    now,
    windowFor,
    peerContext,
    listPeers,
  });

  return {
    boardWake,
    definition: messageChatDefinition({ newChat: false, steer: false }),
    describe: () => messageChatDefinition(actionFlags(options.getConfig)),
    // Advertised on the
    // `delegate` capability alone, which `ToolRegistry.definitions()` applies
    // through this tool's `permission: 'delegate'`. It used to hide itself
    // until `agent_bus.enabled`, but in-window `list`, `view`, `send`, `steer`
    // and `new` reach no bus route at all — only a `window`, or another
    // window's chat id, does, and those keep their own bus refusal
    // (`messageChatPeers.ts:351`). Hiding the tool for the bus cost every
    // chat-to-chat work on a fresh install.
    advertise: () => true,
    permission: 'delegate',
    // Sending a bounded text message is intentional and must not prompt once per send.
    autoApprove: true,
    /** A send, a `new` chat or a `steer` lands in a DIFFERENT chat, possibly in
     *  another window, so the text leaves this chat's control. `autoApprove` is a
     *  claim about the tool's inputs, not about what this chat has read: in a chat
     *  that took in a page, `untrustedExitPolicy.ts` still asks the owner, because
     *  that page may have chosen the message. */
    reachesOut: 'cross_chat',
    approval: (args, gateContext) =>
      messageChatApprovalCard({
        args,
        ...(gateContext ? { gateContext } : {}),
        getConfig: options.getConfig,
        getSidebar: options.getSidebar,
        ...(options.exfilTaint ? { exfilTaint: options.exfilTaint } : {}),
      }),
    handler: async (args, context?: ToolHandlerContext) => {
      const prepared = parseMessageChatArguments(args, options.getConfig);
      if ('refusal' in prepared) return prepared.refusal;
      const resolved = resolveMessageChatUniverse(options.getSidebar, context);
      if ('refusal' in resolved) return resolved.refusal;
      const universe = resolved.universe;
      // `list` reads the chat list and the peer probe only: it burns no
      // counters, so the sender's rolling window is not opened for it, exactly
      // as before the split.
      if (prepared.parsed.action === 'list')
        return runMessageChatListAction(universe, prepared.parsed, peerContext, listPeers);
      const window = windowFor(universe.selfId);
      const at = now();
      pruneMessageChatWindow(window, at);
      const call: MessageChatCall = {
        ...universe,
        parsed: prepared.parsed,
        flags: prepared.flags,
        say: prepared.say,
        // What every action that touches another chat needs, assembled once: the
        // branches differ only in the message they send and the chat they aim it
        // at.
        base: buildMessageChatBaseContext(
          universe,
          window,
          at,
          messageChatNewChatsPerHour(options.getConfig),
        ),
        peerContext,
        listPeers,
        actions,
        ...(options.getConfig ? { getConfig: options.getConfig } : {}),
        ...(options.getBackendPool ? { getBackendPool: options.getBackendPool } : {}),
      };
      if (call.parsed.action === 'view') return runMessageChatViewAction(call);
      if (call.parsed.action === 'new') return runMessageChatNewAction(call);
      if (call.parsed.action === 'steer') return runMessageChatSteerAction(call);
      return runMessageChatSendAction(call);
    },
  };
}
