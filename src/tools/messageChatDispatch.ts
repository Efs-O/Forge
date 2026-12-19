/**
 * The five `message_chat` actions, one function each: `list`, `view`, `new`,
 * `steer` and `send`.
 *
 * Split out of `messageChatTool.ts`'s `handler` for the clone-ready function
 * wave (`docs/plans/CLONE_READY_PLAN.md`, set T3). The seam is the action the
 * model already named: each function here takes the resolved
 * `MessageChatCall` (see `messageChatCall.ts`) and reads only the fields its
 * own action uses — `list` the chat list and the peer probe, `view` the closed
 * chats and `actions.view`, `new` the config, the backend pool and
 * `actions.createNewChat`, `steer` the sidebar's delivery port and
 * `actions.steer`, `send` the local send path. The routing order and every
 * sentence the model reads are unchanged.
 */

import * as path from 'node:path';
import { validateWorkFolder } from '../util/workFolderValidation';
import { currentWorkFolder } from '../util/workFolderScope';
import { foldDrivePath } from '../util/drivePath';
import { defaultWorkspaceRoot, windowWorkspaceRoot } from '../util/WorkspacePaths';
import {
  activeChatIds,
  closedChatHint,
  formatChatList,
  formatChatName,
  resolveChatReference,
  resolveViewTarget,
} from './chatMessageResolver';
import {
  discoverPeers,
  formatPeerSection,
  peerWindowTarget,
  type PeerChatRef,
} from './messageChatPeers';
import { resolvePeerTarget, type PeerTarget } from './messageChatPeerTarget';
import { peerWorkerTitle, pickWorkerModel } from './messageChatNewChat';
import { listRefusal, messageFrom } from './messageChatToolFormatting';
import { newChatLoadRefusal } from './messageChatApproval';
import { localSend } from './messageChatLocalSend';
import { peerNew, peerSend, peerSteer, peerView } from './messageChatPeerActions';
import type { PeerContext } from './messageChatPeers';
import { laneCapRefusal } from '../agentMesh/bus/laneCap';
import { agentDisplayName } from '../agentMesh/links/chatAgentLinks';
import type { MessageChatCall, MessageChatRequest, MessageChatUniverse } from './messageChatCall';

/** The model a message to (or opening of) a chat would run on: that chat's own
 *  model, this window's active model when the chat pins none, and nothing when
 *  neither says — which means there is no server to charge. */
function chatModel(call: MessageChatCall, model?: string): string | undefined {
  return model ?? call.getConfig?.().active_model ?? undefined;
}

/** The running-chat cap for an action that would start a turn in this window:
 *  the refusal when the model's server already runs as many chats as it serves
 *  at once (`agentMesh/bus/laneCap.ts`), else undefined. A target that is
 *  already running only queues, so it is let through without asking the peers.
 *  A chat opened in another window is checked by that window's own admission
 *  route, so a `window:` `new` never pays for a read here. */
async function laneRoomRefusal(
  call: MessageChatCall,
  model: string | undefined,
  targetId?: string,
): Promise<string | undefined> {
  const config = call.getConfig?.();
  if (!config || model === undefined) return undefined;
  const refusal = await laneCapRefusal({
    config,
    model,
    local: call.status,
    peerContext: call.peerContext(),
    discover: call.listPeers,
    ...(call.signal ? { signal: call.signal } : {}),
    ...(targetId === undefined ? {} : { targetId }),
  });
  return refusal ? `Error: ${refusal}` : undefined;
}

/** Only id references are portable across windows; tabs and titles are local. */
function peerOf(call: MessageChatCall, ref: string | undefined): Promise<PeerTarget> {
  return resolvePeerTarget(ref, call.peerContext(), call.listPeers, call.signal);
}

/** An omitted or blank `to` on a send or a steer means the chat that last wrote
 *  to this one over the bus, when there was one. */
