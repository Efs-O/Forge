import {
  TELEGRAM_CALLBACK_DATA_LIMIT_BYTES,
  type TelegramCopyButton,
} from './telegramInlineKeyboard';
import { telegramCopyCommandButton } from './telegramCopyButton';
import type { ApprovalDecision } from '../sidebar/approval/approvalMessages';

/**
 * The buttons under a Telegram approval card, and the one button a resolved card
 * leaves behind. Both live here rather than inside `TelegramOutbound.ts` because
 * they are layout decisions: what a phone user sees and can reach, with nothing
 * around them that the transport owns.
 */

/** The callback prefixes the inbound handler parses (`RemoteApprovalBridge` routes on them). */
const APPROVAL_CALLBACK_PREFIXES = {
  approve: 'a',
  decline: 'd',
  allowChat: 'r',
  alwaysProject: 'p',
} as const;

/** Which of the two rule offers this card carries. A card with neither stays a single row. */
export interface TelegramApprovalOffers {
  allowChat?: boolean;
  alwaysInProject?: boolean;
  /**
   * The raw command the card asks about, as the caller passed it. A shell call
   * carries it; nothing else does, so a card that re-parses its own formatted
   * detail could never offer the same text twice.
   */
  command?: string;
}

/** A decision button, or the copy button a shell card adds below them. */
export type TelegramApprovalButton = { text: string; callback_data: string } | TelegramCopyButton;

/** Put Decline/Approve first, with policy offers below. Check callback data
 * against Telegram's 64-byte limit before sending; truncated data could answer
 * the wrong approval gate.
 */
export function telegramApprovalKeyboard(
  correlationId: string,
  offers: TelegramApprovalOffers,
): TelegramApprovalButton[][] {
  const data = {
    approve: `${APPROVAL_CALLBACK_PREFIXES.approve}:${correlationId}`,
    decline: `${APPROVAL_CALLBACK_PREFIXES.decline}:${correlationId}`,
    ...(offers.allowChat
      ? { allowChat: `${APPROVAL_CALLBACK_PREFIXES.allowChat}:${correlationId}` }
      : {}),
    ...(offers.alwaysInProject
      ? { alwaysProject: `${APPROVAL_CALLBACK_PREFIXES.alwaysProject}:${correlationId}` }
      : {}),
  };
  for (const value of Object.values(data)) {
    if (Buffer.byteLength(value, 'utf8') > TELEGRAM_CALLBACK_DATA_LIMIT_BYTES) {
      throw new Error('Forge Telegram approval identifier exceeds the Bot API limit.');
    }
  }
  const rows: TelegramApprovalButton[][] = [
    [
      { text: 'Decline', callback_data: data.decline },
      { text: 'Approve', callback_data: data.approve },
    ],
  ];
  if (data.allowChat || data.alwaysProject) {
    rows.push([
      ...(data.allowChat ? [{ text: 'Allow for this chat', callback_data: data.allowChat }] : []),
      ...(data.alwaysProject
        ? [{ text: 'Always in this project', callback_data: data.alwaysProject }]
        : []),
    ]);
  }
  // A shell card the owner may want to run somewhere else hands its command
  // back. Its own row, so a rule offer below it never widens the button.
  const copy = telegramCopyCommandButton(offers.command ?? '');
  if (copy) rows.push([copy]);
  return rows;
}

/** Leave one disabled button labeled with the actual decision, including persistent allow rules. */
export function resolvedApprovalButton(
  approved: boolean,
  reason?: 'resolved' | 'cancelled' | 'timeout',
  decision?: ApprovalDecision,
): { text: string; disabled: Record<string, never> } {
  return {
    text:
      reason === 'timeout'
        ? 'Timed out — not run'
        : decision === 'allowChat'
          ? 'Allowed for this chat ✓'
          : decision === 'alwaysProject'
            ? 'Always in this project ✓'
            : approved
              ? 'Approved ✓'
              : 'Denied ✗',
    disabled: {},
  };
}
