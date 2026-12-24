import * as vscode from 'vscode';
import { resolveCliExecutable } from '../../cliAgents/resolveCliExecutable';
import { isAntigravityConversationNotFound } from '../../cliAgents/adapters/antigravityStreamProtocol';
import { CliAgentDriver } from '../../cliAgents/CliAgentDriver';
import { codexThreadIsLive } from './codexThreadLiveness';
import {
  readClaudeSessions,
  claudeSessionIsLive,
  claudeTranscriptExists,
  sendPeerMessage,
  type ClaudeSession,
} from '../bus/claudePeer';
import { queueToCodex } from '../bus/codexDelivery';
import {
  BUS_ID_PATTERN,
  busPaths,
  clearExchange,
  ensureBus,
  newBusId,
  replyFile,
  waitForReply,
  withdrawQuestion,
  writeQuestion,
} from '../bus/agentBus';
import { claudeQuestion } from '../bus/busContent';
import { codexMessage } from '../bus/codexDelivery';
import type { ForgeConfig } from '../../config/types';
import type { AgentKind, AgentLink } from './chatAgentLinks';
import type { AskAgentRunResult, AskAgentRuntime } from './askAgentService';
import type { AskAgentOrigin } from './liveSessionDelivery';

export interface AskAgentPanelCommands {
  getCommands(): PromiseLike<string[]>;
  executeCommand(command: string, ...args: unknown[]): PromiseLike<unknown>;
  openExternal(uri: vscode.Uri): Thenable<boolean>;
}

export function makeAskAgentPanelOpener(commands: AskAgentPanelCommands) {
  return async (agent: AgentKind, sessionId: string): Promise<'opened' | 'unavailable'> => {
    if (agent === 'copilot' || agent === 'antigravity') return 'unavailable';
    if (agent === 'claude') {
      if (!(await commands.getCommands()).includes('claude-vscode.editor.open'))
        return 'unavailable';
      await commands.executeCommand(
        'claude-vscode.editor.open',
        sessionId,
        undefined,
        undefined,
        undefined,
        undefined,
        { programmatic: 'honor-preferred-location' },
      );
      return 'opened';
    }
    await commands.openExternal(vscode.Uri.parse(`vscode://openai.chatgpt/local/${sessionId}`));
    return 'opened';
  };
}

function cliFor(config: ForgeConfig, agent: AgentKind): string {
  const bus = config.agent_bus;
  if (!bus) throw new Error('agent_bus is disabled');
  switch (agent) {
    case 'claude':
      return bus.claude_cli;
    case 'codex':
      return bus.codex_cli;
    case 'copilot':
      return bus.copilot_cli;
    case 'antigravity':
      return bus.antigravity_cli;
  }
}

function busConfig(config: ForgeConfig) {
  if (!config.agent_bus?.enabled) throw new Error('agent_bus is disabled');
  return config.agent_bus;
}

function cliName(agent: AgentKind): 'claude' | 'codex' | 'copilot' | 'antigravity' {
  return agent;
}

function toRunResult(result: Awaited<ReturnType<CliAgentDriver['run']>>): AskAgentRunResult {
  return {
    status: result.status,
    finalText: result.finalText,
    ...(result.error ? { error: result.error } : {}),
  };
}

/** The limit for one headless run and the setting that named it, if any. A
 *  caller's `waitLimitMs` wins; else `agent_bus.cli_timeout_ms`; else the
 *  agent_links default. Read per run, so a config edit applies at once. */
function headlessRunLimit(
  config: ForgeConfig,
  waitLimitMs: number | undefined,
): { timeoutMs: number; setting?: string } {
  if (waitLimitMs) return { timeoutMs: waitLimitMs };
  const busLimit = config.agent_bus?.cli_timeout_ms;
  if (busLimit) return { timeoutMs: busLimit, setting: 'agent_bus.cli_timeout_ms' };
  return {
    timeoutMs: config.agent_links.headless_timeout_ms,
    setting: 'agent_links.headless_timeout_ms',
  };
}

/** A headless run the config timeout stopped says which setting to raise. The
 *  driver's own message is unchanged for its other callers; this adds the key
 *  only when the config set the limit (a caller's `waitLimitMs` is not the key). */