function peerRefForOmitted(call: MessageChatCall, ref: string | undefined): string | undefined {
  return !ref?.trim() ? call.latestPeerWriter?.id : ref;
}

/** The refusal for a `to` matched nowhere, plus what the other windows have
 *  to say about it — that it lives next door, or that this window cannot
 *  ask and which switch would let it. */
async function unmatchedPeerRefusal(call: MessageChatCall, peer: PeerTarget): Promise<string> {
  if ('refusal' in peer) return listRefusal(peer.refusal, call.chats, call.selfId);
  const effectiveRef = peerRefForOmitted(call, call.parsed.to);
  const actualResolution = resolveChatReference(effectiveRef, call.chats, call.selfId);
  if (actualResolution.ok) {
    return listRefusal(
      `Error: "${actualResolution.chat.title}" is open here; pass its id or tab number with \`to\`.`,
      call.chats,
      call.selfId,
    );
  }
  return listRefusal(
    `Error: ${actualResolution.reason}${closedChatHint(actualResolution, effectiveRef, call.closed, call.selfId)}${
      'note' in peer ? peer.note : ''
    }`,
    call.chats,
    call.selfId,
  );
}

/** What a peer action needs on top of the local context: the chat, the
 *  message and this window's folder (the prompt names it, so the other chat
 *  knows where to answer). */
function peerSendContext(
  call: MessageChatCall,
  target: PeerChatRef,
  selfWorkspace: string,
  message: string,
) {
  return { ...call.base, message, target, selfWorkspace };
}

/** `list`: every chat in every window, open ones first. Reads the chat list and
 *  the peer probe only — no counters, no delivery. */
export async function runMessageChatListAction(
  universe: MessageChatUniverse,
  parsed: MessageChatRequest,
  peerContext: () => PeerContext | undefined,
  listPeers: typeof discoverPeers,
): Promise<string> {
  if (parsed.to !== undefined || parsed.message !== undefined) {
    return listRefusal(
      'Error: `list` does not take `to` or `message`; call it with only `action`.',
      universe.chats,
      universe.selfId,
    );
  }
  const local = formatChatList(universe.chats, universe.selfId);
  const ctx = peerContext();
  if (!ctx) return local;
  // Re-read disk every call: a window that reloads comes back with a new
  // id and token, and a cached list would name the one that went away.
  const { peers, unreachable } = await listPeers(ctx, universe.signal);
  return `${local}${formatPeerSection(peers, unreachable)}`;
}

/** `view`: read one named chat's last prompt/answer pairs, here or in another
 *  window. Reads the closed chats and `actions.view`; burns nothing. */
export async function runMessageChatViewAction(call: MessageChatCall): Promise<string> {
  const target = resolveViewTarget(call.parsed.to, call.chats, call.closed, call.selfId);
  if (!target.ok) {
    // A full id this window does not hold may belong to a peer window: the
    // same read, answered there and rendered by the same function.
    const peer = await peerOf(call, call.parsed.to);
    if ('chat' in peer)
      return peerView({
        target: peer.chat,
        ...(call.signal ? { signal: call.signal } : {}),
      });
    return target.refusal;
  }
  try {
    // A read, so it burns nothing: no send, no wake, no new-chat or steer
    // counter, and a supervisor can watch a worker as often as it has turns.
    return call.actions.view({
      ...call.base,
      message: '',
      formatMessage: () => '',
      target: target.chat,
    });
  } catch (error) {
    return listRefusal(
      `Error: message_chat could not read ${formatChatName(target.chat)}: ${String(error)}.`,
      call.chats,
      call.selfId,
    );
  }
}

/** The `folder` argument, resolved against this window's workspace root and
 *  checked for a work tree the new chat may actually work in. Each refusal is
 *  the sentence the tool has always answered with. */
