/**
 * One `message_chat` call, resolved before an action is chosen: what the model
 * asked for (validated, with the `send` default inferred), the chats this window
 * can see, and the shared action context that every delivery path burns its
 * send / idle-wake / new-chat counters through.
 *
 * Split out of `messageChatTool.ts` for the clone-ready function wave
 * (`docs/plans/CLONE_READY_PLAN.md`, set T3): the tool's `handler` was 274 code
 * lines at complexity 70, so a reader met argument inference, schema parsing,
 * sidebar resolution and all five actions in one body. The inference and the
 * resolution sit here, the five actions in `messageChatDispatch.ts`, and the
 * tool file keeps its wiring and the routing. No text, order or side effect on
 * any of these paths changed.
 */

import { z } from 'zod';
import type { ForgeHostStatus } from '../sidebar/ForgeHostFacade';
import type { ForgeConfig } from '../config/types';
import { unattendedConversations, type UnattendedJobMeta } from '../chat/unattendedConversations';
import { formatChatMirrorLine } from '../chat/chatMessageText';
import { chatRefs, closedChatRefs, formatChatName, type ChatRef } from './chatMessageResolver';
import type { ToolHandlerContext } from './ToolRegistry';
import {
  actionFlags,
  actionList,
  MESSAGE_CHAT_MESSAGE_MAX_CHARS,
  MESSAGE_CHAT_MESSAGE_PART_CHARS,
  requestSchema,
  requestShapeSchema,
  type MessageChatActionFlags,
} from './messageChatSchema';
import { listRefusal } from './messageChatToolFormatting';
import { discoverPeers, type PeerContext } from './messageChatPeers';
import {
  createMessageChatActions,
  emitPromptActivity,
  MESSAGE_CHAT_NEW_CHATS_PER_HOUR_DEFAULT,
  type MessageChatActionContext,
  type MessageChatActionSidebar,
  type MessageChatWindow,
} from './messageChatActions';
import type { IBackendPool } from '../backend/poolTypes';
import type { AgentSenderMetadata } from '../agentMesh/links/chatAgentLinks';

/** What the model sent, once `requestShapeSchema` has checked it. */
export type MessageChatRequest = z.infer<typeof requestShapeSchema>;

/** The chats this call can see, read once: what `list` prints, what a `to`
 *  reference is resolved against, and what the refusals name when it matches
 *  nothing. */
export interface MessageChatUniverse {
  sidebar: MessageChatActionSidebar;
  hostFacade: ReturnType<MessageChatActionSidebar['getHostFacade']>;
  status: ForgeHostStatus;
  chats: ChatRef[];
  /** The closed chats in recent history: what `view` falls back to, and what the
   *  send/steer refusals mention when a reference matched one of them. */
  closed: ChatRef[];
  selfId: string;
  sender: ChatRef;
  /** The last chat that wrote to this one over the bus: what an omitted `to`
   *  falls back to on the send/steer peer path. */
  latestPeerWriter?: { id: string; title: string } | undefined;
  /** The external agent session that started or steered the current turn, when
   *  any: an omitted `to` on `send` cannot reach an agent session via `message_chat`. */
  turnAgentSender?: AgentSenderMetadata | undefined;
  /** The source turn's abort signal, so a stopped turn cancels a peer probe. */
  signal?: AbortSignal | undefined;
}

/** The fields of `MessageChatActionContext` that do not depend on which action
 *  ran: every branch differs only in the message it sends and the chat it aims
 *  it at, so the rest is built once per call. */
export type MessageChatBaseContext = Omit<MessageChatActionContext, 'message' | 'formatMessage'>;

/** Everything one call resolved before its action runs. The per-action
 *  functions in `messageChatDispatch.ts` read a subset each and name it on
 *  themselves; `base` is the record the delivery paths already shared before
 *  this split, and `parsed`/`say`/`flags` are what the dispatcher derived. */
export interface MessageChatCall extends MessageChatUniverse {
  parsed: MessageChatRequest;
  flags: MessageChatActionFlags;
  /** Appends the "no `action` was given, so `send` was used" note to every
   *  send-path result. */
  say: (result: string) => string;
  base: MessageChatBaseContext;
  /** This window's bus address, or undefined while the bus is off — which keeps
   *  every peer branch off. */
  peerContext: () => PeerContext | undefined;
  /** How the other windows are found. */
  listPeers: typeof discoverPeers;
  /** The three action implementations this tool routes to (`view` reads,
   *  `steer` interrupts, `createNewChat` opens); each action calls only its
   *  own. */
  actions: ReturnType<typeof createMessageChatActions>;
  /** This window's config, read only by `new`: the worker-model choice and the
   *  load refusal before a chat exists. */
  getConfig?: () => ForgeConfig;
  /** This window's backend pool, read only by `new`'s slot check, and only for
   *  a chat that opens here. */
  getBackendPool?: () => IBackendPool | undefined;
}

/** Either the refusal the caller must hand back verbatim, or the validated
 *  request with the note-applying `say` the send path wraps its results in. */
export type MessageChatParseResult =
  | { refusal: string }
  | {
      parsed: MessageChatRequest;
      say: (result: string) => string;
      flags: MessageChatActionFlags;
    };

/** Validate the call: infer `send` from a bare `message`, refuse a message over
 *  the cap and a missing `action` by throwing (so `ToolDispatch` counts the
 *  failure), and refuse an action this window does not enable by returning the
 *  sentence the tool has always answered with. */
