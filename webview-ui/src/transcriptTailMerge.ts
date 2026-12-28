import type { TranscriptRowWindow } from '../../src/sidebar/messageBridge';
import { transcriptTailStart } from '../../src/sidebar/conversation/transcriptTail';
import {
  mergeSyncedMessages,
  reconstructSyncedRows,
  type AppMessage,
  type SyncedPersistedRow,
} from './messageOps';

/** Rows asked for per `loadOlderRows` request; the host clamps to its own page max. */
export const OLDER_ROWS_PAGE = 100;

/**
 * Held rows that sit before the synced tail: those with a `msgIndex` below the
 * tail's first message, through the last of them. Index-less rows inside that
 * span stay with the older rows they sit among.
 */
function olderPrefixEnd(held: AppMessage[], tailFirstMsg: number): number {
  let end = 0;
  held.forEach((message, index) => {
    if (message.msgIndex !== undefined && message.msgIndex < tailFirstMsg) end = index + 1;
  });
  return end;
}

export interface TailMerge {
  messages: AppMessage[];
  /** The window the held rows now cover. Absent only when the host sent no window. */
  window: TranscriptRowWindow | undefined;
}

/**
 * Reconcile a host tail sync with rows already held. Rows loaded by
 * `loadOlderRows` survive a sync while the epoch is unchanged: they are kept as
 * a prefix, and only the rest is matched against the host's tail. A changed
 * epoch means the older rows no longer line up with the transcript, so they go.
 */
export function mergeTailSync(
  held: AppMessage[],
  heldWindow: TranscriptRowWindow | undefined,
  sync: TranscriptRowWindow | undefined,
  rows: SyncedPersistedRow[],
  attachmentsRoot?: string,
): TailMerge {
  if (!sync) {
    return {
      messages: mergeSyncedMessages(held, rows, attachmentsRoot),
      window: undefined,
    };
  }
  const sameEpoch = heldWindow !== undefined && heldWindow.epoch === sync.epoch;
  // Rows before the tail are cut out whatever the epoch. They are kept only while the
  // epoch holds; after a change they are dropped, so none can duplicate a `msgIndex`.
  const cut = olderPrefixEnd(held, sync.firstMsg);
  const prefix = sameEpoch ? held.slice(0, cut) : [];
  const merged = mergeSyncedMessages(held.slice(cut), rows, attachmentsRoot);
  const firstMsg =
    prefix.length > 0 && heldWindow ? Math.min(heldWindow.firstMsg, sync.firstMsg) : sync.firstMsg;
  return {
    messages: [...prefix, ...merged],
    window: { ...sync, firstMsg },
  };
}

/** Why a `loadOlderRows` reply is not applied, or `undefined` when it is. */
export function olderRowsRejection(
  held: TranscriptRowWindow | undefined,
  reply: { beforeMsg: number; epoch: number; error?: string | undefined },
): string | undefined {
  if (reply.error) return reply.error;
  if (!held) return 'no-window';
  if (held.epoch !== reply.epoch) return 'epoch';
  if (held.firstMsg !== reply.beforeMsg) return 'position';
  return undefined;
}

/** Prepend a page of older rows to the held transcript, which must start at `beforeMsg`. */
export function prependOlderRows(
  held: AppMessage[],
  rows: SyncedPersistedRow[],
  attachmentsRoot?: string,
): AppMessage[] {
  return [...reconstructSyncedRows(rows, attachmentsRoot), ...held];
}

/**
 * A chat the reader has left drops the held rows before its host tail, so a
 * long chat does not keep every page it was ever scrolled through. Rows from the
 * tail on are kept, and so are index-less rows after the last indexed one. The
 * older rows are asked for again by `loadOlderRows` if the reader returns to them.
 */
export function trimToTail(
  messages: AppMessage[],
  window: TranscriptRowWindow,
): { messages: AppMessage[]; window: TranscriptRowWindow } {
  const tailStart = transcriptTailStart(window.totalMsgs);
  let firstKeep = messages.findIndex(
    (message) => message.msgIndex !== undefined && message.msgIndex >= tailStart,
  );
  if (firstKeep < 0) {
    firstKeep = messages.length;
    while (firstKeep > 0 && messages[firstKeep - 1]?.msgIndex === undefined) firstKeep--;
  }
  if (firstKeep === 0) return { messages, window };
  return { messages: messages.slice(firstKeep), window: { ...window, firstMsg: tailStart } };
}

/** What the transcript needs to page in rows the host holds and the webview does not. */
export interface OlderRemote {
  /** Messages before the held rows, on the host. */
  earlier: number;
  /** A `loadOlderRows` request is out. */
  pending: boolean;
  /** Ask for the page before the held rows. */
  request: () => void;
}
