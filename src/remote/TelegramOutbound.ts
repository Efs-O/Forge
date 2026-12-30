import { z } from 'zod';
import { downloadTelegramAttachment, downloadTelegramAttachmentToFile } from './TelegramDownloads';
import { TelegramHelpMessages } from './TelegramHelpMessages';
import { sendTelegramPhoto } from './TelegramPhoto';
import { sendTelegramAudio, sendTelegramDocument, sendTelegramVideo } from './TelegramMedia';
import { plainTelegramText, splitTelegramText } from './TelegramText';
import { splitTelegramHtml, telegramHtmlToPlain } from './telegramHtmlSplit';
import { unescapeTelegramHtml } from './telegramHtml';
import { BUBBLE_GAP_CHARS, withTelegramBubbleGap } from './telegramBubbleGap';
import { sendTelegramVoice } from './TelegramVoice';
import { styleTelegramNotice } from './telegramNoticeStyle';
import { inlineKeyboardMarkup, type TelegramCopyButton } from './telegramInlineKeyboard';
import { telegramCopyButton } from './telegramCopyButton';
import { TelegramPromptKeyboard } from './TelegramPromptKeyboard';
import { describeError } from '../util/describeError';
import { isTelegramParseEntitiesError, type TelegramChatQueue } from './telegramSendQueue';
import {
  telegramRemoveStopReplyKeyboard,
  telegramStopKeyboard as stopKeyboard,
  widenForStopButton,
} from './TelegramStopButton';
import type { ProgressMessageOptions, RemoteContactButton, RemoteInboundAttachment } from './types';

const TelegramSentMessageSchema = z.object({ message_id: z.number().int() });

type TelegramCall = (
  method: string,
  body: Record<string, unknown>,
  signal?: AbortSignal,
  options?: { retryRateLimit?: boolean },
) => Promise<unknown>;
type MediaSendArguments = [chatId: string, filePath: string, caption: string, signal?: AbortSignal];

/** Only the queue options a bubble call carries; the keyboard is separate. */
function callOptions(options?: ProgressMessageOptions): { retryRateLimit?: boolean } | undefined {
  return options?.retryRateLimit === undefined
    ? undefined
    : { retryRateLimit: options.retryRateLimit };
}

/** The two methods that accept `link_preview_options`; no other send does. */
const PREVIEW_METHODS = new Set(['sendMessage', 'editMessageText']);

/**
 * Preview cards suppressed by default: a Forge answer answers a question the
 * owner already asked, and a card turns every reply into a link box. The owner
 * turns them back on with `remote.telegram.link_previews`.
 *
 * Applied where the call is built, so no send site can forget it.
 */
function withLinkPreviews(
  method: string,
  body: Record<string, unknown>,
  enabled: boolean,
): Record<string, unknown> {
  if (enabled || !PREVIEW_METHODS.has(method)) return body;
  return { ...body, link_preview_options: { is_disabled: true } };
}

/** The parts `text` goes out in: HTML-aware when the transport parses markup. */
function messageChunks(text: string, parseMode: 'HTML' | undefined, reserve: number): string[] {
  return parseMode === 'HTML' ? splitTelegramHtml(text, reserve) : splitTelegramText(text, reserve);
}

export class TelegramOutbound {
  private readonly helpMessages: TelegramHelpMessages;
  /** Every call, with preview cards suppressed unless the owner asked for them. */
  private readonly call: TelegramCall;
  private readonly onError?: ((message: string) => void) | undefined;
  /** The approval keyboard a prompt bubble carries, and what becomes of it. */
  private readonly promptKeyboard = new TelegramPromptKeyboard(
    (chatId, messageId, markup, signal) => this.editReplyMarkup(chatId, messageId, markup, signal),
  );

  constructor(
    call: TelegramCall,
    private readonly fetchImpl: typeof fetch,
    private readonly token: string,
    private readonly sendQueue: TelegramChatQueue,
    private readonly linkPreviews: boolean,
    onError?: (message: string) => void,
  ) {
    this.call = (method, body, signal, callOpts) =>
      call(method, withLinkPreviews(method, body, this.linkPreviews), signal, callOpts);
    this.onError = onError;
    this.helpMessages = new TelegramHelpMessages(this, onError);
  }