function withTimeoutSetting(
  result: AskAgentRunResult,
  setting: string | undefined,
): AskAgentRunResult {
  if (!setting || result.status !== 'timed_out' || !result.error) return result;
  return {
    ...result,
    error: `${result.error.replace(/\.$/u, '')} (${setting}).`,
  };
}

function isGoneMessage(message: string): boolean {
  return /(?:session|thread).{0,60}(?:not found|does not exist|unknown)|no (?:conversation|thread).{0,60}(?:found|exists)/iu.test(
    message,
  );
}

/**
 * Codex refuses a second writer on a thread another process still holds
 * (`thread-store conflict: thread <id> already has an active writer`, then
 * `thread/resume failed … (code -32600)`). The thread exists, so this is not
 * "gone"; matched on Codex's own two phrases only, never on a bare -32600.
 * Resume-only: a run that starts its own session has no thread to conflict with.
 */
function isWriterConflictMessage(message: string): boolean {
  return /thread-store conflict|already has an active writer/iu.test(message);
}

function liveQuestionId(origin: AskAgentOrigin | undefined): string {
  if (origin?.kind === 'agent' && origin.exchangeId && BUS_ID_PATTERN.test(origin.exchangeId)) {
    return origin.exchangeId;
  }
  return newBusId();
}

async function sendToPanelOwnedCodex(
  config: () => ForgeConfig,
  link: AgentLink,
  prompt: string,
  signal: AbortSignal,
  waitMs: number,
  origin: AskAgentOrigin | undefined,
  onAccepted?: () => void,
): Promise<AskAgentRunResult> {
  const paths = busPaths();
  ensureBus(paths);
  const id = liveQuestionId(origin);
  writeQuestion(paths, id, link.title, prompt);
  try {
    const message = codexMessage(replyFile(paths, id), id, link.title, prompt);
    await queueToCodex(busConfig(config()).codex_cli, link.sessionId, message, signal);
    onAccepted?.();
    const reply = await waitForReply(paths, id, waitMs, signal);
    if (reply !== undefined) {
      clearExchange(paths, id);
      return { status: 'completed', finalText: reply };
    }
    withdrawQuestion(paths, id);
    return signal.aborted
      ? { status: 'cancelled', finalText: '', mayStillBeWorking: true }
      : {
          status: 'timed_out',
          finalText: '',
          error: `The linked Codex thread ${link.sessionId} did not reply before the wait limit (exchange ${id}).`,
        };
  } catch (error) {
    withdrawQuestion(paths, id);
    const detail = String(error);
    return {
      status: 'failed',
      finalText: '',
      error: detail,
      ...(isGoneMessage(detail) ? { sessionGone: true } : {}),
    };
  }
}

async function queueCodexReply(
  config: () => ForgeConfig,
  link: AgentLink,
  prompt: string,
  signal: AbortSignal,
): Promise<AskAgentRunResult> {
  await queueToCodex(busConfig(config()).codex_cli, link.sessionId, prompt, signal);
  return { status: 'completed', finalText: '' };
}

/**
 * Ask one live Claude session, through the bus rather than the panel: the
 * question is written before delivery so a send that never reaches the session
 * can still be withdrawn, and the reply is read from the file the session
 * writes back. `withdrawQuestion` runs on every exit — timeout, abort and
 * error — so an interrupted ask leaves no question for a later reply to land
 * on, and `clearExchange` runs only once a reply has been read.
 */
async function sendToLiveClaudeSession(
  session: ClaudeSession,
  link: AgentLink,
  prompt: string,
  signal: AbortSignal,
  waitMs: number,
  origin: AskAgentOrigin | undefined,
  onAccepted?: () => void,
): Promise<AskAgentRunResult> {
  const paths = busPaths();
  ensureBus(paths);
  const id = liveQuestionId(origin);
  writeQuestion(paths, id, link.title, prompt);
  try {
    await sendPeerMessage(
      session,
      'Forge',
      claudeQuestion(paths.script, id, link.title, prompt, origin),
    );
    onAccepted?.();
    const reply = await waitForReply(paths, id, waitMs, signal);
    if (reply !== undefined) {
      clearExchange(paths, id);
      return { status: 'completed', finalText: reply };
    }
    withdrawQuestion(paths, id);
    return signal.aborted
      ? { status: 'cancelled', finalText: '', mayStillBeWorking: true }
      : {
          status: 'timed_out',
          finalText: '',
          error: `The linked Claude session ${session.sessionId} did not reply before the wait limit (exchange ${id}).`,
        };
  } catch (error) {
    withdrawQuestion(paths, id);
    return { status: 'failed', finalText: '', error: String(error) };
  }
}

