import { randomUUID } from 'crypto';
import type {
  HostActivity,
  HostAgentRouting,
  HostConversations,
  HostSending,
} from '../sidebar/hostFacadeRoles';
import { errorMessage } from '../util/describeError';
import type { RemoteAttachmentStore } from './RemoteAttachmentStore';
import type { RemoteAuditLog } from './RemoteAuditLog';
import { logLostAuditRecord } from './RemoteAuditLog';
import type { RemoteRequestStore } from './RemoteRequestStore';
import type {
  RemoteChannel,
  RemoteInboundDisposition,
  RemoteInboundEvent,
  RemoteRequestRecord,
} from './types';
import type { RemoteSessionTarget } from './remoteSessionTellCommands';

interface RemotePromptAdmissionOptions {
  workspaceId: string;
  workspaceNamesById?: Readonly<Record<string, string>>;
  currentWorkspaceName?: string | undefined;
  currentWorkspaceAlias?: string | undefined;
  queueLimit: number;
  attachmentsEnabled: boolean;
  acceptPdfAttachments: boolean;
  attachmentStore?: RemoteAttachmentStore | undefined;
}

export interface RemotePromptAdmissionDeps {
  channel: RemoteChannel;
  store: RemoteRequestStore;
  host: HostAgentRouting & HostConversations & HostSending & HostActivity;
  options: RemotePromptAdmissionOptions;
  isBusy: (conversationId: string) => boolean;
  kickDrain: (conversationId: string) => void;
  audit?: RemoteAuditLog | undefined;
  onError?: ((message: string) => void) | undefined;
}

interface RemoteResumeDeps extends RemotePromptAdmissionDeps {
  restoreConversation: (conversationId: string) => Promise<unknown>;
}

/**
 * True when inbound text is a control command rather than work for the agent.
 */
export function isRemoteCommand(text: string): boolean {
  return text.trim().startsWith('/');
}

function boundWorkspaceRefusal(options: RemotePromptAdmissionOptions, boundId: string): string {
  const name = options.workspaceNamesById?.[boundId] ?? boundId;
  return options.currentWorkspaceAlias
    ? `this chat is bound to ${name} — send /workspace ${options.currentWorkspaceAlias} to move it here, or /workspace to pick`
    : `this chat is bound to ${name} — send /workspace to pick where it goes`;
}

/** Durable prompt admission. */
export async function admitRemotePrompt(
  event: Extract<RemoteInboundEvent, { kind: 'text' }>,
  text: string,
  dedupKey: string,
  deps: RemotePromptAdmissionDeps,
  sessionTarget?: RemoteSessionTarget,
  decorateText?: (
    text: string,
    attachments: NonNullable<RemoteRequestRecord['attachments']>,
  ) => string,
): Promise<RemoteInboundDisposition> {
  const duplicate = deps.store.getByDedupKey(dedupKey);
  if (duplicate) {
    return { kind: 'duplicate', requestId: duplicate.id, state: duplicate.state };
  }
  let binding = deps.store.binding(event.channel, event.chatId);
  if (binding && binding.workspaceId !== deps.options.workspaceId) {
    return { kind: 'rejected', reason: boundWorkspaceRefusal(deps.options, binding.workspaceId) };
  }
  if (!binding) {
    // The first message with no binding opens the chat: a Telegram one stamps
    // how the chat began, so the badge outlives this binding.
    const conversation = await deps.host.createConversation({
      activate: false,
      ...(event.channel === 'telegram' ? { originChannel: 'telegram' } : {}),
    });
    binding = {
      channel: event.channel,
      chatId: event.chatId,
      workspaceId: deps.options.workspaceId,
      conversationId: conversation.id,
    };
    await deps.store.setBinding(binding);
  }
  const alreadyQueued = deps.store.queued(binding.conversationId);
  if (alreadyQueued.length >= deps.options.queueLimit) {
    return { kind: 'rejected', reason: 'remote queue is full' };
  }
  const busy = deps.isBusy(binding.conversationId);
  const requestId = randomUUID();
  let attachments: RemoteRequestRecord['attachments'];
  try {
    attachments = await saveAttachments(event, binding.conversationId, requestId, deps);
  } catch (err) {
    return { kind: 'rejected', reason: `attachment rejected: ${errorMessage(err)}` };
  }
  const request: RemoteRequestRecord = {
    id: requestId,
    dedupKey,
    channel: event.channel,
    chatId: event.chatId,
    providerMessageId: event.providerMessageId,
    conversationId: binding.conversationId,
    text: decorateText ? decorateText(text, attachments ?? []) : text,
    ...(sessionTarget ? { sessionTarget } : {}),
    ...(attachments ? { attachments } : {}),
    receivedAt: event.receivedAt,
    admittedAt: Date.now(),
    state: 'queued',
    updatedAt: Date.now(),
  };
  try {
    const inserted = await deps.store.enqueue(request);
    if (!inserted) {
      const existing = deps.store.getByDedupKey(dedupKey);
      if (!existing) return { kind: 'retry', reason: 'dedup state changed during admission' };
      return { kind: 'duplicate', requestId: existing.id, state: existing.state };
    }
  } catch (err) {
    return { kind: 'retry', reason: `durable admission failed: ${errorMessage(err)}` };
  }

  if (busy) deps.host.queueIntent(binding.conversationId);
  await deps.audit
    ?.record(event, busy ? 'request_queued' : 'request_accepted', request.id)
    .catch((error: unknown) => {
      logLostAuditRecord(busy ? 'request_queued' : 'request_accepted', error);
    });
  deps.kickDrain(request.conversationId);
  const position =
    deps.store.queued(binding.conversationId).findIndex((item) => item.id === request.id) + 1;
  return busy || alreadyQueued.length > 0
    ? { kind: 'queued', requestId: request.id, position: Math.max(1, position) }
    : { kind: 'accepted', requestId: request.id };
}

