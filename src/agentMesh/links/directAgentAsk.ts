/**
 * Direct session-to-session messaging (`forge.sh send <me> <agent>:<id>`).
 *
 * Delivers a message from one declared agent session to one specific target
 * session in any store without requiring, creating or modifying a Forge chat,
 * link or session record. Refusals (bus off, unattended origin chat, own
 * session, full CLI capacity, unknown target, vanished recorded folder,
 * unresumable Claude session) happen before the 202 acceptance.
 */
import * as fs from 'fs';
import { randomUUID } from 'crypto';
import { DEFAULT_ANTIGRAVITY_IDE_STORE } from '../../config/agentBusSchema';
import type { ForgeConfig } from '../../config/types';
import { DEFAULT_MAX_CLI_AGENTS } from '../../cliAgents/CliSessionRegistry';
import { unattendedCliRefusal } from '../../jobs/cliAgentGate';
import { describeError } from '../../util/describeError';
import { getLogger } from '../../util/logger';
import { directAskPrompt } from '../bus/busContent';
import { appendEvent, exchangeLogPaths, type ExchangeLogPaths } from '../state/exchangeLog';
import { findInStore } from './agentTargetStores';
import { waitForAntigravityIdeIdle, type IdeIdleCheckDeps } from './antigravityIdeIdleCheck';
import { acquireAskSlot, releaseAskSlot } from './askAgentService';
import {
  agentDisplayName,
  type AgentKind,
  type AgentLink,
  type AgentSender,
} from './chatAgentLinks';
import type { FindInStore } from './explicitSessionDelivery';
import { claimHeadlessSession, releaseHeadlessSession } from './headlessSessionGuard';
import {
  deliverAgentReply,
  type AskAgentOrigin,
  type AskAgentRunResult,
  type AskAgentRuntime,
} from './liveSessionDelivery';
import { retainRecordAndDeliverVerdict, type RelayVerdictIdentity } from './relayVerdict';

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