export function parseMessageChatArguments(
  args: Record<string, unknown>,
  getConfig: (() => ForgeConfig) | undefined,
): MessageChatParseResult {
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
  const effectiveArgs: Record<string, unknown> = inferredSend ? { ...args, action: 'send' } : args;
  if (effectiveArgs['action'] === undefined) {
    // Thrown rather than returned, so `ToolDispatch` prefixes `Error:` and
    // records the failure in the streak that can strip a model's tools: this
    // call replaced a thrown ZodError, so it must still count as a failure.
    throw new Error(
      'message_chat needs `action` ' +
        `(one of: ${actionList(actionFlags(getConfig)).join(', ')}) or a ` +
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
  const flags = actionFlags(getConfig);
  if (draft.action === 'new' && !flags.newChat) {
    return { refusal: 'Error: `new` is not enabled in this window.' };
  }
  if (draft.action === 'steer' && !flags.steer) {
    return { refusal: 'Error: `steer` is not enabled in this window.' };
  }
  return { parsed: requestSchema(flags).parse(effectiveArgs), say, flags };
}

function latestTurnAgentSender(
  messages:
    | readonly { role: string; internal?: boolean; agentSender?: AgentSenderMetadata }[]
    | undefined,
): AgentSenderMetadata | undefined {
  if (!messages) return undefined;
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const message = messages[i];
    // Forge's own notes (inbox, file-change reminder, elapsed time) are user rows
    // too; skip them so one landing after the steer does not hide its sender.
    if (message?.role === 'user' && message.internal !== true) return message.agentSender;
  }
  return undefined;
}

/** Either the refusal this call cannot get past, or the chats it may reach. */
export type MessageChatUniverseResult = { refusal: string } | { universe: MessageChatUniverse };

/** Read the sidebar, its host facade and the open chats once per call. Every
 *  failure here is the same sentence the dispatcher answered with before the
 *  split: a sidebar that throws, a sidebar that is not open, a status read that
 *  throws, no active chat turn, and a sender that closed mid-turn. */
export function resolveMessageChatUniverse(
  getSidebar: () => MessageChatActionSidebar | undefined,
  context: ToolHandlerContext | undefined,
): MessageChatUniverseResult {
  let sidebar: MessageChatActionSidebar | undefined;
  try {
    sidebar = getSidebar();
  } catch (error) {
    return {
      refusal: `Error: message_chat could not reach the sidebar: ${String(error)}. Open the Forge sidebar and retry.`,
    };
  }
  if (!sidebar) {
    return {
      refusal: 'Error: message_chat needs the Forge sidebar to be open. Open it and retry.',
    };
  }

  let status: ForgeHostStatus;
  let hostFacade: ReturnType<MessageChatActionSidebar['getHostFacade']>;
  try {
    hostFacade = sidebar.getHostFacade();
    status = hostFacade.status();
  } catch (error) {
    return {
      refusal: `Error: message_chat could not read the open chats: ${String(error)}. Reopen the Forge sidebar and retry.`,
    };
  }
  const chats = chatRefs(status);
  // The closed chats in recent history: what `view` falls back to, and what the
  // send/steer refusals mention when a reference matched one of them.
  const closed = closedChatRefs(status);
  const selfId = context?.conversationId;
  if (!selfId) {
    return {
      refusal: listRefusal('Error: message_chat requires an active chat turn.', chats, ''),
    };
  }
  const sender = chats.find((chat) => chat.id === selfId);
  if (!sender) {
    return {
      refusal: listRefusal(
        'Error: the chat running message_chat is no longer open. Retry from an open chat.',
        chats,
        selfId,
      ),
    };
  }
  const conversation = hostFacade.getConversation?.(selfId);
  const latestPeerWriter = conversation?.latestPeerWriter;
  const turnAgentSender = latestTurnAgentSender(conversation?.messages);
  return {
    universe: {
      sidebar,
      hostFacade,
      status,
      chats,
      closed,
      selfId,
      sender,
      ...(latestPeerWriter ? { latestPeerWriter } : {}),
      ...(turnAgentSender ? { turnAgentSender } : {}),
      ...(context?.abortSignal ? { signal: context.abortSignal } : {}),
    },
  };
}

/** What every action that touches another chat needs, assembled once: the
 *  branches differ only in the message they send and the chat they aim it at. */
export function buildMessageChatBaseContext(
  universe: MessageChatUniverse,
  window: MessageChatWindow,
  at: number,
  newChatsPerHour: number,
): MessageChatBaseContext {
  const { sidebar, hostFacade, sender, chats, selfId, signal } = universe;
  return {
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
    ...(signal ? { signal } : {}),
    formatName: formatChatName,
    refuse: (message: string) => listRefusal(message, chats, selfId),
    emitActivity: (id: string, text: string) => emitPromptActivity(hostFacade, id, text),
    formatMirrorLine: formatChatMirrorLine,
  };
}

/** `permissions.chats.new_chats_per_hour`, or the shipped default: the owner's
 *  dial on how many workers one chat may open in a window, counted against the
 *  same 30-minute window as sends and wakes. */
export function messageChatNewChatsPerHour(getConfig: (() => ForgeConfig) | undefined): number {
  return (
    getConfig?.().permissions?.chats?.new_chats_per_hour ?? MESSAGE_CHAT_NEW_CHATS_PER_HOUR_DEFAULT
  );
}
