import type { ForgeHostStatus } from '../sidebar/ForgeHostFacade';
import * as path from 'node:path';
import { validateWorkFolder } from '../util/workFolderValidation';
import { currentWorkFolder } from '../util/workFolderScope';
import { foldDrivePath } from '../util/drivePath';
import { defaultWorkspaceRoot, windowWorkspaceRoot } from '../util/WorkspacePaths';
import type { ForgeConfig } from '../config/types';
import type { RegisteredTool, ToolHandlerContext } from './ToolRegistry';
import {
  actionFlags,
  actionList,
  MESSAGE_CHAT_MESSAGE_MAX_CHARS,
  MESSAGE_CHAT_MESSAGE_PART_CHARS,
  messageChatDefinition,
  requestSchema,
  requestShapeSchema,
} from './messageChatSchema';
import {
  createMessageChatActions,
  emitPromptActivity,
  MESSAGE_CHAT_NEW_CHATS_PER_HOUR_DEFAULT,
  pruneMessageChatWindow,
  type MessageChatActionContext,
  type MessageChatActionSidebar,
  type MessageChatWindow,
} from './messageChatActions';
import { localSend } from './messageChatLocalSend';
import { unattendedConversations, type UnattendedJobMeta } from '../chat/unattendedConversations';
import { formatChatMirrorLine } from '../chat/chatMessageText';
import {
  activeChatIds,
  chatRefs,
  closedChatHint,
  closedChatRefs,
  formatChatList,
  formatChatName,
  resolveChatReference,
  resolveViewTarget,
} from './chatMessageResolver';
import { peerNew, peerSend, peerSteer, peerView } from './messageChatPeerActions';
import {
  discoverPeers,
  formatPeerSection,
  peerWindowTarget,
  type PeerChatRef,
  type PeerContext,
} from './messageChatPeers';
import { resolvePeerTarget, type PeerTarget } from './messageChatPeerTarget';
import { peerWorkerTitle, pickWorkerModel } from './messageChatNewChat';
import { listRefusal, messageFrom } from './messageChatToolFormatting';
import { newChatApproval, newChatLoadRefusal, senderModelOf } from './messageChatApproval';
import type { IBackendPool } from '../backend/poolTypes';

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

  const boardWake = async (
    targetId: string,
    text: string,
    senderId: string,
    signal?: AbortSignal,
  ): Promise<string> => {
    const sidebar = options.getSidebar();
    if (!sidebar)
      return 'Error: message_chat needs the Forge sidebar to be open. Open it and retry.';
    const hostFacade = sidebar.getHostFacade();
    const status = hostFacade.status();
    const chats = chatRefs(status);
    const closed = closedChatRefs(status);
    const sender = chats.find((chat) => chat.id === senderId);
    if (!sender)
      return 'Error: the chat running board_post is no longer open. Retry from an open chat.';
    const window = windowFor(senderId);
    const at = now();
    pruneMessageChatWindow(window, at);
    const newChatsPerHour =
      options.getConfig?.().permissions?.chats?.new_chats_per_hour ??
      MESSAGE_CHAT_NEW_CHATS_PER_HOUR_DEFAULT;
    const base = {
      sidebar,
      sender,
      chats,
      selfId: senderId,
      ...(unattendedConversations.has(senderId)
        ? (() => {
            const job = unattendedConversations.jobMeta(senderId);
            return { unattended: job ? { job } : {} };
          })()
        : {}),
      ...(signal ? { signal } : {}),
      window,
      at,
      newChatsPerHour,
      formatName: formatChatName,
      refuse: (message: string) => listRefusal(message, chats, senderId),
      emitActivity: (id: string, message: string) => emitPromptActivity(hostFacade, id, message),
      formatMirrorLine: formatChatMirrorLine,
    };
    const local = resolveChatReference(targetId, chats, senderId);
    if (local.ok) {
      return localSend({
        ...base,
        message: text,
        target: local.chat,
        hostFacade,
        say: (result) => result,
      });
    }
    const peer = await resolvePeerTarget(targetId, peerContext(), listPeers, signal);
    if ('chat' in peer) {
      return peerSend({
        ...base,
        message: text,
        target: peer.chat,
        selfWorkspace: peer.selfWorkspace,
      });
    }
    if ('refusal' in peer) return listRefusal(peer.refusal, chats, senderId);
    return listRefusal(
      `Error: ${local.reason}${closedChatHint(local, targetId, closed, senderId)}${'note' in peer ? peer.note : ''}`,
      chats,
      senderId,
    );
  };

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
    approval: (args, gateContext) => {
      // C1: the GPU card that used to sit on `ask_local_agent`, now on the one
      // path that can start a worker. Keyed per target, so "Allow for this chat"
      // on one model never silences another model's card or the `steer` card.
      if (args['action'] === 'new' && typeof args['model'] === 'string' && options.getConfig) {
        const decision = newChatApproval({
          config: options.getConfig(),
          ...(options.exfilTaint ? { exfilTaint: options.exfilTaint } : {}),
          requestedModel: args['model'],
          ...(gateContext?.conversationId ? { conversationId: gateContext.conversationId } : {}),
          senderModel: senderModelOf(
            options.getSidebar()?.getHostFacade(),
            gateContext?.conversationId,
          ),
        });
        if (decision.card) return { detail: decision.detail, approvalKey: decision.approvalKey };
      }
      if (args['action'] !== 'steer' || !actionFlags(options.getConfig).steer) return undefined;
      const sidebar = options.getSidebar();
      if (!sidebar) return undefined;
      // Clanker is a chat's, so it is read for the chat that is sending: a chat the
      // owner armed may interrupt another chat without asking, and one they did not
      // arm still asks, whatever another tab in the same window is doing.
      const conversationId = gateContext?.conversationId;
      if (conversationId && sidebar.getHostFacade().clankerMode(conversationId)) {
        return undefined;
      }
      return {
        detail: 'Allow this chat to interrupt another chat and send it a steering message?',
        dangerous: true,
      };
    },
    handler: async (args, context?: ToolHandlerContext) => {
      // No `action` with a `message` means `send`. This is the audited slip (ten
      // calls refused for a missing `action` in seven chats), and
      // `send` is the least powerful action that takes a message: `new` creates
      // a chat and `steer` interrupts one, so neither is ever inferred here.
      // The inference happens in this tool's own parsing, ahead of the schema, so
      // `ToolRegistry.invalidArgs` cannot refuse the call for a field the tool is
      // about to fill in — which is why the schema requires nothing.
      const inferredSend =
        args['action'] === undefined &&
        typeof args['message'] === 'string' &&
        args['message'].length > 0;
      const effectiveArgs: Record<string, unknown> = inferredSend
        ? { ...args, action: 'send' }
        : args;
      if (effectiveArgs['action'] === undefined) {
        // Thrown rather than returned, so `ToolDispatch` prefixes `Error:` and
        // records the failure in the streak that can strip a model's tools: this
        // call replaced a thrown ZodError, so it must still count as a failure.
        throw new Error(
          'message_chat needs `action` ' +
            `(one of: ${actionList(actionFlags(options.getConfig)).join(', ')}) or a ` +
            '`message` to send. Call it with `action` set to `list` to see the chats.',
        );
      }
      // Said on every send-path result, so the session log shows the tool inferred
      // an action rather than the model having chosen one.
      const say = (result: string): string =>
        inferredSend ? `${result}\nNo \`action\` was given, so \`send\` was used.` : result;
      // The length refusal has to be actionable. "Shorten it and resend" gives a
      // model no target, and a worker's report is long by nature — one chat tried
      // a 5,495-character report five times and was refused every time. Parts are
      // counted against 10,000 rather than the 16,000 cap, so a part that is
      // re-measured by eye still fits, and one throw replaces five retries.
      const rawMessage = effectiveArgs['message'];
      if (typeof rawMessage === 'string' && rawMessage.length > MESSAGE_CHAT_MESSAGE_MAX_CHARS) {
        const parts = Math.ceil(rawMessage.length / MESSAGE_CHAT_MESSAGE_PART_CHARS);
        throw new Error(
          `message_chat message is ${rawMessage.length} characters; the limit is ` +
            `${MESSAGE_CHAT_MESSAGE_MAX_CHARS}. Send it as ${parts} ` +
            `${parts === 1 ? 'message' : 'messages'}.`,
        );
      }
      const draft = requestShapeSchema.parse(effectiveArgs);
      const flags = actionFlags(options.getConfig);
      if (draft.action === 'new' && !flags.newChat) {
        return 'Error: `new` is not enabled in this window.';
      }
      if (draft.action === 'steer' && !flags.steer) {
        return 'Error: `steer` is not enabled in this window.';
      }
      const parsed = requestSchema(flags).parse(effectiveArgs);
      let sidebar: MessageChatSidebar | undefined;
      try {
        sidebar = options.getSidebar();
      } catch (error) {
        return `Error: message_chat could not reach the sidebar: ${String(error)}. Open the Forge sidebar and retry.`;
      }
      if (!sidebar) {
        return 'Error: message_chat needs the Forge sidebar to be open. Open it and retry.';
      }

      let status: ForgeHostStatus;
      let hostFacade: ReturnType<MessageChatSidebar['getHostFacade']>;
      try {
        hostFacade = sidebar.getHostFacade();
        status = hostFacade.status();
      } catch (error) {
        return `Error: message_chat could not read the open chats: ${String(error)}. Reopen the Forge sidebar and retry.`;
      }
      const chats = chatRefs(status);
      // The closed chats in recent history: what `view` falls back to, and what
      // the send/steer refusals mention when a reference matched one of them.
      const closed = closedChatRefs(status);
      const selfId = context?.conversationId;
      if (!selfId) {
        return listRefusal('Error: message_chat requires an active chat turn.', chats, '');
      }
      const sender = chats.find((chat) => chat.id === selfId);
      if (!sender) {
        return listRefusal(
          'Error: the chat running message_chat is no longer open. Retry from an open chat.',
          chats,
          selfId,
        );
      }
      const latestPeerWriter = hostFacade.getConversation?.(selfId)?.latestPeerWriter;

      if (parsed.action === 'list') {
        if (parsed.to !== undefined || parsed.message !== undefined) {
          return listRefusal(
            'Error: `list` does not take `to` or `message`; call it with only `action`.',
            chats,
            selfId,
          );
        }
        const local = formatChatList(chats, selfId);
        const ctx = peerContext();
        if (!ctx) return local;
        // Re-read disk every call: a window that reloads comes back with a new
        // id and token, and a cached list would name the one that went away.
        const { peers, unreachable } = await listPeers(ctx, context?.abortSignal);
        return `${local}${formatPeerSection(peers, unreachable)}`;
      }

      const window = windowFor(selfId);
      const at = now();
      pruneMessageChatWindow(window, at);
      // `new_chats_per_hour` is the owner's dial on how many workers one chat may
      // open in a window; the config default is 100,
      // counted against the same 30-minute window as sends and wakes.
      const newChatsPerHour =
        options.getConfig?.().permissions?.chats?.new_chats_per_hour ??
        MESSAGE_CHAT_NEW_CHATS_PER_HOUR_DEFAULT;
      // What every action that touches another chat needs, assembled once: the
      // branches differ only in the message they send and the chat they aim it at.
      const baseContext = {
        sidebar,
        sender,
        chats,
        selfId,
        ...((): { unattended?: { job?: UnattendedJobMeta } } => {
          if (!unattendedConversations.has(selfId)) return {};
          const job = unattendedConversations.jobMeta(selfId);
          return { unattended: job ? { job } : {} };
        })(),
        window,
        at,
        newChatsPerHour,
        ...(context?.abortSignal ? { signal: context.abortSignal } : {}),
        formatName: formatChatName,
        refuse: (message: string) => listRefusal(message, chats, selfId),
        emitActivity: (id: string, text: string) => emitPromptActivity(hostFacade, id, text),
        formatMirrorLine: formatChatMirrorLine,
      };

      /** Only id references are portable across windows; tabs and titles are local. */
      const peerOf = (ref: string | undefined) =>
        resolvePeerTarget(ref, peerContext(), listPeers, context?.abortSignal);
      const peerRefForOmitted = (ref: string | undefined): string | undefined =>
        !ref?.trim() ? latestPeerWriter?.id : ref;
      /** The refusal for a `to` matched nowhere, plus what the other windows have
       *  to say about it — that it lives next door, or that this window cannot
       *  ask and which switch would let it. */
      const unmatchedRefusal = async (peer: PeerTarget): Promise<string> => {
        if ('refusal' in peer) return listRefusal(peer.refusal, chats, selfId);
        const effectiveRef = peerRefForOmitted(parsed.to);
        const actualResolution = resolveChatReference(effectiveRef, chats, selfId);
        if (actualResolution.ok) {
          return listRefusal(
            `Error: "${actualResolution.chat.title}" is open here; pass its id or tab number with \`to\`.`,
            chats,
            selfId,
          );
        }
        return listRefusal(
          `Error: ${actualResolution.reason}${closedChatHint(actualResolution, effectiveRef, closed, selfId)}${
            'note' in peer ? peer.note : ''
          }`,
          chats,
          selfId,
        );
      };

      /** What a peer action needs on top of the local context: the chat, the
       *  message and this window's folder (the prompt names it, so the other chat
       *  knows where to answer). */
      const peerBase = (target: PeerChatRef, selfWorkspace: string, message: string) => ({
        ...baseContext,
        message,
        target,
        selfWorkspace,
      });

      if (parsed.action === 'view') {
        const target = resolveViewTarget(parsed.to, chats, closed, selfId);
        if (!target.ok) {
          // A full id this window does not hold may belong to a peer window: the
          // same read, answered there and rendered by the same function.
          const peer = await peerOf(parsed.to);
          if ('chat' in peer)
            return peerView({
              target: peer.chat,
              ...(context?.abortSignal ? { signal: context.abortSignal } : {}),
            });
          return target.refusal;
        }
        try {
          // A read, so it burns nothing: no send, no wake, no new-chat or steer
          // counter, and a supervisor can watch a worker as often as it has turns.
          return actions.view({
            ...baseContext,
            message: '',
            formatMessage: () => '',
            target: target.chat,
          });
        } catch (error) {
          return listRefusal(
            `Error: message_chat could not read ${formatChatName(target.chat)}: ${String(error)}.`,
            chats,
            selfId,
          );
        }
      }

      if (parsed.action === 'new') {
        const workerMessage = parsed.message ?? '';
        let workFolder: string | undefined;
        const requestedFolder = parsed.folder ?? currentWorkFolder();
        if (requestedFolder !== undefined) {
          const root = defaultWorkspaceRoot();
          if (!root) return 'Error: an open workspace folder is required for folder.';
          const windowRoot = windowWorkspaceRoot();
          if (!windowRoot) return 'Error: an open workspace folder is required for folder.';
          const resolved = path.resolve(root, foldDrivePath(requestedFolder));
          const checked = await validateWorkFolder(resolved, windowRoot);
          if (!checked.ok) return `Error: ${checked.message}`;
          workFolder = checked.folder;
        }
        // The default is the model this chat is already on, not the window's
        // active model: a supervisor's worker should reuse the engine its
        // supervisor is talking through, and anything else loads a second one.
        const model = pickWorkerModel({
          ...(parsed.model !== undefined ? { requested: parsed.model } : {}),
          ...(sender.model ? { senderModel: sender.model } : {}),
          openedHere: parsed.window === undefined,
          ...(options.getConfig ? { config: options.getConfig() } : {}),
        });
        if ('refusal' in model) return listRefusal(model.refusal, chats, selfId);
        const pinModel = model.pinModel;
        // C2 then C1, before a chat exists: a worker opened to fail is a chat
        // somebody has to close. The external-engine hold is machine-wide, so it
        // is checked even for a chat that opens next door; the slot table is this
        // window's own, so it is read only for a chat that opens here.
        if (pinModel && pinModel !== sender.model && options.getConfig) {
          const loadRefusal = newChatLoadRefusal({
            config: options.getConfig(),
            requestedModel: pinModel,
            ...(sender.model ? { senderModel: sender.model } : {}),
            // The slot table belongs to the window that will open the chat, so
            // it is read only for a chat that opens here; the external-engine
            // hold above is machine-wide and is checked either way.
            pool: parsed.window === undefined ? options.getBackendPool?.() : undefined,
          });
          if (loadRefusal) return loadRefusal;
        }
        // A `window` names another window, and that one owns its own sidebar,
        // chat cap and prologue lock — so this window only asks, and burns the
        // same counters a local `new` would.
        if (parsed.window !== undefined) {
          const where = await peerWindowTarget(
            parsed.window,
            peerContext(),
            listPeers,
            context?.abortSignal,
          );
          if (!('peer' in where)) return listRefusal(where.refusal, chats, selfId);
          return peerNew({
            ...baseContext,
            message: workerMessage,
            ...where,
            title: peerWorkerTitle(sender, workerMessage),
            ...(pinModel ? { pinModel } : {}),
          });
        }
        const actionContext: MessageChatActionContext = {
          ...baseContext,
          message: workerMessage,
          steerAvailable: flags.steer,
          ...(pinModel ? { pinModel } : {}),
          ...(parsed.clanker === false ? { clankerOff: true } : {}),
          ...(workFolder ? { workFolder } : {}),
          formatMessage: () => messageFrom(sender, chats, workerMessage),
        };
        return actions.createNewChat(actionContext);
      }

      if (parsed.action === 'steer') {
        if (parsed.message === undefined) {
          return listRefusal(
            'Error: `steer` requires `message`. Pass `message` with the text to deliver.',
            chats,
            selfId,
          );
        }
        const steerMessage = parsed.message;
        const resolution = resolveChatReference(parsed.to, chats, selfId);
        if (!resolution.ok) {
          // An id this window does not know may identify a peer chat; the steer
          // goes there using that window's fresh report of the chat.
          const peer = await peerOf(peerRefForOmitted(parsed.to));
          if ('chat' in peer)
            return await peerSteer({
              ...peerBase(peer.chat, peer.selfWorkspace, steerMessage),
              steerAction: actions.steer,
            });
          return await unmatchedRefusal(peer);
        }
        const actionContext: MessageChatActionContext = {
          ...baseContext,
          message: steerMessage,
          formatMessage: () => messageFrom(sender, chats, steerMessage),
        };
        return actions.steer({
          ...actionContext,
          target: resolution.chat,
          activeIds: activeChatIds(status),
          deliver: (text, conversationId, running) =>
            sidebar.deliverChatMessage(text, conversationId, running),
          ...(parsed.to ? { to: parsed.to } : {}),
        });
      }

      if (parsed.message === undefined) {
        return listRefusal(
          'Error: `send` requires `message`. Pass `message` with the text to deliver.',
          chats,
          selfId,
        );
      }

      const resolution = resolveChatReference(parsed.to, chats, selfId);
      if (!resolution.ok) {
        // An id this window does not know may identify a peer chat; no local
        // guard or counter runs a message sent there.
        const peer = await peerOf(peerRefForOmitted(parsed.to));
        if ('chat' in peer)
          return say(await peerSend(peerBase(peer.chat, peer.selfWorkspace, parsed.message)));
        return say(await unmatchedRefusal(peer));
      }
      return await localSend({
        ...baseContext,
        message: parsed.message,
        target: resolution.chat,
        hostFacade,
        say,
      });
    },
  };
}