  async send(
    chatId: string,
    text: string,
    options?: {
      correlationId?: string;
      approvalAllowChat?: boolean;
      approvalAlwaysInProject?: boolean;
      approvalCommand?: string;
      /** Opt-in: offer a Copy button when the last fenced block is one line of
       *  1-256 characters. Only /view and answer delivery set it, so a notice
       *  or an error never earns the button. */
      copyButton?: boolean;
      signal?: AbortSignal;
      parseMode?: 'HTML';
      speedLine?: string;
    },
  ): Promise<string[]> {
    const notice = options?.parseMode ? undefined : styleTelegramNotice(text);
    // The copy rule reads the text before it is converted: `plainTelegramText`
    // drops the fence markers and a notice wraps what is left in a blockquote.
    // A card keeps the approval keyboard instead, so it never earns one itself.
    const copy =
      options?.copyButton === true && !options?.correlationId
        ? telegramCopyButton(text)
        : undefined;
    return notice
      ? this.sendText(chatId, notice, { ...options, copy }, 'HTML')
      : this.sendText(
          chatId,
          options?.parseMode ? text : plainTelegramText(text),
          { ...options, copy },
          options?.parseMode,
        );
  }

  async sendHtml(
    chatId: string,
    html: string,
    options?: { signal?: AbortSignal; copyButton?: boolean },
  ): Promise<string[]> {
    // An HTML send copies what the chat renders, so the copied line comes back
    // decoded to the characters the owner sees.
    const copy = options?.copyButton ? telegramCopyButton(html, unescapeTelegramHtml) : undefined;
    return this.sendText(chatId, html, copy ? { ...options, copy } : options, 'HTML');
  }

  private async sendText(
    chatId: string,
    text: string,
    options?: {
      correlationId?: string;
      approvalAllowChat?: boolean;
      approvalAlwaysInProject?: boolean;
      approvalCommand?: string;
      /** Decided by the caller, from the text before it was converted. */
      copy?: TelegramCopyButton | undefined;
      signal?: AbortSignal;
      speedLine?: string;
    },
    parseMode?: 'HTML',
  ): Promise<string[]> {
    const messageIds: string[] = [];
    // The split holds back room for the gap, and only the first part carries it:
    // a follow-on part is a continuation of the same answer, not a new bubble.
    const chunks = messageChunks(text, parseMode, BUBBLE_GAP_CHARS);
    const line = options?.speedLine;
    if (line) {
      // One line, on the last part only, and never cut in half: re-splitting the
      // last chunk with the line appended keeps the line whole. When the answer
      // already filled its 4096 characters, the overflow and the line become one
      // further message, which is still the last part of the answer.
      const last = chunks.length - 1;
      chunks.splice(
        last,
        1,
        ...messageChunks(`${chunks[last]}\n\n${line}`, parseMode, BUBBLE_GAP_CHARS),
      );
    }
    chunks[0] = withTelegramBubbleGap(chunks[0]);
    // A card keeps the buttons `telegramApprovalKeyboard` builds for it. An
    // ordinary message earns a copy button on its last chunk instead, where the
    // fenced block it copies is.
    const copy = options?.copy;
    const lastChunk = chunks.length - 1;
    for (let index = 0; index < chunks.length; index++) {
      const correlationId = index === 0 ? options?.correlationId : undefined;
      // Only the first chunk of a send carries buttons, and their layout is
      // `telegramApprovalKeyboard`'s: two rows once the card offers a rule, so
      // the longest label is not the one Telegram truncates.
      const keyboard = correlationId
        ? this.promptKeyboard.keyboardFor(correlationId, {
            ...(options?.approvalAllowChat ? { allowChat: true } : {}),
            ...(options?.approvalAlwaysInProject ? { alwaysInProject: true } : {}),
            ...(options?.approvalCommand ? { command: options.approvalCommand } : {}),
          })
        : index === lastChunk && copy
          ? inlineKeyboardMarkup([[copy]])
          : undefined;
      const sent = await this.sendChunk(
        chatId,
        chunks[index],
        parseMode,
        keyboard ? { reply_markup: keyboard } : {},
        options?.signal,
      );
      const parsed = TelegramSentMessageSchema.safeParse(sent);
      if (parsed.success) {
        messageIds.push(String(parsed.data.message_id));
        // Only the first chunk carries a keyboard, so only that one is remembered.
        if (correlationId) this.promptKeyboard.remember(correlationId, parsed.data.message_id);
      }
    }
    return messageIds;
  }

