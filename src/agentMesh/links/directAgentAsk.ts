/**
 * Direct session-to-session messaging (`forge.sh send <me> <agent>:<id>`).
 *
 * Delivers a message from one declared agent session to one specific target
 * session in any store without requiring, creating or modifying a Forge chat,
 * link or session record. Refusals (bus off, unattended origin chat, own
 * session, full CLI capacity, unknown target, vanished recorded folder,
 * unresumable Claude session, busy target session, waiting IDE exchange,
 * failed liveness probe) happen before the 202 acceptance.
 */
import * as fs from 'fs';
import { randomUUID } from 'crypto';
import { DEFAULT_ANTIGRAVITY_IDE_STORE } from '../../config/agentBusSchema';
import type { ForgeConfig } from '../../config/types';
import { DEFAULT_MAX_CLI_AGENTS } from '../../cliAgents/CliSessionRegistry';
import { describeError } from '../../util/describeError';
import { getLogger } from '../../util/logger';
import { busPaths } from '../bus/agentBus';
import { directAskPrompt } from '../bus/busContent';
import { appendEvent, type ExchangeLogPaths } from '../state/exchangeLog';
import { waitForAntigravityIdeIdle, type IdeIdleProbe } from './antigravityIdeIdleCheck';
import { acquireAskSlot, releaseAskSlot } from './askAgentService';
import { agentDisplayName, type AgentLink, type AgentSender } from './chatAgentLinks';
import {
  checkDirectAskPreconditions,
  makeAdHocLink,
  prepareDirectStart,
  resolveSenderCwd,
  type DirectAskEnvironment,
  type DirectAskSender,
  type DirectAskTarget,
} from './directAgentTarget';
import { releaseHeadlessSession } from './headlessSessionGuard';
import {
  deliverAgentReply,
  type AskAgentOrigin,
  type AskAgentRunResult,
  type AskAgentRuntime,
} from './liveSessionDelivery';
import { retainRecordAndDeliverVerdict, type RelayVerdictIdentity } from './relayVerdict';
import { repliedText, type SenderWake, type SenderWakeRequest } from './senderWakeRequest';

export type { DirectAskTarget } from './directAgentTarget';

const log = getLogger();

const IDE_RELOAD_NOTE =
  'Reload the Antigravity window to see it, and do not type in that chat until you have: ' +
  'a turn typed there now can overwrite this one.';

const inFlightDirectAsks = new Map<string, AbortController>();

/** Number of direct asks currently in flight in this window. */
export function inFlightDirectAskCount(): number {
  return inFlightDirectAsks.size;
}

/** Abort every direct ask this window started. Called when the window's
 *  agent-bus wiring is disposed, alongside `abortInFlightRelays`. */
export function abortInFlightDirectAsks(): void {
  for (const [exchangeId, controller] of [...inFlightDirectAsks.entries()]) {
    inFlightDirectAsks.delete(exchangeId);
    controller.abort();
  }
}

/** The window that runs a direct ask: where targets are resolved, plus its
 *  live config, its cap and its clock. */
export interface DirectAskHost extends DirectAskEnvironment {
  getConfig: () => ForgeConfig;
  maxConcurrent?: number;
  now?: () => number;
  /** Wakes a sender that is no longer live with its answer. */
  wakeSender?: SenderWake;
}

export type DirectAskStartResult =
  | { ok: true; exchangeId: string; deliveredTo: string; note: string }
  /** `retryable`: the session or the CLI capacity is busy and frees itself. */
  | { ok: false; error: string; retryable?: true };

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