async function resolveNewChatWorkFolder(
  requestedFolder: string,
): Promise<{ refusal: string } | { workFolder: string }> {
  const root = defaultWorkspaceRoot();
  if (!root) return { refusal: 'Error: an open workspace folder is required for folder.' };
  const windowRoot = windowWorkspaceRoot();
  if (!windowRoot) return { refusal: 'Error: an open workspace folder is required for folder.' };
  const resolved = path.resolve(root, foldDrivePath(requestedFolder));
  const checked = await validateWorkFolder(resolved, windowRoot);
  if (!checked.ok) return { refusal: `Error: ${checked.message}` };
  return { workFolder: checked.folder };
}

/** Which model the fresh chat may be pinned to, and why a pin is refused.
 *  The default is the model this chat is already on, not the window's
 *  active model: a supervisor's worker should reuse the engine its
 *  supervisor is talking through, and anything else loads a second one.
 *  C2 then C1, before a chat exists: a worker opened to fail is a chat
 *  somebody has to close. The external-engine hold is machine-wide, so it
 *  is checked even for a chat that opens next door; the slot table is this
 *  window's own, so it is read only for a chat that opens here. */
function resolveNewChatPinModel(
  call: MessageChatCall,
): { refusal: string } | { pinModel?: string } {
  const model = pickWorkerModel({
    ...(call.parsed.model !== undefined ? { requested: call.parsed.model } : {}),
    ...(call.sender.model ? { senderModel: call.sender.model } : {}),
    openedHere: call.parsed.window === undefined,
    ...(call.getConfig ? { config: call.getConfig() } : {}),
  });
  if ('refusal' in model) return { refusal: listRefusal(model.refusal, call.chats, call.selfId) };
  const pinModel = model.pinModel;
  if (pinModel && pinModel !== call.sender.model && call.getConfig) {
    const loadRefusal = newChatLoadRefusal({
      config: call.getConfig(),
      requestedModel: pinModel,
      ...(call.sender.model ? { senderModel: call.sender.model } : {}),
      // The slot table belongs to the window that will open the chat, so
      // it is read only for a chat that opens here; the external-engine
      // hold above is machine-wide and is checked either way.
      pool: call.parsed.window === undefined ? call.getBackendPool?.() : undefined,
    });
    if (loadRefusal) return { refusal: loadRefusal };
  }
  return pinModel ? { pinModel } : {};
}

/** `new`: open a fresh chat and send its first message — here, or in the window
 *  `window` names. Reads the config (the worker-model choice and the load
 *  refusal), this window's backend pool (the slot read, only for a chat that
 *  opens here) and `actions.createNewChat`. */
export async function runMessageChatNewAction(call: MessageChatCall): Promise<string> {
  const workerMessage = call.parsed.message ?? '';
  let workFolder: string | undefined;
  const requestedFolder = call.parsed.folder ?? currentWorkFolder();
  if (requestedFolder !== undefined) {
    const checkedFolder = await resolveNewChatWorkFolder(requestedFolder);
    if ('refusal' in checkedFolder) return checkedFolder.refusal;
    workFolder = checkedFolder.workFolder;
  }
  const pin = resolveNewChatPinModel(call);
  if ('refusal' in pin) return pin.refusal;
  const pinModel = pin.pinModel;
  // A `window` names another window, and that one owns its own sidebar,
  // chat cap and prologue lock — so this window only asks, and burns the
  // same counters a local `new` would.
  if (call.parsed.window !== undefined) {
    const where = await peerWindowTarget(
      call.parsed.window,
      call.peerContext(),
      call.listPeers,
      call.signal,
    );
    if (!('peer' in where)) return listRefusal(where.refusal, call.chats, call.selfId);
    return peerNew({
      ...call.base,
      message: workerMessage,
      ...where,
      title: peerWorkerTitle(call.sender, workerMessage),
      ...(pinModel ? { pinModel } : {}),
    });
  }
  const laneRefusal = await laneRoomRefusal(call, chatModel(call, pinModel));
  if (laneRefusal) return laneRefusal;
  return call.actions.createNewChat({
    ...call.base,
    message: workerMessage,
    steerAvailable: call.flags.steer,
    ...(pinModel ? { pinModel } : {}),
    ...(call.parsed.clanker === false ? { clankerOff: true } : {}),
    ...(workFolder ? { workFolder } : {}),
    formatMessage: () => messageFrom(call.sender, call.chats, workerMessage),
  });
}

