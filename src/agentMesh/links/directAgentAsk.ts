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
import { waitForAntigravityIdeIdle, type IdeIdleCheckDeps } from './antigravityIdeIdleCheck';
import { acquireAskSlot, releaseAskSlot } from './askAgentService';
import { agentDisplayName, type AgentLink, type AgentSender } from './chatAgentLinks';
import {
  checkDirectAskPreconditions,
  makeAdHocLink,
  prepareDirectStart,
  resolveSenderCwd,
  type DirectAskTarget,
} from './directAgentTarget';
import type { FindInStore } from './explicitSessionDelivery';
import { releaseHeadlessSession } from './headlessSessionGuard';
import {
  deliverAgentReply,
  type AskAgentOrigin,
  type AskAgentRunResult,
  type AskAgentRuntime,
} from './liveSessionDelivery';
import { retainRecordAndDeliverVerdict, type RelayVerdictIdentity } from './relayVerdict';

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

export interface DirectAskDeps {
  getConfig: () => ForgeConfig;
  root: string;
  workspace: string;
  runtime: AskAgentRuntime;
  findInStore?: FindInStore;
  maxConcurrent?: number;
  ideIdleDeps?: IdeIdleCheckDeps;
  now?: () => number;
}

export type DirectAskStartResult =
  | { ok: true; exchangeId: string; deliveredTo: string; note: string }
  | { ok: false; error: string };

async function deliverDirectMessageToSender(
  deps: DirectAskDeps,
  config: ForgeConfig,
  sender: AgentSender,
  text: string,
  signal: AbortSignal,
  now: number,
): Promise<boolean> {
  const cwd = await resolveSenderCwd(deps, config, sender);
  const senderLink = makeAdHocLink(
    sender.kind,
    sender.sessionId,
    cwd,
    `${agentDisplayName(sender.kind)} session`,
    now,
  );
  try {
    return await deliverAgentReply(deps.runtime, sender.kind, senderLink, text, signal);
  } catch (error) {
    if (!signal.aborted) {
      log.warn(`[directAgentAsk] live sender delivery failed: ${describeError(error)}`);
    }
    return false;
  }
}

async function executeDirectTurn(options: {
  runtime: AskAgentRuntime;
  config: ForgeConfig;
  sender: AgentSender;
  target: DirectAskTarget;
  targetLink: AgentLink;
  targetIsLive: boolean;
  ideStore: boolean;
  appDataDir?: string;
  exchangeId: string;
  message: string;
  logPaths: ExchangeLogPaths;
  signal: AbortSignal;
  ideIdleDeps?: IdeIdleCheckDeps;
}): Promise<AskAgentRunResult> {
  const { runtime, config, sender, target, targetLink, targetIsLive, exchangeId, signal } = options;
  const prompt = directAskPrompt({
    scriptPath: busPaths().script,
    fromAgent: sender.kind,
    fromSessionId: sender.sessionId,
    toAgent: target.agent,
    exchangeId,
    text: options.message,
  });
  if (targetIsLive) {
    const origin: AskAgentOrigin = {
      kind: 'agent',
      agent: sender.kind,
      sessionId: sender.sessionId,
      exchangeId,
    };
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
  deps: DirectAskDeps;
  config: ForgeConfig;
  sender: AgentSender;
  target: DirectAskTarget;
  exchangeId: string;
  collect: boolean;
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
  if (collect) return;
  await deliverDirectMessageToSender(
    deps,
    config,
    sender,
    `Direct message to ${target.agent}:${target.sessionId} failed (exchange ${exchangeId}): ${detail}`,
    signal,
    now(),
  );
}

async function completeDirectAsk(options: {
  deps: DirectAskDeps;
  config: ForgeConfig;
  sender: AgentSender;
  target: DirectAskTarget;
  targetLink: AgentLink;
  targetIsLive: boolean;
  ideStore: boolean;
  appDataDir?: string;
  exchangeId: string;
  message: string;
  collect: boolean;
  logPaths: ExchangeLogPaths;
  common: RelayVerdictIdentity;
  controller: AbortController;
}): Promise<void> {
  const { deps, sender, target, exchangeId, logPaths, common, controller } = options;
  const now = deps.now ?? Date.now;
  inFlightDirectAsks.set(exchangeId, controller);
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
    const label = `${target.agent}:${target.sessionId}`;
    const verdict = await retainRecordAndDeliverVerdict({
      root: deps.root,
      logPaths,
      common,
      answer,
      collect: options.collect,
      now,
      deliverLive: () =>
        deliverDirectMessageToSender(
          deps,
          options.config,
          sender,
          `${label} replied (exchange ${exchangeId}):\n\n${answer}`,
          controller.signal,
          now(),
        ),
    });
    if (!verdict.verdictRecorded) {
      log.error(
        `[directAgentAsk] exchange ${exchangeId} answer is retained, but verdict row could not be written: ${verdict.verdictRowError ?? 'unknown error'}`,
      );
    }
  } catch (error) {
    await recordDirectFailure({
      deps,
      config: options.config,
      sender,
      target,
      exchangeId,
      collect: options.collect,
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

/** Validate, record, and start a direct message to one named agent session. */
export async function startDirectAsk(
  deps: DirectAskDeps,
  sender: AgentSender,
  target: DirectAskTarget,
  message: string,
  options: { originConversation?: string; collect?: boolean } = {},
): Promise<DirectAskStartResult> {
  const config = deps.getConfig();
  const refusal = checkDirectAskPreconditions(config, sender, target, options.originConversation);
  if (refusal) return { ok: false, error: refusal };
  const maxConcurrent = deps.maxConcurrent ?? DEFAULT_MAX_CLI_AGENTS;
  if (!acquireAskSlot(maxConcurrent)) {
    return {
      ok: false,
      error: `Forge CLI agent capacity (${maxConcurrent}) is full; no session was contacted.`,
    };
  }
  let handedOff = false;
  let headlessClaimed = false;
  let createdWritten = false;
  let createdLogPaths: ExchangeLogPaths | undefined;
  let createdCommon: RelayVerdictIdentity | undefined;
  try {
    const now = deps.now ?? Date.now;
    const prepared = await prepareDirectStart(deps, config, sender, target, now);
    headlessClaimed = prepared.headlessClaimed;
    if (!prepared.ok) return { ok: false, error: prepared.error };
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
    createdLogPaths = prepared.logPaths;
    createdCommon = common;
    await appendEvent(prepared.logPaths, {
      ...common,
      eventId: exchangeId,
      ts: now(),
      state: 'created',
      ...(options.originConversation ? { originConversation: options.originConversation } : {}),
    });
    createdWritten = true;
    await appendEvent(prepared.logPaths, {
      ...common,
      eventId: `accepted-${exchangeId}`,
      ts: now(),
      state: 'accepted',
    });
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
    const detail = describeError(error);
    if (createdWritten && createdLogPaths && createdCommon) {
      await recordRejectedAfterCreated(
        createdLogPaths,
        createdCommon,
        (deps.now ?? Date.now)(),
        detail,
      );
    }
    return { ok: false, error: detail };
  } finally {
    if (!handedOff) {
      if (headlessClaimed) releaseHeadlessSession(target.agent, target.sessionId);
      releaseAskSlot();
    }
  }
}
