import type { ForgeHostFacade } from '../sidebar/ForgeHostFacade';
import type { RemoteAuth } from './RemoteAuth';
import type { RemoteRequestStore } from './RemoteRequestStore';
import { remoteDedupKey } from './RemoteRequestStore';
import type { RemoteChannel, RemoteInboundDisposition, RemoteInboundEvent } from './types';
import type { RemoteAuditLog } from './RemoteAuditLog';
import { ephemeralRejection } from './RemoteEphemeralMessages';
import { workspaceContextOf } from './remoteCommandDeps';
import type { RemoteApprovalBridge } from './RemoteApprovalBridge';
import type { RemoteQuestionBridge } from './RemoteQuestionBridge';
import type { RemoteAgentProgress } from './RemoteAgentProgress';
import { buildSpokenGateContext, type VoiceBridgeBundle } from './RemoteVoiceBridge';
import { handleRemoteSelectionAction } from './RemoteSelectionPager';
import type { RemoteControllerOptions } from './remoteControllerOptions';
import type { TelegramContactService } from './TelegramContactService';
import { handleRemoteSendNow } from './remoteSendNow';
import { handleRemoteStopAction } from './RemoteStopActions';
import type { RemoteAgentAsk } from './remoteAgentAsk';
import { handleRemoteReportCallback } from './RemoteReportCallbacks';
import type { RemoteCommandContext } from './RemoteCommandHandler';
import { logDetachedRejection } from '../util/detachedPromise';

export interface RemoteInboundDispatchContext {
  channel: RemoteChannel;
  store: RemoteRequestStore;
  auth: RemoteAuth;
  host: ForgeHostFacade;
  options: RemoteControllerOptions;
  signal: AbortSignal;
  approvals: RemoteApprovalBridge;
  questions: RemoteQuestionBridge;
  progress: RemoteAgentProgress;
  agentAsk: RemoteAgentAsk;
  audit?: RemoteAuditLog;
  voice?: VoiceBridgeBundle;
  contactService?: TelegramContactService;
  isBusy: (conversationId: string) => boolean;
  kickDrain: (conversationId: string) => void;
  commandContext: (event: Extract<RemoteInboundEvent, { kind: 'text' }>) => RemoteCommandContext;
  routeText: (
    event: Extract<RemoteInboundEvent, { kind: 'text' }>,
    overrides?: Pick<RemoteCommandContext, 'telegramEditMessageId' | 'telegramJobTarget'>,
  ) => Promise<RemoteInboundDisposition>;
}

/** Route one authenticated private-chat inbound event to its handler. */
export async function dispatchAuthorizedRemoteEvent(
  event: RemoteInboundEvent,
  nonce: string | undefined,
  ctx: RemoteInboundDispatchContext,
): Promise<RemoteInboundDisposition> {
  if (
    event.kind === 'job_action' ||
    event.kind === 'queue_action' ||
    event.kind === 'agent_ask_action' ||
    (event.kind === 'selection' && event.action === 'pick')
  ) {
    return handleReportCallbackEvent(event, ctx);
  }
  if (event.kind === 'selection') return handleSelectionEvent(event, ctx);
  if (
    event.kind === 'help_action' ||
    event.kind === 'question_action' ||
    event.kind === 'action' ||
    event.kind === 'contact_action'
  ) {
    return handleInteractiveActionEvent(event, nonce, ctx);
  }
  if (event.kind === 'stop_action') {
    return handleRemoteStopAction(event, {
      channel: ctx.channel,
      progress: ctx.progress,
      store: ctx.store,
      auth: ctx.auth,
      host: ctx.host,
      ...(ctx.options.onError ? { onError: ctx.options.onError } : {}),
    });
  }
  if (event.kind === 'send_now_action') {
    return handleRemoteSendNow(event, {
      channel: ctx.channel,
      store: ctx.store,
      auth: ctx.auth,
      host: ctx.host,
      ...(ctx.audit ? { audit: ctx.audit } : {}),
      isBusy: ctx.isBusy,
      kickDrain: ctx.kickDrain,
      ...(ctx.options.onError ? { onError: ctx.options.onError } : {}),
    });
  }
  if (event.kind === 'unsupported_media') {
    // An explicit answer beats silence. The old behaviour was to drop the update while the
    // cursor advanced, so sending a video looked like Forge being offline. The rejection is
    // ephemeral: it is a notice about a message already gone from the conversation's point of
    // view, and `ephemeral: true` is what arms its deletion (it is not a command rejection).
    return ephemeralRejection(`This media type isn't supported yet: ${event.mediaType}.`);
  }
  if (event.kind === 'voice') return handleVoiceEvent(event, nonce, ctx);
  const redirected = ctx.agentAsk.consume(event);
  return ctx.routeText(redirected ?? event);
}