/** `steer`: send a message to a chat, interrupting its active turn when it is
 *  busy. Reads the sidebar's delivery port and `actions.steer`. */
export async function runMessageChatSteerAction(call: MessageChatCall): Promise<string> {
  if (call.parsed.message === undefined) {
    return listRefusal(
      'Error: `steer` requires `message`. Pass `message` with the text to deliver.',
      call.chats,
      call.selfId,
    );
  }
  const steerMessage = call.parsed.message;
  const resolution = resolveChatReference(call.parsed.to, call.chats, call.selfId);
  if (!resolution.ok) {
    // An id this window does not know may identify a peer chat; the steer
    // goes there using that window's fresh report of the chat.
    const peer = await peerOf(call, peerRefForOmitted(call, call.parsed.to));
    if ('chat' in peer)
      return await peerSteer({
        ...peerSendContext(call, peer.chat, peer.selfWorkspace, steerMessage),
        steerAction: call.actions.steer,
      });
    return await unmatchedPeerRefusal(call, peer);
  }
  const steerLaneRefusal = await laneRoomRefusal(
    call,
    chatModel(call, resolution.chat.model),
    resolution.chat.id,
  );
  if (steerLaneRefusal) return steerLaneRefusal;
  return call.actions.steer({
    ...call.base,
    message: steerMessage,
    formatMessage: () => messageFrom(call.sender, call.chats, steerMessage),
    target: resolution.chat,
    activeIds: activeChatIds(call.status),
    deliver: (text, conversationId, running) =>
      call.sidebar.deliverChatMessage(text, conversationId, running),
    ...(call.parsed.to ? { to: call.parsed.to } : {}),
  });
}

/** `send`: deliver a message to a chat, here or in another window. Also the
 *  action a bare `message` was inferred to. Reads the local send path and the
 *  peer send route; wraps every result in `call.say`. */
export async function runMessageChatSendAction(call: MessageChatCall): Promise<string> {
  if (call.parsed.message === undefined) {
    return listRefusal(
      'Error: `send` requires `message`. Pass `message` with the text to deliver.',
      call.chats,
      call.selfId,
    );
  }
  if (!call.parsed.to?.trim() && call.turnAgentSender) {
    const senderName = agentDisplayName(call.turnAgentSender.kind);
    if (/\bhold\b/iu.test(call.parsed.message)) {
      return call.say(
        `This hold came from ${senderName} (an agent session); no reply is needed, go straight to wait-ci-free.mjs.`,
      );
    }
    return call.say(
      `This turn came from ${senderName} (an agent session); \`message_chat\` reaches Forge chats only, so nothing was sent. Put your reply in your final response, or pass \`to\` to message a Forge chat.`,
    );
  }
  const resolution = resolveChatReference(call.parsed.to, call.chats, call.selfId);
  if (!resolution.ok) {
    // An id this window does not know may identify a peer chat; no local
    // guard or counter runs a message sent there.
    const peer = await peerOf(call, peerRefForOmitted(call, call.parsed.to));
    if ('chat' in peer)
      return call.say(
        await peerSend(peerSendContext(call, peer.chat, peer.selfWorkspace, call.parsed.message)),
      );
    return call.say(await unmatchedPeerRefusal(call, peer));
  }
  const sendLaneRefusal = await laneRoomRefusal(
    call,
    chatModel(call, resolution.chat.model),
    resolution.chat.id,
  );
  if (sendLaneRefusal) return call.say(sendLaneRefusal);
  return await localSend({
    ...call.base,
    message: call.parsed.message,
    target: resolution.chat,
    hostFacade: call.hostFacade,
    say: call.say,
  });
}