async function executeDirectTurn(options: {
  runtime: AskAgentRuntime;
  config: ForgeConfig;
  sender: DirectAskSender;
  target: DirectAskTarget;
  targetLink: AgentLink;
  targetIsLive: boolean;
  ideStore: boolean;
  appDataDir?: string;
  exchangeId: string;
  message: string;
  logPaths: ExchangeLogPaths;
  signal: AbortSignal;
  ideIdleDeps?: IdeIdleProbe;
}): Promise<AskAgentRunResult> {
  const { runtime, config, sender, target, targetLink, targetIsLive, exchangeId, signal } = options;
  // A Forge chat has no session to write back to: its words go as they are.
  const prompt =
    sender.kind === 'forge'
      ? options.message
      : directAskPrompt({
          scriptPath: busPaths().script,
          fromAgent: sender.kind,
          fromSessionId: sender.sessionId,
          toAgent: target.agent,
          exchangeId,
          text: options.message,
        });
  if (targetIsLive) {
    const origin: AskAgentOrigin | undefined =
      sender.kind === 'forge'
        ? undefined
        : { kind: 'agent', agent: sender.kind, sessionId: sender.sessionId, exchangeId };
    return runtime.sendLive(target.agent, targetLink, prompt, signal, 'ask', undefined, origin);
  }
  if (options.ideStore) {
    const storeName =
      options.appDataDir ??
      config.agent_bus?.antigravity_ide_store ??
      DEFAULT_ANTIGRAVITY_IDE_STORE;
    const idle = await waitForAntigravityIdeIdle({
      sessionId: target.sessionId,
      storeName,
      logPath: options.logPaths.log,
      maxAgeMs: config.agent_links.headless_timeout_ms,
      signal,
      ...(options.ideIdleDeps ? { deps: options.ideIdleDeps } : {}),
    });
    if (!idle.ok) throw new Error(idle.error);
  }
  let reportedDifferentId: string | undefined;
  const run = await runtime.runHeadless({
    agent: target.agent,
    link: targetLink,
    prompt,
    sessionTitle: targetLink.title,
    signal,
    ...(options.appDataDir ? { appDataDir: options.appDataDir } : {}),
    onSessionId: (reportedId) => {
      if (reportedId !== target.sessionId) reportedDifferentId ??= reportedId;
    },
  });
  if (reportedDifferentId !== undefined) {
    throw new Error(
      `${agentDisplayName(target.agent)} resume returned a different session id (${reportedDifferentId}); nothing was written to ${target.agent}:${target.sessionId}.`,
    );
  }
  return run;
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

/** Retain and record the answer, deliver it live, and name the wake it still
 *  needs when the sender is not live (never for `collect`, and never for an
 *  exchange that is itself a wake). */
async function settleDirectAnswer(
  options: CompleteDirectAsk,
  answer: string,
): Promise<SenderWakeRequest | undefined> {
  const { deps, sender, target, exchangeId, logPaths, common, controller } = options;
  const now = deps.now ?? Date.now;
  const message = repliedText(`${target.agent}:${target.sessionId}`, exchangeId, answer);
  let senderNotLive = false;
  const verdict = await retainRecordAndDeliverVerdict({
    root: deps.root,
    logPaths,
    common,
    answer,
    collect: options.collect,
    now,
    deliverLive: async () => {
      if (sender.kind === 'forge') return false;
      const sent = await deliverDirectMessageToSender(
        deps,
        options.config,
        sender,
        message,
        controller.signal,
        now(),
      );
      senderNotLive = sent === 'not-live';
      return sent === 'delivered';
    },
  });
  if (!verdict.verdictRecorded) {
    log.error(
      `[directAgentAsk] exchange ${exchangeId} answer is retained, but verdict row could not be written: ${verdict.verdictRowError ?? 'unknown error'}`,
    );
  }
  if (options.noFurtherWake || controller.signal.aborted) return undefined;
  if (!senderNotLive || sender.kind === 'forge') return undefined;
  return {
    asker: sender,
    answerer: { kind: target.agent, sessionId: target.sessionId },
    message,
    exchanges: [common],
  };
}

interface CompleteDirectAsk {
  deps: DirectAskHost;
  config: ForgeConfig;
  sender: DirectAskSender;
  target: DirectAskTarget;
  targetLink: AgentLink;
  targetIsLive: boolean;
  ideStore: boolean;
  appDataDir?: string;
  exchangeId: string;
  message: string;
  collect: boolean;
  noFurtherWake: boolean;
  onFailed?: (exchangeId: string) => void;
  logPaths: ExchangeLogPaths;
  common: RelayVerdictIdentity;
  controller: AbortController;
}

async function completeDirectAsk(options: CompleteDirectAsk): Promise<void> {
  const { deps, sender, target, exchangeId, logPaths, common, controller } = options;
  const now = deps.now ?? Date.now;
  inFlightDirectAsks.set(exchangeId, controller);
  let wake: SenderWakeRequest | undefined;
  try {
    await appendEvent(logPaths, {
      ...common,
      eventId: `started-${exchangeId}`,
      ts: now(),
      state: 'started',
    });
    const run = await executeDirectTurn({
      runtime: deps.runtime,
      config: options.config,
      sender,
      target,
      targetLink: options.targetLink,
      targetIsLive: options.targetIsLive,
      ideStore: options.ideStore,
      ...(options.appDataDir ? { appDataDir: options.appDataDir } : {}),
      exchangeId,
      message: options.message,
      logPaths,
      signal: controller.signal,
      ...(deps.ideIdleDeps ? { ideIdleDeps: deps.ideIdleDeps } : {}),
    });
    if (controller.signal.aborted) {
      await recordCancelled(logPaths, common, now());
      options.onFailed?.(exchangeId);
      return;
    }
    if (run.status !== 'completed' || !run.finalText.trim()) {
      throw new Error(
        run.error ?? `${agentDisplayName(target.agent)} completed without an answer.`,
      );
    }
    let answer = run.finalText.trim();
    if (!options.targetIsLive && options.ideStore) {
      answer = `${answer}\n\nWritten to Antigravity IDE chat "${options.targetLink.title}" <${target.sessionId}>. ${IDE_RELOAD_NOTE}`;
    }
    wake = await settleDirectAnswer(options, answer);
  } catch (error) {
    await recordDirectFailure({
      deps,
      config: options.config,
      sender,
      target,
      exchangeId,
      collect: options.collect,
      ...(options.onFailed ? { onFailed: options.onFailed } : {}),
      logPaths,
      common,
      error,
      signal: controller.signal,
      now,
    });
  } finally {
    if (!options.targetIsLive) releaseHeadlessSession(target.agent, target.sessionId);
    inFlightDirectAsks.delete(exchangeId);
    releaseAskSlot();
  }
  // After the slot is free: the wake is a direct ask of its own.
  if (wake) await deps.wakeSender?.(wake);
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

/** Validate, record, and start a direct message to one named agent session. */
export async function startDirectAsk(
  deps: DirectAskHost,
  sender: DirectAskSender,
  target: DirectAskTarget,
  message: string,
  options: {
    originConversation?: string;
    collect?: boolean;
    /** This exchange is itself a wake: its answer is delivered live or
     *  retained, and wakes nobody. */
    noFurtherWake?: true;
    /** The accepted turn later crashed, or this window withdrew it. */
    onFailed?: (exchangeId: string) => void;
  } = {},
): Promise<DirectAskStartResult> {
  const config = deps.getConfig();
  const noFurtherWake = options.noFurtherWake === true;
  const refusal = checkDirectAskPreconditions(
    config,
    sender,
    target,
    options.originConversation,
    noFurtherWake,
  );
  if (refusal) return { ok: false, error: refusal };
  const maxConcurrent = deps.maxConcurrent ?? DEFAULT_MAX_CLI_AGENTS;
  if (!acquireAskSlot(maxConcurrent)) {
    return {
      ok: false,
      retryable: true,
      error: `Forge CLI agent capacity (${maxConcurrent}) is full; no session was contacted.`,
    };
  }
  let handedOff = false;
  let headlessClaimed = false;
  try {
    const now = deps.now ?? Date.now;
    const prepared = await prepareDirectStart(deps, config, sender, target, now);
    headlessClaimed = prepared.headlessClaimed;
    if (!prepared.ok) {
      const { error, retryable } = prepared;
      return { ok: false, error, ...(retryable ? { retryable } : {}) };
    }
    const exchangeId = randomUUID();
    fs.mkdirSync(deps.root, { recursive: true });
    const common: RelayVerdictIdentity = {
      exchangeId,
      workspace: deps.workspace,
      from: sender.kind,
      senderSessionId: sender.sessionId,
      to: target.agent,
      type: 'direct',
    };
    await recordDirectStart(prepared.logPaths, common, now, options.originConversation);
    const appDataDir = prepared.ideStore
      ? (config.agent_bus?.antigravity_ide_store ?? DEFAULT_ANTIGRAVITY_IDE_STORE)
      : undefined;
    handedOff = true;
    void completeDirectAsk({
      deps,
      config,
      sender,
      target,
      targetLink: prepared.targetLink,
      targetIsLive: prepared.targetIsLive,
      ideStore: prepared.ideStore,
      ...(appDataDir ? { appDataDir } : {}),
      exchangeId,
      message,
      collect: options.collect === true,
      noFurtherWake,
      ...(options.onFailed ? { onFailed: options.onFailed } : {}),
      logPaths: prepared.logPaths,
      common,
      controller: new AbortController(),
    }).catch((error: unknown) => {
      log.error(`[directAgentAsk] ${exchangeId} failed unexpectedly: ${describeError(error)}`);
    });
    return {
      ok: true,
      exchangeId,
      deliveredTo: `${target.agent}:${target.sessionId}`,
      note: 'Forge has no Undo for files the recipient changes.',
    };
  } catch (error) {
    return { ok: false, error: describeError(error) };
  } finally {
    if (!handedOff) {
      if (headlessClaimed) releaseHeadlessSession(target.agent, target.sessionId);
      releaseAskSlot();
    }
  }
}