async function handleInteractiveActionEvent(
  event: Extract<
    RemoteInboundEvent,
    { kind: 'help_action' | 'question_action' | 'action' | 'contact_action' }
  >,
  nonce: string | undefined,
  ctx: RemoteInboundDispatchContext,
): Promise<RemoteInboundDisposition> {
  if (event.kind === 'help_action') return ctx.channel.handleHelpAction(event);
  if (event.kind === 'question_action') {
    const result = await ctx.questions.handleAction(event);
    if (result.kind !== 'rejected' && result.kind !== 'retry') ctx.auth.touch(event);
    return result;
  }
  if (event.kind === 'action') {
    if (!ctx.approvals.resolveAction(event, nonce)) {
      return { kind: 'rejected', reason: 'approval is stale or not owned by this chat' };
    }
    ctx.auth.touch(event);
    return { kind: 'handled' };
  }
  return (
    (await ctx.contactService?.handleAction(event)) ?? {
      kind: 'rejected',
      reason: 'contact service unavailable',
    }
  );
}

async function handleReportCallbackEvent(
  event: Extract<
    RemoteInboundEvent,
    { kind: 'job_action' | 'queue_action' | 'agent_ask_action' | 'selection' }
  >,
  ctx: RemoteInboundDispatchContext,
): Promise<RemoteInboundDisposition> {
  const result = await handleRemoteReportCallback(event, {
    channel: ctx.channel,
    store: ctx.store,
    agentAsk: ctx.agentAsk,
    commandContext: ctx.commandContext,
    routeText: ctx.routeText,
  });
  if (!result) {
    return ephemeralRejection(
      event.kind === 'selection' ? 'selection pick is unavailable' : 'unsupported report callback',
    );
  }
  if (result.kind !== 'rejected' && result.kind !== 'retry') ctx.auth.touch(event);
  return result;
}

async function handleSelectionEvent(
  event: Extract<RemoteInboundEvent, { kind: 'selection' }>,
  ctx: RemoteInboundDispatchContext,
): Promise<RemoteInboundDisposition> {
  const result = await handleRemoteSelectionAction(
    event,
    {
      channel: ctx.channel,
      store: ctx.store,
      host: ctx.host,
      signal: ctx.signal,
      modelEntries: ctx.options.modelEntries,
      workspaceAliases: ctx.options.workspaceAliases,
      ...workspaceContextOf(ctx.options),
    },
    remoteDedupKey(event.channel, event.chatId, event.providerMessageId),
  );
  if (result.kind !== 'rejected' && result.kind !== 'retry') ctx.auth.touch(event);
  return result;
}

async function handleVoiceEvent(
  event: Extract<RemoteInboundEvent, { kind: 'voice' }>,
  nonce: string | undefined,
  ctx: RemoteInboundDispatchContext,
): Promise<RemoteInboundDisposition> {
  if (!ctx.voice) {
    return ephemeralRejection('voice input is disabled (set voice.enabled in config)');
  }
  const result = await ctx.voice.bridge.handle(
    event,
    buildSpokenGateContext(event, nonce, {
      pendingGates: (chatId) => ctx.approvals.pendingGates(chatId),
      resolveSpoken: (gateId, approve, chatId, gateNonce) =>
        ctx.approvals.resolveSpoken(gateId, approve, chatId, gateNonce),
      conversationFor: (channel, chatId) => ctx.store.binding(channel, chatId)?.conversationId,
      interrupt: (conversationId) =>
        logDetachedRejection(
          ctx.host.interrupt(conversationId),
          'remote: interrupt a conversation',
        ),
    }),
  );
  if (result.kind !== 'rejected' && result.kind !== 'retry') ctx.auth.touch(event);
  return result;
}