/**
 * Route one inbound text message to the queue.
 */
export async function admitRemoteText(
  event: Extract<RemoteInboundEvent, { kind: 'text' }>,
  dedupKey: string,
  deps: RemotePromptAdmissionDeps,
): Promise<RemoteInboundDisposition> {
  return admitRemotePrompt(event, event.text, dedupKey, deps);
}

/** Resume the conversation already bound to a chat, loading it through the normal queue. */
export async function resumeRemoteConversation(
  event: Extract<RemoteInboundEvent, { kind: 'text' }>,
  dedupKey: string,
  deps: RemoteResumeDeps,
): Promise<RemoteInboundDisposition> {
  const binding = deps.store.binding(event.channel, event.chatId);
  if (!binding) return { kind: 'rejected', reason: 'no conversation is bound' };
  if (binding.workspaceId !== deps.options.workspaceId) {
    return { kind: 'rejected', reason: boundWorkspaceRefusal(deps.options, binding.workspaceId) };
  }
  if (deps.isBusy(binding.conversationId)) {
    return { kind: 'rejected', reason: 'the bound conversation is already running' };
  }

  // Restore is idempotent for an open conversation and brings a history-only
  // binding back into the sidebar before the normal queue loads its model.
  await deps.restoreConversation(binding.conversationId);
  return admitRemotePrompt(
    event,
    'Continue the current conversation from where you left off. If the task is already complete, report the result.',
    dedupKey,
    deps,
  );
}

async function saveAttachments(
  event: Extract<RemoteInboundEvent, { kind: 'text' }>,
  conversationId: string,
  requestId: string,
  deps: RemotePromptAdmissionDeps,
): Promise<RemoteRequestRecord['attachments']> {
  if (!event.attachments?.length) return undefined;
  if (!deps.options.attachmentsEnabled) {
    throw new Error('remote attachments are disabled in Forge configuration');
  }
  if (!deps.options.attachmentStore) {
    throw new Error('remote attachments require an open workspace');
  }
  const inbound = await Promise.all(
    event.attachments.map(async (attachment) => {
      if (attachment.mediaType === 'application/pdf' && !deps.options.acceptPdfAttachments) {
        throw new Error('PDF attachments are disabled in Forge configuration');
      }
      if (attachment.data) return attachment;
      if (!deps.channel.downloadAttachment)
        throw new Error('transport cannot download attachments');
      return deps.channel.downloadAttachment(attachment);
    }),
  );
  return deps.options.attachmentStore.save(conversationId, requestId, inbound);
}
