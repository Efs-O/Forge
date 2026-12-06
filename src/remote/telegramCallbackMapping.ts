import type { RemoteInboundEvent } from './types';
import type { TelegramCallbackQuery } from './TelegramInboundMapping';
import { parseTelegramCommandCallback } from './TelegramCommandButtons';
import { parseTelegramJobCallback } from './TelegramJobButtons';
import { parseTelegramQueueCallback } from './TelegramQueueButtons';
import { parseTelegramAgentAskCallback } from './remoteAgentAsk';
import { parseTelegramSelectionCallback } from './TelegramSelectionPagination';
import { parseTelegramQuestionCallback } from './TelegramQuestionButtons';
import { parseTelegramHelpCallback } from './TelegramHelpButtons';
import { isTelegramStopCallback, isTelegramStopControlCallback } from './TelegramStopButton';
import { parseTelegramSendNowCallback } from './TelegramSendNowButton';

type CallbackCommon = {
  channel: 'telegram';
  providerMessageId: string;
  senderId: string;
  chatId: string;
  chatType: RemoteInboundEvent['chatType'];
  receivedAt: number;
  messageId: string;
};

type CallbackMapper = (data: string, common: CallbackCommon) => RemoteInboundEvent | undefined;

const APPROVAL_ACTION_MAP: Record<string, 'approve' | 'deny' | 'allow_chat' | 'always_project'> = {
  a: 'approve',
  d: 'deny',
  r: 'allow_chat',
  p: 'always_project',
};

const CALLBACK_MAPPERS: readonly CallbackMapper[] = [
  (data, common) => {
    const command = parseTelegramCommandCallback(data);
    return command
      ? { ...common, kind: 'text', callbackMessageId: common.messageId, text: command.text }
      : undefined;
  },
  (data, common) => {
    const sendNow = parseTelegramSendNowCallback(data);
    return sendNow ? { ...common, kind: 'send_now_action', requestId: sendNow } : undefined;
  },
  (data, common) => {
    const selection = parseTelegramSelectionCallback(data);
    return selection
      ? {
          ...common,
          kind: 'selection',
          selectionKind: selection.kind,
          selectionToken: selection.token,
          action: selection.action,
          ...(selection.page === undefined ? {} : { page: selection.page }),
          ...(selection.choice === undefined ? {} : { choice: selection.choice }),
          ...(selection.index === undefined ? {} : { index: selection.index }),
        }
      : undefined;
  },
  (data, common) => {
    const job = parseTelegramJobCallback(data);
    return job
      ? { ...common, kind: 'job_action', ...job, action: job.action ?? 'show' }
      : undefined;
  },
  (data, common) => {
    const question = parseTelegramQuestionCallback(data);
    return question
      ? {
          ...common,
          kind: 'question_action',
          questionId: question.questionId,
          action: question.action,
          ...(question.action === 'select' ? { choice: question.choice } : {}),
        }
      : undefined;
  },
  (data, common) => {
    const queue = parseTelegramQueueCallback(data);
    return queue
      ? {
          ...common,
          kind: 'queue_action',
          ...(queue.kind === 'all' ? { all: true } : { requestId: queue.requestId }),
        }
      : undefined;
  },
  (data, common) => {
    const help = parseTelegramHelpCallback(data);
    return help
      ? {
          ...common,
          kind: 'help_action',
          action: help.action,
          helpToken:
            help.action === 'section' ? help.sectionKey : help.action === 'menu' ? 'm' : 'x',
          ...(help.action === 'section' ? { sectionKey: help.sectionKey } : {}),
        }
      : undefined;
  },
  (data, common) => {
    const agentKind = parseTelegramAgentAskCallback(data);
    return agentKind ? { ...common, kind: 'agent_ask_action', agentKind } : undefined;
  },
  (data, common) => {
    if (!isTelegramStopCallback(data)) return undefined;
    return {
      ...common,
      kind: 'stop_action',
      source: isTelegramStopControlCallback(data) ? 'control' : 'bubble',
      ...(isTelegramStopControlCallback(data) ? { control: true } : {}),
    };
  },
  (data, common) => {
    const contact = /^c:([A-Za-z0-9_-]{16,48}):([sc])$/.exec(data);
    return contact
      ? {
          ...common,
          kind: 'contact_action',
          action: contact[2] === 's' ? 'send' : 'cancel',
          correlationId: contact[1],
        }
      : undefined;
  },
  (data, common) => {
    // Approval ids are generated as 24-byte base64url handles. Their fixed shape
    // keeps a:claude/codex/copilot in the ask-button family only.
    const approval = /^([adrp]):([A-Za-z0-9_-]{24})$/.exec(data);
    const action = approval ? APPROVAL_ACTION_MAP[approval[1]] : undefined;
    if (!approval || !action) return undefined;
    return {
      ...common,
      kind: 'action',
      action,
      correlationId: approval[2],
    };
  },
];

/** Routes each closed callback grammar to its corresponding inbound event. */
export function mapTelegramCallbackQuery(
  callback: TelegramCallbackQuery,
  mapChatType: (value: string) => RemoteInboundEvent['chatType'],
): RemoteInboundEvent | undefined {
  if (!callback.message || !callback.data) return undefined;
  const common: CallbackCommon = {
    channel: 'telegram',
    providerMessageId: callback.id,
    senderId: String(callback.from.id),
    chatId: String(callback.message.chat.id),
    chatType: mapChatType(callback.message.chat.type),
    receivedAt: Date.now(),
    messageId: String(callback.message.message_id),
  };
  for (const mapper of CALLBACK_MAPPERS) {
    const mapped = mapper(callback.data, common);
    if (mapped) return mapped;
  }
  return undefined;
}
