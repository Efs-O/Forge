/**
 * What becomes of the tells a turn never read. `SendPipeline` applies this at
 * the in-chain stop and again after the chain releases; the rule lives here so
 * the two sites cannot drift apart.
 */

import type { MidTurnTell, MidTurnTellOrigin } from '../agent/MidTurnInbox';

export interface TellBatch {
  ownerAuthored?: boolean;
  text: string;
  internal: boolean;
  origin?: MidTurnTellOrigin;
  createdAt?: number;
  /** Source tells are retained so a stopped/failed pipeline can restore them. */
  tells?: MidTurnTell[];
}

/** Consecutive tells of the same kind travel as one prompt. */
export function groupTellBatches(tells: readonly MidTurnTell[]): TellBatch[] {
  const batches: TellBatch[] = [];
  for (const tell of tells) {
    const internal = tell.internal === true;
    const current = batches[batches.length - 1];
    if (
      current?.internal === internal &&
      current.ownerAuthored === tell.ownerAuthored &&
      current.origin?.kind === tell.origin?.kind &&
      (current.origin?.kind !== 'worker-wake' ||
        (tell.origin?.kind === 'worker-wake' && current.origin.workerId === tell.origin.workerId))
    ) {
      current.text += `\n\n${tell.text}`;
      current.tells?.push({ ...tell });
    } else
      batches.push({
        text: tell.text,
        internal,
        ...(tell.ownerAuthored ? { ownerAuthored: true } : {}),
        ...(tell.origin ? { origin: tell.origin } : {}),
        ...(tell.createdAt !== undefined ? { createdAt: tell.createdAt } : {}),
        tells: [{ ...tell }],
      });
  }
  return batches;
}

/** The user's own words among `batches`, for the input box; a Forge notice is not theirs to edit. */
export function inputTextOf(batches: readonly TellBatch[]): string | undefined {
  const text = batches
    .flatMap((batch) =>
      batch.tells
        ? batch.tells.filter((tell) => !tell.internal && !tell.origin).map((tell) => tell.text)
        : !batch.internal
          ? [batch.text]
          : [],
    )
    .join('\n\n');
  return text || undefined;
}

/** Internal and externally delivered tells remain addressed to this chat. */
export function heldTellsOf(batches: readonly TellBatch[]): MidTurnTell[] {
  return batches.flatMap((batch) =>
    batch.tells
      ? batch.tells.filter((tell) => tell.internal || tell.origin).map((tell) => ({ ...tell }))
      : [],
  );
}

/**
 * A stopped turn hands its unread tells back to the input box, unless the
 * user pressed "Send now" on one: that is what interrupted the turn, so they
 * run next. A Stop pressed instead ends the chain `cancelled`, and Stop wins.
 */
export function runsAfterStop(kind: string, tells: readonly MidTurnTell[]): boolean {
  return kind === 'interrupted' && tells.some((tell) => tell.sendNow === true);
}

/** After a "Send now" interrupt the user's tells run first; the rest follow, in arrival order. */
export function sendNowOrder(kind: string, tells: readonly MidTurnTell[]): MidTurnTell[] {
  if (!runsAfterStop(kind, tells)) return [...tells];
  const isUserTell = (tell: MidTurnTell) => tell.internal !== true && !tell.origin;
  return [...tells.filter(isUserTell), ...tells.filter((tell) => !isUserTell(tell))];
}
