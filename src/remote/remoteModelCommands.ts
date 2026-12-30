import type { RemoteChannel, RemoteInboundDisposition, RemoteInboundEvent } from './types';
import type { RemoteRequestStore } from './RemoteRequestStore';
import type { HostActivity } from '../sidebar/hostFacadeRoles';
import { collectSystemReport } from '../system/SystemReport';
import { formatSystemReport } from '../system/formatSystemReport';
import { modelPickerSelectionEntries } from '../chat/modelPicker';
import { sendModelSelection } from './RemoteSelectionPager';
import { sendModelProfileSelection } from './RemoteModelProfileSelection';
import { resolveModelSelection } from './remoteCommandSelectors';
import { globalBusyReason } from './remoteCommandShared';
import type { RemoteCommandContext } from './RemoteCommandHandler';
import { telegramCommandButton } from './TelegramCommandButtons';
import { telegramCloseButton } from './TelegramHelpButtons';
import { runChatModeCommand } from '../config/ChatMode';
import type { ModelSpeedReading } from './remoteModelSpeed';

type TextEvent = Extract<RemoteInboundEvent, { kind: 'text' }>;

/**
 * The model-management remote commands: `/models`, `/model`, `/system`,
 * `/unload`, `/unloadall`, and `/restart`. Returns a disposition when the
 * command is one of these, or `undefined` to let the next handler in the chain
 * take it.
 */
export async function handleRemoteModelCommand(
  command: string,
  argument: string | undefined,
  event: TextEvent,
  context: RemoteCommandContext,
): Promise<RemoteInboundDisposition | undefined> {
  if (command === '/chatmode') return handleChatModeCommand(argument, event, context);
  if (command === '/models') return sendModelSelection(event, context, argument);
  if (command === '/speed') return handleSpeedCommand(event, context);
  if (command === '/model' && argument) return handleModelPinCommand(argument, event, context);
  // /model with no argument lists the models, the way /chats and /workspace do
  // with no argument — a bare command is a request to see the list, not a
  // failed pick.
  if (command === '/model') return sendModelSelection(event, context, undefined);
  if (command === '/system') return handleSystemCommand(event, context);
  if (command === '/unload') return handleUnloadCommand(event, context);
  if (command === '/unloadall') return handleUnloadAllCommand(event, context);
  if (command === '/restart') return handleRestartCommand(event, context);
  return undefined;
}

async function handleChatModeCommand(
  argument: string | undefined,
  event: TextEvent,
  context: RemoteCommandContext,
): Promise<RemoteInboundDisposition> {
  const choice = argument?.toLowerCase();
  if (choice !== undefined && choice !== 'solo' && choice !== 'multi' && choice !== 'status') {
    return { kind: 'rejected', reason: 'usage: /chatmode [solo|multi|status]' };
  }
  if (!context.configPath) {
    return { kind: 'rejected', reason: 'Chat mode config path is unavailable.' };
  }
  const binding = context.store.binding(event.channel, event.chatId);
  const status = context.host.status();
  const fallbackModelName = binding
    ? (status.conversations.find((conversation) => conversation.id === binding.conversationId)
        ?.activeModel ?? undefined)
    : undefined;
  const result = runChatModeCommand(
    context.configPath,
    fallbackModelName,
    choice === 'solo' || choice === 'multi' ? choice : 'status',
    (modelName) => context.isModelLoaded?.(modelName) ?? false,
    status.streamingConversationIds.length,
  );
  if (result.changed) context.markCommitted?.();
  if (
    (choice === undefined || choice === 'status') &&
    result.mode &&
    context.channel.sendInlineKeyboard
  ) {
    const buttons = [
      [
        telegramCommandButton('chatSolo', result.mode === 'solo' ? '✓ Solo' : 'Solo'),
        telegramCommandButton('chatMulti', result.mode === 'multi' ? '✓ Multi' : 'Multi'),
      ],
      [telegramCloseButton()],
    ];
    await context.channel.sendInlineKeyboard(event.chatId, result.message, buttons, {
      signal: context.signal,
    });
    return { kind: 'handled' };
  }
  await context.channel.send(event.chatId, result.message, { signal: context.signal });
  return { kind: 'handled' };
}

/**
 * What `/speed` reads: the bound chat and its model, the channel it replies on,
 * and the reader. Typed as a `Pick` of the remote context so a test can build it
 * without the whole window.
 */
export type SpeedCommandContext = Pick<RemoteCommandContext, 'signal' | 'getLatestModelSpeed'> & {
  channel: Pick<RemoteChannel, 'send'>;
  store: Pick<RemoteRequestStore, 'binding'>;
  host: Pick<HostActivity, 'status'>;
};

export async function handleSpeedCommand(
  event: TextEvent,
  context: SpeedCommandContext,
): Promise<RemoteInboundDisposition> {
  const binding = context.store.binding(event.channel, event.chatId);
  const modelName = binding
    ? context.host.status().conversations.find((item) => item.id === binding.conversationId)
        ?.activeModel
    : undefined;
  if (!modelName) {
    await context.channel.send(
      event.chatId,
      'Forge: latest completed model request speed is unavailable (no model is bound to this chat).',
      { signal: context.signal },
    );
    return { kind: 'handled' };
  }
  const reading = context.getLatestModelSpeed
    ? await context.getLatestModelSpeed(modelName)
    : { kind: 'unavailable' as const, reason: 'no speed reader is wired into this window' };
  await context.channel.send(event.chatId, formatSpeedReply(modelName, reading), {
    signal: context.signal,
  });
  return { kind: 'handled' };
}