export interface DirectAskTarget {
  agent: AgentKind;
  sessionId: string;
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

function folderExists(folder: string): boolean {
  try {
    return fs.statSync(folder).isDirectory();
  } catch {
    return false;
  }
}

function makeAdHocLink(
  agent: AgentKind,
  sessionId: string,
  cwd: string,
  title: string,
  now: number,
): AgentLink {
  return {
    kind: agent,
    sessionId,
    cwd,
    title,
    origin: 'user-set',
    linkedAt: now,
    lastUsedAt: now,
  };
}

async function safeIsLive(
  runtime: AskAgentRuntime,
  agent: AgentKind,
  link: AgentLink,
): Promise<boolean> {
  try {
    return await runtime.isLive(agent, link);
  } catch {
    return false;
  }
}

async function deliverDirectMessageToSender(
  runtime: AskAgentRuntime,
  sender: AgentSender,
  workspace: string,
  text: string,
  signal: AbortSignal,
  now: number,
): Promise<boolean> {
  const senderLink = makeAdHocLink(
    sender.kind,
    sender.sessionId,
    workspace,
    `${agentDisplayName(sender.kind)} session`,
    now,
  );
  try {
    return await deliverAgentReply(runtime, sender.kind, senderLink, text, signal);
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
    };
    return runtime.sendLive(target.agent, targetLink, prompt, signal, 'ask', undefined, origin);
  }
  if (!claimHeadlessSession(target.agent, target.sessionId)) {
    throw new Error(
      `${agentDisplayName(target.agent)} session ${target.sessionId} is already answering a Forge ask; try again when it finishes.`,
    );
  }
  try {
    if (options.ideStore) {
      const storeName =
        options.appDataDir ??
        config.agent_bus?.antigravity_ide_store ??
        DEFAULT_ANTIGRAVITY_IDE_STORE;
      const idle = await waitForAntigravityIdeIdle({
        sessionId: target.sessionId,
        storeName,
        logPath: options.logPaths.log,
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
  } finally {
    releaseHeadlessSession(target.agent, target.sessionId);
  }
}

async function recordDirectFailure(options: {
  deps: DirectAskDeps;
  sender: AgentSender;
  target: DirectAskTarget;
  exchangeId: string;
  logPaths: ExchangeLogPaths;
  common: RelayVerdictIdentity;
  error: unknown;
  signal: AbortSignal;
  now: () => number;
}): Promise<void> {
  const { deps, sender, target, exchangeId, logPaths, common, error, signal, now } = options;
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
  await deliverDirectMessageToSender(
    deps.runtime,
    sender,
    deps.workspace,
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
    await retainRecordAndDeliverVerdict({
      root: deps.root,
      logPaths,
      common,
      answer,
      collect: options.collect,
      now,
      deliverLive: () =>
        deliverDirectMessageToSender(
          deps.runtime,
          sender,
          deps.workspace,
          `${label} replied (exchange ${exchangeId}):\n\n${answer}`,
          controller.signal,
          now(),
        ),
    });
  } catch (error) {
    await recordDirectFailure({
      deps,
      sender,
      target,
      exchangeId,
      logPaths,
      common,
      error,
      signal: controller.signal,
      now,
    });
  } finally {
    inFlightDirectAsks.delete(exchangeId);
    releaseAskSlot();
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

function checkDirectAskPreconditions(
  config: ForgeConfig,
  sender: AgentSender,
  target: DirectAskTarget,
  originConversation: string | undefined,
): string | undefined {
  if (config.agent_bus?.enabled !== true) {
    return (
      '"Talk to Forge" is off on this PC, so direct session sends cannot reach a CLI agent. ' +
      'The owner turns it on (Forge setup).'
    );
  }
  if (originConversation) {
    const refusal = unattendedCliRefusal(config, originConversation);
    if (refusal) return refusal;
  }
  if (sender.kind === target.agent && sender.sessionId === target.sessionId) {
    return `Cannot send a message to your own session (${target.agent}:${target.sessionId}); choose another session with forge.sh sessions ${sender.kind}.`;
  }
  return undefined;
}

async function resolveDirectTarget(
  deps: DirectAskDeps,
  config: ForgeConfig,
  sender: AgentSender,
  target: DirectAskTarget,
  now: () => number,
): Promise<
  | { ok: true; targetLink: AgentLink; targetIsLive: boolean; ideStore: boolean }
  | { ok: false; error: string }
> {
  const hit = await (deps.findInStore ?? findInStore)(
    config,
    target.agent,
    target.sessionId,
    deps.workspace,
  );
  if (!hit) {
    return {
      ok: false,
      error: `Session ${target.agent}:${target.sessionId} was not found. Run forge.sh sessions ${sender.kind} to list known sessions.`,
    };
  }
  if (hit.cwd !== undefined && !folderExists(hit.cwd)) {
    return {
      ok: false,
      error: `Session ${target.agent}:${target.sessionId} belongs to folder ${hit.cwd}, which no longer exists on this machine; nothing was sent.`,
    };
  }
  const resolvedCwd = hit.cwd ?? deps.workspace;
  if (!resolvedCwd) {
    return { ok: false, error: 'Direct session sends require an open workspace folder.' };
  }
  const targetLink = makeAdHocLink(target.agent, target.sessionId, resolvedCwd, hit.title, now());
  const targetIsLive = await safeIsLive(deps.runtime, target.agent, targetLink);
  if (
    !targetIsLive &&
    target.agent === 'claude' &&
    deps.runtime.hasLocalTranscript?.('claude', targetLink) === false
  ) {
    return {
      ok: false,
      error: `Session claude:${target.sessionId} is neither live nor has a local transcript on this machine; nothing was sent.`,
    };
  }
  return { ok: true, targetLink, targetIsLive, ideStore: hit.ideStore === true };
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
  try {
    const now = deps.now ?? Date.now;
    const resolved = await resolveDirectTarget(deps, config, sender, target, now);
    if (!resolved.ok) return resolved;
    const exchangeId = randomUUID();
    const logPaths = exchangeLogPaths(deps.root);
    fs.mkdirSync(deps.root, { recursive: true });
    const common: RelayVerdictIdentity = {
      exchangeId,
      workspace: deps.workspace,
      from: sender.kind,
      senderSessionId: sender.sessionId,
      to: target.agent,
      type: 'direct',
    };
    await appendEvent(logPaths, {
      ...common,
      eventId: exchangeId,
      ts: now(),
      state: 'created',
      ...(options.originConversation ? { originConversation: options.originConversation } : {}),
    });
    await appendEvent(logPaths, {
      ...common,
      eventId: `accepted-${exchangeId}`,
      ts: now(),
      state: 'accepted',
    });
    const appDataDir = resolved.ideStore
      ? (config.agent_bus?.antigravity_ide_store ?? DEFAULT_ANTIGRAVITY_IDE_STORE)
      : undefined;
    handedOff = true;
    void completeDirectAsk({
      deps,
      config,
      sender,
      target,
      targetLink: resolved.targetLink,
      targetIsLive: resolved.targetIsLive,
      ideStore: resolved.ideStore,
      ...(appDataDir ? { appDataDir } : {}),
      exchangeId,
      message,
      collect: options.collect === true,
      logPaths,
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
    if (!handedOff) releaseAskSlot();
  }
}
