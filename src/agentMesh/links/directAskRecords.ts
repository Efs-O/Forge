/**
 * The exchange-log rows a direct ask writes, and the live delivery its
 * failure rows need. Split out of `directAgentAsk.ts` when that file grew
 * past the 450-line cap: `startDirectAsk`, the in-flight registry and the
 * accepted-turn settlement stay there; everything below records or delivers
 * one outcome of an ask this window already accepted.
 */
import { describeError } from '../../util/describeError';
import { getLogger } from '../../util/logger';
import { appendEvent, type ExchangeLogPaths } from '../state/exchangeLog';
import { agentDisplayName, type AgentSender } from './chatAgentLinks';
import {
  makeAdHocLink,
  resolveSenderCwd,
  type DirectAskSender,
  type DirectAskTarget,
} from './directAgentTarget';
import { deliverAgentReply } from './liveSessionDelivery';
import type { RelayVerdictIdentity } from './relayVerdict';
import type { DirectAskHost } from './directAgentAsk';
import type { ForgeConfig } from '../../config/types';

const log = getLogger();

async function deliverDirectMessageToSender(
  deps: DirectAskHost,
  config: ForgeConfig,
  sender: AgentSender,
  text: string,
  signal: AbortSignal,
  now: number,
): Promise<'delivered' | 'not-live' | 'failed'> {
  const cwd = await resolveSenderCwd(deps, config, sender);
  const senderLink = makeAdHocLink(
    sender.kind,
    sender.sessionId,
    cwd,
    `${agentDisplayName(sender.kind)} session`,
    now,
  );
  try {
    const delivered = await deliverAgentReply(deps.runtime, sender.kind, senderLink, text, signal);
    return delivered ? 'delivered' : 'not-live';
  } catch (error) {
    if (!signal.aborted) {
      log.warn(`[directAgentAsk] live sender delivery failed: ${describeError(error)}`);
    }
    return 'failed';
  }
}

async function recordCancelled(
  logPaths: ExchangeLogPaths,
  common: RelayVerdictIdentity,
  ts: number,
): Promise<void> {
  try {
    await appendEvent(logPaths, {
      ...common,
      eventId: `withdrawn-${common.exchangeId}`,
      ts,
      state: 'cancelled',
      detail: 'the direct ask was aborted before it answered (the window that ran it closed)',
    });
  } catch (error) {
    log.warn(
      `[directAgentAsk] cancelled row failed for ${common.exchangeId}: ${describeError(error)}`,
    );
  }
}

async function recordDirectFailure(options: {
  deps: DirectAskHost;
  config: ForgeConfig;
  sender: DirectAskSender;
  target: DirectAskTarget;
  exchangeId: string;
  collect: boolean;
  onFailed?: (exchangeId: string) => void;
  logPaths: ExchangeLogPaths;
  common: RelayVerdictIdentity;
  error: unknown;
  signal: AbortSignal;
  now: () => number;
}): Promise<void> {
  const {
    deps,
    config,
    sender,
    target,
    exchangeId,
    collect,
    logPaths,
    common,
    error,
    signal,
    now,
  } = options;
  if (signal.aborted) {
    await recordCancelled(logPaths, common, now());
    options.onFailed?.(exchangeId);
    return;
  }
  const detail = describeError(error);
  try {
    await appendEvent(logPaths, {
      ...common,
      eventId: `crashed-${exchangeId}`,
      ts: now(),
      state: 'crashed',
      detail,
    });
  } catch (logError) {
    log.warn(`[directAgentAsk] crashed row failed for ${exchangeId}: ${describeError(logError)}`);
  }
  options.onFailed?.(exchangeId);
  if (collect || sender.kind === 'forge') return;
  await deliverDirectMessageToSender(
    deps,
    config,
    sender,
    `Direct message to ${target.agent}:${target.sessionId} failed (exchange ${exchangeId}): ${detail}`,
    signal,
    now(),
  );
}

async function recordRejectedAfterCreated(
  logPaths: ExchangeLogPaths,
  common: RelayVerdictIdentity,
  ts: number,
  detail: string,
): Promise<void> {
  try {
    await appendEvent(logPaths, {
      ...common,
      eventId: `rejected-${common.exchangeId}`,
      ts,
      state: 'rejected',
      detail,
    });
  } catch (logError) {
    log.warn(
      `[directAgentAsk] rejected row failed for ${common.exchangeId}: ${describeError(logError)}`,
    );
  }
}

/** The `created` and `accepted` rows. A created exchange that cannot be
 *  accepted is closed as rejected before the error goes to the caller. */
async function recordDirectStart(
  logPaths: ExchangeLogPaths,
  common: RelayVerdictIdentity,
  now: () => number,
  originConversation: string | undefined,
): Promise<void> {
  await appendEvent(logPaths, {
    ...common,
    eventId: common.exchangeId,
    ts: now(),
    state: 'created',
    ...(originConversation ? { originConversation } : {}),
  });
  try {
    await appendEvent(logPaths, {
      ...common,
      eventId: `accepted-${common.exchangeId}`,
      ts: now(),
      state: 'accepted',
    });
  } catch (error) {
    await recordRejectedAfterCreated(logPaths, common, now(), describeError(error));
    throw error;
  }
}

export { deliverDirectMessageToSender, recordCancelled, recordDirectFailure, recordDirectStart };