function formatSpeedReply(modelName: string, reading: ModelSpeedReading): string {
  if (reading.kind === 'unavailable') {
    return `Forge: latest completed model request speed is unavailable for ${modelName}: ${reading.reason}.`;
  }
  const { snapshot } = reading;
  const prompt =
    snapshot.promptPerSecond === undefined
      ? `${snapshot.promptN} prompt tokens (no prompt rate: no prompt was processed)`
      : `${snapshot.promptN} prompt tokens at ${snapshot.promptPerSecond.toFixed(1)} tok/s`;
  return `Forge: latest completed model request in this window for ${snapshot.model}: ${snapshot.predictedN} output tokens at ${snapshot.predictedPerSecond.toFixed(1)} tok/s; ${prompt}. Sent at ${snapshot.sentAt}.`;
}

async function handleModelPinCommand(
  argument: string,
  event: TextEvent,
  context: RemoteCommandContext,
): Promise<RemoteInboundDisposition> {
  const binding = context.store.binding(event.channel, event.chatId);
  if (!binding) return { kind: 'rejected', reason: 'no conversation is bound' };
  const status = context.host.status();
  if (
    status.requestChains.some((chain) => chain.conversationId === binding.conversationId) ||
    status.streamingConversationIds.includes(binding.conversationId) ||
    context.store.queued(binding.conversationId).length > 0
  ) {
    return { kind: 'rejected', reason: 'the bound conversation is busy or has queued work' };
  }
  const modelName = resolveModelSelection(context, event, argument);
  if (
    !modelName ||
    !modelPickerSelectionEntries(context.modelEntries).some((model) => model.name === modelName)
  ) {
    return { kind: 'rejected', reason: 'model is unavailable; use /models' };
  }
  const baseEntry = context.modelEntries.find((model) => model.name === modelName);
  if (baseEntry?.profiles?.length && !modelName.includes('@')) {
    return sendModelProfileSelection(event, context, modelName);
  }
  await context.host.setConversationModel(binding.conversationId, modelName);
  await context.channel.send(event.chatId, `Forge: pinned ${modelName} to this chat.`, {
    signal: context.signal,
  });
  return { kind: 'handled' };
}

async function handleSystemCommand(
  event: TextEvent,
  context: RemoteCommandContext,
): Promise<RemoteInboundDisposition> {
  // Deliberately not gated on a busy window: "what is holding the VRAM" is
  // the question a user asks precisely while a turn is running, and the
  // probes read counters without touching anything the turn owns.
  const report = await collectSystemReport({
    backendProcesses: () => context.host.backendProcesses?.() ?? [],
  });
  if (context.channel.parseMode && context.channel.sendInlineKeyboard) {
    const text = formatSystemReport(report, { telegramCards: true });
    const buttons = [[telegramCommandButton('system', 'Refresh')], [telegramCloseButton()]];
    if (context.telegramEditMessageId && context.channel.editInlineKeyboardMessage) {
      await context.channel.editInlineKeyboardMessage(
        event.chatId,
        context.telegramEditMessageId,
        text,
        buttons,
        {
          signal: context.signal,
          parseMode: 'HTML',
        },
      );
    } else {
      await context.channel.sendInlineKeyboard(event.chatId, text, buttons, {
        signal: context.signal,
        parseMode: 'HTML',
      });
    }
    return { kind: 'handled' };
  }
  const text = formatSystemReport(report, { compact: true });
  if (context.channel.sendHtml) {
    await context.channel.sendHtml(event.chatId, text, { signal: context.signal });
  } else {
    await context.channel.send(event.chatId, text, { signal: context.signal });
  }
  return { kind: 'handled' };
}

async function handleUnloadCommand(
  event: TextEvent,
  context: RemoteCommandContext,
): Promise<RemoteInboundDisposition> {
  const idleReason = globalBusyReason(context);
  if (idleReason) return { kind: 'rejected', reason: idleReason };
  const binding = context.store.binding(event.channel, event.chatId);
  if (!binding) {
    return { kind: 'rejected', reason: 'this chat has no conversation; use /unloadall' };
  }
  const { model, wasLoaded, serverStopped } = await context.host.unloadConversationModel(
    binding.conversationId,
  );
  const text = wasLoaded
    ? `Forge: ${model} unloaded, memory released${serverStopped ? ', server stopped' : ''}. Other loaded models stay; /unloadall frees them too.`
    : `Forge: ${model} was not loaded${serverStopped ? ', server stopped' : ''}.`;
  await context.channel.send(event.chatId, text, { signal: context.signal });
  return { kind: 'handled' };
}

async function handleUnloadAllCommand(
  event: TextEvent,
  context: RemoteCommandContext,
): Promise<RemoteInboundDisposition> {
  const idleReason = globalBusyReason(context);
  if (idleReason) return { kind: 'rejected', reason: idleReason };
  await context.host.unloadModels();
  await context.channel.send(
    event.chatId,
    'Forge: all models unloaded, memory released. Send a prompt to start the backend again.',
    { signal: context.signal },
  );
  return { kind: 'handled' };
}

async function handleRestartCommand(
  event: TextEvent,
  context: RemoteCommandContext,
): Promise<RemoteInboundDisposition> {
  const idleReason = globalBusyReason(context);
  if (idleReason) return { kind: 'rejected', reason: idleReason };
  const binding = context.store.binding(event.channel, event.chatId);
  const modelName = binding
    ? context.host.status().conversations.find((item) => item.id === binding.conversationId)
        ?.activeModel
    : undefined;
  if (!modelName) {
    return {
      kind: 'rejected',
      reason: 'this chat has no explicitly pinned model; use /models then /model',
    };
  }
  await context.host.restartModel(modelName);
  await context.channel.send(event.chatId, `Forge: restarted ${modelName}.`, {
    signal: context.signal,
  });
  return { kind: 'handled' };
}
