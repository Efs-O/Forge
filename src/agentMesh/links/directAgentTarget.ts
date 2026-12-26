/**
 * Target validation, pre-202 claiming, and sender folder resolution for direct
 * session-to-session messaging (`directAgentAsk.ts`).
 */
import * as fs from 'fs';
import type { ForgeConfig } from '../../config/types';
import { unattendedCliRefusal } from '../../jobs/cliAgentGate';
import { describeError } from '../../util/describeError';
import { getLogger } from '../../util/logger';
import { exchangeLogPaths, type ExchangeLogPaths } from '../state/exchangeLog';
import { findInStore } from './agentTargetStores';
import { checkAntigravityIdeNotWaiting, type IdeIdleProbe } from './antigravityIdeIdleCheck';
import {
  agentDisplayName,
  type AgentKind,
  type AgentLink,
  type AgentSender,
} from './chatAgentLinks';
import type { FindInStore } from './explicitSessionDelivery';
import { claimHeadlessSession, releaseHeadlessSession } from './headlessSessionGuard';
import type { AskAgentRuntime } from './liveSessionDelivery';

const log = getLogger();

/** Who a direct ask is from: an agent session, or the Forge chat whose answer
 *  wakes its asker (`senderWake.ts`; `sessionId` is the chat id, wake only:
 *  its answer stays retained, as there is no session to write it back to). */
export type DirectAskSender = AgentSender | { kind: 'forge'; sessionId: string };

export interface DirectAskTarget {
  agent: AgentKind;
  sessionId: string;
}

/** What resolving and checking a direct target needs from the window. */
export interface DirectAskEnvironment {
  root: string;
  workspace: string;
  runtime: AskAgentRuntime;
  findInStore?: FindInStore;
  ideIdleDeps?: IdeIdleProbe;
}

function folderExists(folder: string): boolean {
  try {
    return fs.statSync(folder).isDirectory();
  } catch {
    return false;
  }
}

export function makeAdHocLink(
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

export async function resolveSenderCwd(
  deps: Pick<DirectAskEnvironment, 'workspace' | 'findInStore'>,
  config: ForgeConfig,
  sender: AgentSender,
): Promise<string> {
  if (sender.kind !== 'codex') return deps.workspace;
  try {
    const hit = await (deps.findInStore ?? findInStore)(
      config,
      sender.kind,
      sender.sessionId,
      deps.workspace,
    );
    if (hit?.cwd) return hit.cwd;
  } catch (error) {
    log.warn(
      `[directAgentAsk] sender folder lookup failed for ${sender.kind}:${sender.sessionId}: ${describeError(error)}`,
    );
  }
  return deps.workspace;
}

export function checkDirectAskPreconditions(
  config: ForgeConfig,
  sender: DirectAskSender,
  target: DirectAskTarget,
  originConversation: string | undefined,
  noFurtherWake: boolean,
): string | undefined {
  if (sender.kind === 'forge' && !noFurtherWake) {
    return 'A Forge chat can only be the sender of a wake; nothing was sent.';
  }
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
  deps: DirectAskEnvironment,
  config: ForgeConfig,
  sender: DirectAskSender,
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
  let targetIsLive: boolean;
  try {
    targetIsLive = await deps.runtime.isLive(target.agent, targetLink);
  } catch (error) {
    return {
      ok: false,
      error: `Could not check whether ${target.agent}:${target.sessionId} is live: ${describeError(error)}; nothing was sent.`,
    };
  }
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

export async function prepareDirectStart(
  deps: DirectAskEnvironment,
  config: ForgeConfig,
  sender: DirectAskSender,
  target: DirectAskTarget,
  now: () => number,
): Promise<
  | {
      ok: true;
      targetLink: AgentLink;
      targetIsLive: boolean;
      ideStore: boolean;
      headlessClaimed: boolean;
      logPaths: ExchangeLogPaths;
    }
  | { ok: false; error: string; headlessClaimed: boolean; retryable?: true }
> {
  const resolved = await resolveDirectTarget(deps, config, sender, target, now);
  if (!resolved.ok) return { ...resolved, headlessClaimed: false };
  const logPaths = exchangeLogPaths(deps.root);
  let headlessClaimed = false;
  if (!resolved.targetIsLive) {
    if (!claimHeadlessSession(target.agent, target.sessionId, { busRoot: deps.root })) {
      return {
        ok: false,
        headlessClaimed: false,
        retryable: true,
        error: `${agentDisplayName(target.agent)} session ${target.sessionId} is already answering a Forge ask; try again when it finishes.`,
      };
    }
    headlessClaimed = true;
    if (resolved.ideStore) {
      try {
        const waiting = checkAntigravityIdeNotWaiting({
          sessionId: target.sessionId,
          logPath: logPaths.log,
          now: (deps.ideIdleDeps?.now ?? now)(),
          maxAgeMs: config.agent_links.headless_timeout_ms,
        });
        if (!waiting.ok) return { ...waiting, headlessClaimed };
      } catch (error) {
        releaseHeadlessSession(target.agent, target.sessionId);
        return {
          ok: false,
          headlessClaimed: false,
          error: `Could not check Antigravity IDE state for ${target.sessionId}: ${describeError(error)}; nothing was sent.`,
        };
      }
    }
  }
  return { ...resolved, headlessClaimed, logPaths };
}