/** The model to run one headless ask on: the caller's explicit pick, else the
 *  configured default for that agent. Claude takes none here. */
function headlessModel(
  config: ForgeConfig,
  agent: AgentKind,
  selectedModel: string | undefined,
): string | undefined {
  if (selectedModel) return selectedModel;
  switch (agent) {
    case 'codex':
      return config.agent_bus?.codex_model;
    case 'copilot':
      return busConfig(config).copilot_model;
    case 'antigravity':
      return config.agent_bus?.antigravity_model;
    default:
      return undefined;
  }
}

/** Effort for one headless ask: the caller's, else Antigravity's configured
 *  default; no other CLI is handed an effort. */
function headlessEffort(
  config: ForgeConfig,
  agent: AgentKind,
  effort: string | undefined,
): string | undefined {
  return effort ?? (agent === 'antigravity' ? config.agent_bus?.antigravity_effort : undefined);
}

/** Which session the CLI runs on: an id Forge pre-created, nothing at all when
 *  the caller asked for a new session (`startNew`, which wins over the link —
 *  the CLI names the session and reports it back), or the linked session to
 *  resume. A non-UUID handed to `codex exec resume` is read as a thread NAME,
 *  so a placeholder link must never reach it. */
function headlessSessionArgs(
  createSessionId: string | undefined,
  startNew: boolean | undefined,
  link: AgentLink,
): { createSessionId: string } | Record<string, never> | { sessionId: string } {
  if (createSessionId) return { createSessionId };
  if (startNew) return {};
  return { sessionId: link.sessionId };
}

/** Turn a failed headless run into what the caller can act on: a session that
 *  no longer exists (`sessionGone`, whichever agent ran it), or a Codex thread
 *  another process still holds (`sessionLocked`, a resume only — a run that
 *  starts its own session has no thread to conflict with). A gone session
 *  outranks a writer conflict, as it did inline. */
function withFailureFlags(
  mapped: AskAgentRunResult,
  agent: AgentKind,
  createSessionId: string | undefined,
  startNew: boolean | undefined,
): AskAgentRunResult {
  if (mapped.status !== 'failed') return mapped;
  const isResume = !createSessionId && !startNew;
  if (
    isGoneMessage(mapped.error ?? '') ||
    (agent === 'antigravity' && isResume && isAntigravityConversationNotFound(mapped.error ?? ''))
  )
    return { ...mapped, sessionGone: true };
  if (agent === 'codex' && isResume && isWriterConflictMessage(mapped.error ?? ''))
    return { ...mapped, sessionLocked: true };
  return mapped;
}

/** Is this machine running the Codex thread a link names? The configured Codex
 *  CLI is handed to the probe only when one is set; otherwise it finds `codex`
 *  on PATH. `busConfig` still throws when the bus is disabled, as it did inline. */
async function codexLinkIsLive(getConfig: () => ForgeConfig, link: AgentLink): Promise<boolean> {
  const codexCli = busConfig(getConfig()).codex_cli;
  return codexThreadIsLive(link.sessionId, {
    ...(codexCli ? { codexCli } : {}),
    cwd: link.cwd,
    timeoutMs: getConfig().agent_links.codex_liveness_timeout_ms,
  });
}

/** The live-session registry entry for a linked Claude session, or `undefined`
 *  for any other agent: only Claude keeps a per-machine registry to look in. */
function findLiveClaudeSession(agent: AgentKind, link: AgentLink): ClaudeSession | undefined {
  return agent === 'claude'
    ? readClaudeSessions().find((item) => item.sessionId === link.sessionId)
    : undefined;
}

