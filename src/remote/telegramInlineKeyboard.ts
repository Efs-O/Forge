import type { RemoteContactButton } from './types';

export const TELEGRAM_CALLBACK_DATA_LIMIT_BYTES = 64;

/**
 * Bot API `copy_text.text`: 1-256 characters. A longer payload is not a copy
 * button at all, so the caller decides whether to offer one.
 */
export const TELEGRAM_COPY_TEXT_LIMIT_CHARS = 256;

/**
 * A button that copies text to the clipboard instead of answering a callback.
 * It carries no `callback_data`, so Telegram's 64-byte callback limit does not
 * apply to it and no handler has to know its payload.
 */
export interface TelegramCopyButton {
  text: string;
  copyText: string;
}

/**
 * Every button this transport can put on an inline keyboard.
 *
 * Two spellings of the callback button reach this builder: the channel API's
 * `callbackData`, and the approval keyboard's `callback_data` — the Bot API's
 * own name, and what its tests read back.
 */
export type TelegramInlineButton =
  | RemoteContactButton
  | { text: string; callback_data: string }
  | TelegramCopyButton;

/** What the Bot API receives: exactly one type field beside the label. */
export type TelegramInlineKeyboardButton =
  | { text: string; callback_data: string }
  | { text: string; copy_text: { text: string } };

/** Build the Bot API keyboard while enforcing its callback payload limit. */
export function inlineKeyboardMarkup(buttons: readonly TelegramInlineButton[][]): {
  inline_keyboard: TelegramInlineKeyboardButton[][];
} {
  return {
    inline_keyboard: buttons.map((row) =>
      row.map((button) => {
        if ('copyText' in button) {
          return { text: button.text, copy_text: { text: button.copyText } };
        }
        const callbackData = 'callbackData' in button ? button.callbackData : button.callback_data;
        if (Buffer.byteLength(callbackData, 'utf8') > TELEGRAM_CALLBACK_DATA_LIMIT_BYTES) {
          throw new Error('Forge Telegram callback identifier exceeds the Bot API limit.');
        }
        return { text: button.text, callback_data: callbackData };
      }),
    ),
  };
}
