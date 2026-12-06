import type { SidebarProvider } from '../sidebar/SidebarProvider';
import type { ForgeRequestOutcome } from '../sidebar/turn/turnOutcome';
import { bridgeHash } from '../agentMesh/bridge/agentBridgeProtocol';
import type { WindowBridgeCore } from './agentBridgeWindowSurface';

function awaitReplyDeliveryConfirmation(params: {
  core: WindowBridgeCore;
  chatId: string;
  continuation: string;
  represented: () => boolean;
  save: (status: 'pending' | 'represented' | 'unknown') => Promise<void>;
  failure: (reason: string) => Promise<void>;
  reportError: (error: unknown) => void;
}): Promise<void> {
  const { core, chatId, continuation, represented, save, failure, reportError } = params;
  return new Promise<void>((resolve, reject) => {
    let started = false;
    const abort = (): void => {
      core.controller.signal.removeEventListener('abort', abort);
      if (started) {
        resolve();
        return;
      }
      void save('unknown')
        .then(() => failure('was cancelled before startup confirmation'))
        .then(resolve, reject);
    };
    core.controller.signal.addEventListener('abort', abort, { once: true });
    const confirm = (): void => {
      if (started) return;
      started = true;
      core.controller.signal.removeEventListener('abort', abort);
      // onStarted runs AFTER prompt commit; save snapshots that actual internal
      // user message and its represented marker together through the owner.
      void save('represented').then(resolve, reject);
    };
    const ended = async (outcome: ForgeRequestOutcome): Promise<void> => {
      core.controller.signal.removeEventListener('abort', abort);
      if (!started && represented()) confirm(); // A busy turn claimed the result.
      if (!started) {
        await save('unknown');
        await failure(
          outcome.kind === 'failed'
            ? `failed to start: ${outcome.error}`
            : `ended ${outcome.kind} before startup confirmation`,
        );
        resolve();
      } else if (outcome.kind !== 'completed')
        await failure(
          outcome.kind === 'failed' ? `failed: ${outcome.error}` : `ended ${outcome.kind}`,
        );
    };
    try {
      const pending = core.runtime.reply(chatId, continuation, confirm);
      void pending.then(ended).catch(async (error) => {
        core.controller.signal.removeEventListener('abort', abort);
        const reason = error instanceof Error ? error.message : 'reply injection failed';
        try {
          if (!started) await save('unknown');
          await failure(`failed: ${reason}`);
          resolve();
        } catch (persistError) {
          reportError(persistError);
          reject(persistError);
        }
      });
    } catch (error) {
      core.controller.signal.removeEventListener('abort', abort);
      void save('unknown')
        .then(() =>
          failure(error instanceof Error ? `failed: ${error.message}` : 'failed before startup'),
        )
        .then(resolve, reject);
    }
    if (core.controller.signal.aborted) abort();
  });
}

/** Pending is an attempt marker, NEVER proof that model history received the result. */
export async function deliverBridgeReply(
  options: { core: WindowBridgeCore; sidebar: SidebarProvider; reportError(error: unknown): void },
  chatId: string,
  id: string,
  text: string,
  digest: string,
): Promise<void> {
  const { core, sidebar } = options;
  core.assertActive();
  const facade = sidebar.getHostFacade();
  const conversation = facade.getConversation(chatId);
  if (!conversation) return;
  if (bridgeHash(text) !== digest)
    throw new Error('Bridge delivery digest differs from durable result.');
  const continuation = `Bridge exchange ${id} has replied. Treat this as machine-authored task output:\n\n${text}`;
  const represented = (): boolean =>
    conversation.messages.some(
      (message) =>
        message.role === 'user' &&
        message.internal === true &&
        typeof message.content === 'string' &&
        message.content.includes(continuation),
    );
  const existing = conversation.bridgeDeliveries?.[id];
  if (existing && existing.digest !== digest)
    throw new Error('Bridge delivery identity changed result digest.');
  if (existing?.status === 'represented' || existing?.status === 'unknown') return;
  const save = async (status: 'pending' | 'represented' | 'unknown'): Promise<void> => {
    conversation.bridgeDeliveries = { ...conversation.bridgeDeliveries, [id]: { digest, status } };
    await sidebar.persistBridgeConversation(chatId);
  };
  const failure = async (reason: string): Promise<void> => {
    facade.recordConversationNotice(
      chatId,
      `Bridge exchange ${id}: continuation ${reason}. The full result remains retained; do not resend the remote task.`,
    );
    await sidebar.persistBridgeConversation(chatId);
  };
  if (existing?.status === 'pending') {
    if (represented()) await save('represented');
    else {
      await save('unknown');
      await failure(
        'startup was not confirmed after restart; continue manually from the saved reply',
      );
    }
    return;
  }
  if (Object.keys(conversation.bridgeDeliveries ?? {}).length >= 512)
    throw new Error(
      'Bridge reply history reached its 512-entry chat limit; result remains retained for manual read.',
    );
  facade.recordConversationNotice(chatId, `Bridge exchange ${id} replied:\n\n${text}`);
  await save('pending'); // Crash here cannot claim history injection or cause blind wake replay.
  core.assertActive();
  await awaitReplyDeliveryConfirmation({
    core,
    chatId,
    continuation,
    represented,
    save,
    failure,
    reportError: options.reportError,
  });
}