function createSendLiveHandler(
  getConfig: () => ForgeConfig,
  liveWaitMs: number,
): AskAgentRuntime['sendLive'] {
  return async (agent, link, prompt, signal, purpose = 'ask', onAccepted, origin) => {
    const effectiveWaitMs =
      origin?.kind === 'agent' ? getConfig().agent_links.headless_timeout_ms : liveWaitMs;
    if (agent === 'codex') {
      if (purpose === 'reply') return queueCodexReply(getConfig, link, prompt, signal);
      return sendToPanelOwnedCodex(
        getConfig,
        link,
        prompt,
        signal,
        effectiveWaitMs,
        origin,
        onAccepted,
      );
    }
    const session = findLiveClaudeSession(agent, link);
    if (!session)
      return {
        status: 'failed',
        finalText: '',
        error: 'The linked live session disappeared before delivery.',
      };
    if (purpose === 'reply') {
      await sendPeerMessage(session, 'Forge', prompt);
      return { status: 'completed', finalText: '' };
    }
    return sendToLiveClaudeSession(
      session,
      link,
      prompt,
      signal,
      effectiveWaitMs,
      origin,
      onAccepted,
    );
  };
}

export function makeAskAgentRuntime(options: {
  getConfig: () => ForgeConfig;
  driver?: CliAgentDriver;
  panelCommands?: AskAgentPanelCommands;
  /**
   * How long one ask may run, live or headless. Unset: a live session gets
   * 20 minutes and a headless run `agent_links.headless_timeout_ms`, read at
   * the start of each run.
   */
  waitLimitMs?: number;
}): AskAgentRuntime {
  const driver = options.driver ?? new CliAgentDriver();
  const liveWaitMs = options.waitLimitMs ?? 20 * 60_000;
  const open = makeAskAgentPanelOpener(
    options.panelCommands ?? {
      getCommands: () => vscode.commands.getCommands(true),
      executeCommand: (command, ...args) => vscode.commands.executeCommand(command, ...args),
      openExternal: (uri) => vscode.env.openExternal(uri),
    },
  );
  return {
    openPanel: open,
    isLive: async (agent, link) => {
      if (agent === 'claude') return claudeSessionIsLive(link.sessionId);
      if (agent === 'codex') return codexLinkIsLive(options.getConfig, link);
      return false;
    },
    hasLocalTranscript: (agent, link) =>
      // Only Claude keeps a transcript Forge can look for. Codex threads and
      // Copilot chats are not read from a per-machine folder here, so the
      // honest answer for them is "unknown, assume present": never absent.
      agent === 'claude' ? claudeTranscriptExists(link.sessionId) : true,
    sendLive: createSendLiveHandler(options.getConfig, liveWaitMs),
    runHeadless: async ({
      agent,
      link,
      prompt,
      createSessionId,
      startNew,
      model: selectedModel,
      effort,
      appDataDir,
      sessionTitle,
      signal,
      onAccepted,
      onSessionId,
    }) => {
      try {
        const config = options.getConfig();
        const limit = headlessRunLimit(config, options.waitLimitMs);
        const executable = await resolveCliExecutable(cliFor(config, agent), cliName(agent));
        signal.throwIfAborted();
        const model = headlessModel(config, agent, selectedModel);
        const resolvedEffort = headlessEffort(config, agent, effort);
        const sessionArgs = headlessSessionArgs(createSessionId, startNew, link);
        const result = await driver.run({
          cliName: cliName(agent),
          executable,
          task: prompt,
          cwd: link.cwd,
          ...sessionArgs,
          sessionTitle,
          signal,
          ...(onAccepted ? { onSpawned: onAccepted } : {}),
          onSessionId,
          ...(model ? { model } : {}),
          ...(resolvedEffort ? { effort: resolvedEffort } : {}),
          ...(appDataDir ? { appDataDir } : {}),
          timeoutMs: limit.timeoutMs,
        });
        return withFailureFlags(
          withTimeoutSetting(toRunResult(result), limit.setting),
          agent,
          createSessionId,
          startNew,
        );
      } catch (error) {
        return { status: 'failed', finalText: '', error: String(error) };
      }
    },
  };
}
