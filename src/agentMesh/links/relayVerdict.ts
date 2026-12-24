/**
 * Retain, record and optionally deliver a relayed or direct-ask verdict.
 *
 * Order is durable-first:
 * 1. Write and atomically move the verdict artifact into `verdicts/<id>.md`.
 * 2. Append `verdict-<id>` with `RETAINED_DETAIL`, so a crash before or during
 *    delivery leaves the answer both readable and announced on the sender's
 *    next `forge.sh` call.
 * 3. For `--collect`, stop after that first row.
 * 4. Otherwise attempt live delivery. On success, append
 *    `recovery-verdict-<id>` with `delivered to the live sender session` so
 *    `waitingVerdictsForSession` stops announcing it.
 */
import * as fs from 'fs';
import * as path from 'path';
import { writeFileAtomicSync } from '../../util/atomicWrite';
import { describeError } from '../../util/describeError';
import { getLogger } from '../../util/logger';
import { appendEvent, type ExchangeLogPaths } from '../state/exchangeLog';
import { RETAINED_DETAIL, retainVerdict, verdictEventId } from '../state/verdictArtifact';

const log = getLogger();

export const DELIVERED_LIVE_DETAIL = 'delivered to the live sender session';

export interface RelayVerdictIdentity {
  exchangeId: string;
  workspace: string;
  conversation?: string;
  from: string;
  senderSessionId: string;
  to: string;
  type: string;
}

export interface RelayVerdictOptions {
  root: string;
  logPaths: ExchangeLogPaths;
  common: RelayVerdictIdentity;
  answer: string;
  collect?: boolean;
  /** Optional clock override for deterministic tests. */
  now?: () => number;
  /** Attempt live delivery to the sender session; return `true` on success. */
  deliverLive: () => Promise<boolean>;
}

/** Retain the verdict file, record the retained verdict event, and unless
 *  `collect` is set, deliver live and record the delivered recovery row. */
export async function retainRecordAndDeliverVerdict(
  options: RelayVerdictOptions,
): Promise<{ delivered: boolean }> {
  const now = options.now ?? Date.now;
  const { exchangeId } = options.common;
  const source = path.join(options.root, 'outbox', `${exchangeId}.verdict.md.tmp`);
  fs.mkdirSync(path.dirname(source), { recursive: true });
  writeFileAtomicSync(source, `${options.answer}\n`);
  retainVerdict(options.root, source, exchangeId);
  await appendEvent(options.logPaths, {
    ...options.common,
    eventId: verdictEventId(exchangeId),
    ts: now(),
    type: 'verdict',
    state: 'completed',
    detail: `answer ${RETAINED_DETAIL}`,
  });
  if (options.collect) return { delivered: false };
  let delivered = false;
  try {
    delivered = await options.deliverLive();
  } catch (error) {
    log.warn(
      `[relayVerdict] live delivery threw for ${exchangeId}; verdict stays retained: ${describeError(error)}`,
    );
    return { delivered: false };
  }
  if (delivered) {
    try {
      await appendEvent(options.logPaths, {
        ...options.common,
        eventId: `recovery-verdict-${exchangeId}`,
        ts: now(),
        type: 'verdict',
        state: 'completed',
        detail: DELIVERED_LIVE_DETAIL,
      });
    } catch (error) {
      log.warn(
        `[relayVerdict] recovery-verdict row failed after live delivery for ${exchangeId}: ${describeError(error)}`,
      );
    }
  }
  return { delivered };
}