  /**
   * One part of a message.
   *
   * Telegram refuses a whole message whose markup it cannot parse, and that is a
   * property of this part rather than of the chat: the same characters without
   * their tags always go through. So a refused chunk is sent once more as plain
   * text, and the owner hears about it instead of losing the answer.
   */
  private async sendChunk(
    chatId: string,
    text: string,
    parseMode: 'HTML' | undefined,
    extra: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<unknown> {
    const body = { chat_id: chatId, text, ...extra };
    try {
      return await this.call(
        'sendMessage',
        parseMode ? { ...body, parse_mode: parseMode } : body,
        signal,
      );
    } catch (err) {
      if (!parseMode || !isTelegramParseEntitiesError(err)) throw err;
      this.onError?.(
        `Forge Telegram resent one message as plain text: Telegram could not parse its markup (${describeError(err)}).`,
      );
      return this.call('sendMessage', { ...body, text: telegramHtmlToPlain(text) }, signal);
    }
  }

  async sendProgress(
    chatId: string,
    text: string,
    options?: ProgressMessageOptions,
  ): Promise<string | undefined> {
    const sent = await this.call(
      'sendMessage',
      {
        chat_id: chatId,
        text: widenForStopButton(withTelegramBubbleGap(text), options),
        ...stopKeyboard(options),
      },
      options?.signal,
      callOptions(options),
    );
    const parsed = TelegramSentMessageSchema.safeParse(sent);
    return parsed.success ? String(parsed.data.message_id) : undefined;
  }

  async sendProgressPrompt(
    chatId: string,
    text: string,
    options?: { signal?: AbortSignal },
  ): Promise<string | undefined> {
    const sent = await this.call(
      'sendMessage',
      // Silent: it echoes the owner's own words, so it must not buzz the phone.
      { chat_id: chatId, text: withTelegramBubbleGap(text), disable_notification: true },
      options?.signal,
    );
    const parsed = TelegramSentMessageSchema.safeParse(sent);
    return parsed.success ? String(parsed.data.message_id) : undefined;
  }

  /** Removes the legacy 0.17.67 reply keyboard with a silent carrier, then deletes it. */
  async removeProgressStopKeyboard(chatId: string): Promise<void> {
    const sent = await this.call('sendMessage', {
      chat_id: chatId,
      text: '\u2063',
      disable_notification: true,
      reply_markup: telegramRemoveStopReplyKeyboard(),
    });
    const parsed = TelegramSentMessageSchema.safeParse(sent);
    if (!parsed.success) throw new Error('Telegram Stop keyboard removal returned no message id.');
    await this.deleteMessage(chatId, String(parsed.data.message_id));
  }

  async sendInlineKeyboard(
    chatId: string,
    text: string,
    buttons: readonly RemoteContactButton[][],
    options?: { signal?: AbortSignal; parseMode?: 'HTML' },
  ): Promise<string | undefined> {
    const notice = options?.parseMode ? undefined : styleTelegramNotice(text);
    const parseMode = notice ? 'HTML' : options?.parseMode;
    const chunks = messageChunks(notice ?? text, parseMode, BUBBLE_GAP_CHARS);
    chunks[0] = withTelegramBubbleGap(chunks[0]);
    const replyMarkup = inlineKeyboardMarkup(buttons);
    let firstMessageId: string | undefined;
    for (let index = 0; index < chunks.length; index++) {
      const sent = await this.sendChunk(
        chatId,
        chunks[index],
        parseMode,
        index === 0 ? { reply_markup: replyMarkup } : {},
        options?.signal,
      );
      if (index === 0) {
        const parsed = TelegramSentMessageSchema.safeParse(sent);
        if (parsed.success) firstMessageId = String(parsed.data.message_id);
      }
    }
    return firstMessageId;
  }

  async editInlineKeyboardMessage(
    chatId: string,
    messageId: string,
    text: string,
    buttons: readonly RemoteContactButton[][],
    options?: { signal?: AbortSignal; parseMode?: 'HTML' },
  ): Promise<void> {
    const replyMarkup = inlineKeyboardMarkup(buttons);
    await this.call(
      'editMessageText',
      {
        chat_id: chatId,
        message_id: Number(messageId),
        text: withTelegramBubbleGap(text),
        ...(options?.parseMode ? { parse_mode: options.parseMode } : {}),
        reply_markup: replyMarkup,
      },
      options?.signal,
    );
  }

  async sendForceReply(
    chatId: string,
    text: string,
    placeholder: string,
    options?: { signal?: AbortSignal },
  ): Promise<string | undefined> {
    const sent = await this.call(
      'sendMessage',
      {
        chat_id: chatId,
        text: withTelegramBubbleGap(text),
        reply_markup: {
          force_reply: true,
          input_field_placeholder: placeholder,
          selective: true,
        },
      },
      options?.signal,
    );
    const parsed = TelegramSentMessageSchema.safeParse(sent);
    return parsed.success ? String(parsed.data.message_id) : undefined;
  }

  sendHelp(
    ...args: Parameters<TelegramHelpMessages['send']>
  ): ReturnType<TelegramHelpMessages['send']> {
    return this.helpMessages.send(...args);
  }

  handleHelpAction(
    ...args: Parameters<TelegramHelpMessages['handleAction']>
  ): ReturnType<TelegramHelpMessages['handleAction']> {
    return this.helpMessages.handleAction(...args);
  }

  async answerCallbackQuery(
    callbackId: string,
    text?: string,
    options?: { signal?: AbortSignal },
  ): Promise<void> {
    await this.call(
      'answerCallbackQuery',
      { callback_query_id: callbackId, ...(text ? { text } : {}) },
      options?.signal,
    );
  }

  async clearInlineKeyboard(
    chatId: string,
    messageId: string,
    options?: { signal?: AbortSignal },
  ): Promise<void> {
    await this.editReplyMarkup(chatId, messageId, { inline_keyboard: [] }, options?.signal);
  }

  async replaceInlineKeyboard(
    chatId: string,
    messageId: string,
    buttons: readonly RemoteContactButton[][],
    options?: { signal?: AbortSignal },
  ): Promise<void> {
    await this.editReplyMarkup(chatId, messageId, inlineKeyboardMarkup(buttons), options?.signal);
  }

  /**
   * Retire the buttons of a gate that was answered, timed out or cancelled.
   * The rules and the failure reporting live in `TelegramPromptKeyboard`, which
   * is also what remembers which message carries them.
   */
  resolvePromptKeyboard(
    ...args: Parameters<TelegramPromptKeyboard['resolve']>
  ): ReturnType<TelegramPromptKeyboard['resolve']> {
    return this.promptKeyboard.resolve(...args);
  }

  async editMessage(
    chatId: string,
    messageId: string,
    text: string,
    options?: ProgressMessageOptions,
  ): Promise<void> {
    await this.call(
      'editMessageText',
      {
        chat_id: chatId,
        message_id: Number(messageId),
        text: widenForStopButton(withTelegramBubbleGap(text), options),
        ...(options?.stopButton === false
          ? { reply_markup: { inline_keyboard: [] } }
          : stopKeyboard(options)),
      },
      options?.signal,
      callOptions(options),
    );
  }

  async deleteMessage(
    chatId: string,
    messageId: string,
    options?: { signal?: AbortSignal },
  ): Promise<void> {
    await this.call(
      'deleteMessage',
      { chat_id: chatId, message_id: Number(messageId) },
      options?.signal,
    );
  }

  retractPrompt(chatId: string, correlationId: string, signal?: AbortSignal): Promise<void> {
    return this.promptKeyboard.retract(chatId, correlationId, signal);
  }

  private async editReplyMarkup(
    chatId: string,
    messageId: string,
    replyMarkup: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<void> {
    // postTelegram already treats Telegram's "message is not modified" as success.
    await this.call(
      'editMessageReplyMarkup',
      { chat_id: chatId, message_id: Number(messageId), reply_markup: replyMarkup },
      signal,
    );
  }

  async sendPhoto(
    chatId: string,
    filePath: string,
    caption: string,
    signal?: AbortSignal,
  ): Promise<void> {
    await sendTelegramPhoto(
      this.fetchImpl,
      this.token,
      this.sendQueue,
      chatId,
      filePath,
      caption,
      signal,
    );
  }

  private sendMedia(
    kind: 'video' | 'audio' | 'document',
    ...args: MediaSendArguments
  ): Promise<void> {
    const send =
      kind === 'video'
        ? sendTelegramVideo
        : kind === 'audio'
          ? sendTelegramAudio
          : sendTelegramDocument;
    return send(this.fetchImpl, this.token, this.sendQueue, ...args);
  }

  sendVideo(...args: MediaSendArguments): Promise<void> {
    return this.sendMedia('video', ...args);
  }

  sendAudio(...args: MediaSendArguments): Promise<void> {
    return this.sendMedia('audio', ...args);
  }

  sendDocument(...args: MediaSendArguments): Promise<void> {
    return this.sendMedia('document', ...args);
  }

  async sendVoice(chatId: string, oggPath: string, signal?: AbortSignal): Promise<void> {
    await sendTelegramVoice(this.fetchImpl, this.token, this.sendQueue, chatId, oggPath, signal);
  }

  async downloadAttachment(attachment: RemoteInboundAttachment): Promise<RemoteInboundAttachment> {
    return downloadTelegramAttachment(attachment, {
      call: this.call,
      fetchImpl: this.fetchImpl,
      token: this.token,
    });
  }

  async downloadAttachmentToFile(
    providerFileId: string,
    targetPath: string,
    signal?: AbortSignal,
    maxBytes?: number,
  ): Promise<{ bytes: number; mediaType: string }> {
    return downloadTelegramAttachmentToFile(providerFileId, targetPath, signal, maxBytes, {
      call: this.call,
      fetchImpl: this.fetchImpl,
      token: this.token,
    });
  }
}
