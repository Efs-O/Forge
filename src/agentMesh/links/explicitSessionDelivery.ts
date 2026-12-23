import * as fs from 'fs';
import * as path from 'path';
import { findInStore } from './agentTargets';
import type { ForgeConfig } from '../../config/types';
import { runAntigravityIdeAsk } from './antigravityIdeAsk';
import type { AskAgentRequest } from './askAgentRequest';
import { structuredAskResult, type AskAgentResult } from './askAgentResult';
import type { AskAgentContext, AskAgentServiceOptions } from './askAgentService';
import { agentDisplayName, type AgentKind, type AgentLink } from './chatAgentLinks';
import { findSession, forgetSession, recordSession } from './chatAgentSessions';
import type { AskAgentRunResult } from './liveSessionDelivery';

export type FindInStore = (
  config: ForgeConfig,
  agent: AgentKind,
  sessionId: string,
  cwd: string,
  signal?: AbortSignal,
) => Promise<{ sessionId: string; cwd?: string; title: string } | undefined>;

export interface ExplicitSessionInput {
  request: AskAgentRequest;
  sessionId: string;
  context: AskAgentContext;
  options: AskAgentServiceOptions;
  discoveredTarget?: { title: string; cwd: string };
}

function sameFolder(a: string, b: string): boolean {
  const ra = path.resolve(a);
  const rb = path.resolve(b);
  return process.platform === 'win32' ? ra.toLowerCase() === rb.toLowerCase() : ra === rb;
}

function folderExists(folder: string): boolean {
  try {
    return fs.statSync(folder).isDirectory();
  } catch {
    return false;
  }
}

/**
 * Decide a session whose recorded folder is not this chat's workspace.
 *
 * Antigravity, Claude and Codex resume in the session's own recorded folder,
 * so a mismatch runs there instead of being refused: agy's store is selected
 * by `--app_data_dir` and its `session/list` takes no folder filter; Claude
 * Code keeps transcripts under `~/.claude/projects/<folder slug>/`, its
 * transcript check scans every project folder regardless of cwd, and the
 * headless run spawns in the recorded folder; and `codex exec resume <uuid>`
 * returns the id with no cwd filter — that filter applies to `--last` and
 * thread-name lookups only (codex-cli 0.166.0, verified by a live resume from
 * another cwd). Copilot keeps the same-folder rule: nothing shows its
 * `--resume` store is folder-scoped or global, so the refusal stays the safe
 * answer. A recorded folder that no longer exists is refused for the other
 * three too — there is nowhere to spawn.
 */
function resolveFolderMismatch(
  agent: AgentKind,
  sessionId: string,
  subject: string,
  title: string,
  folder: string,
  workspaceRoot: string,
): { ok: true } | { ok: false; result: AskAgentResult } {
  if (agent !== 'antigravity' && agent !== 'claude' && agent !== 'codex')
    return {
      ok: false,
      result: refusedResult(
        agent,
        subject,
        title,
        `session ${sessionId} belongs to folder ${folder}, not ${workspaceRoot}; nothing was sent. ` +
          'Call list_agent_targets for the sessions of this folder, or ask without session_id for a new one.',
      ),
    };
  if (!folderExists(folder))
    return {
      ok: false,
      result: refusedResult(
        agent,
        subject,
        title,
        `session ${sessionId} belongs to folder ${folder}, which no longer exists on this machine; nothing was sent. Call list_agent_targets, or ask without session_id for a new session.`,
      ),
    };
  return { ok: true };
}

function buildExplicitPrompt(
  request: AskAgentRequest,
  context: AskAgentContext,
  subject: string,
): string {
  const source = request.origin?.kind === 'owner' ? 'Owner message via Telegram' : 'Forge ask';
  return (
    `[${source} from chat "${context.conversation.title}" · ${context.conversation.id}]\n` +
    `Subject: ${subject}\n\n${request.message.trim()}\n\nReturn a concise answer for the Forge chat.`
  );
}

function refusedResult(
  agent: AgentKind,
  subject: string,
  title: string,
  error: string,
): AskAgentResult {
  return structuredAskResult(
    agent,
    subject,
    title,
    { status: 'failed', finalText: '', error },
    false,
  );
}

async function resolveExplicitTarget(
  input: ExplicitSessionInput,
  subject: string,
): Promise<
  | { ok: true; cwd: string; title: string; ideStore: boolean; createdAt?: number }
  | { ok: false; result: AskAgentResult }
> {
  const { request, sessionId, context, options, discoveredTarget } = input;
  const recorded = findSession(context.conversation, request.agent, sessionId);
  if (recorded) {
    if (!sameFolder(recorded.cwd, context.workspaceRoot)) {
      const folder = resolveFolderMismatch(
        request.agent,
        sessionId,
        subject,
        recorded.title,
        recorded.cwd,
        context.workspaceRoot,
      );
      if (!folder.ok) return { ok: false, result: folder.result };
    }
    return {
      ok: true,
      cwd: recorded.cwd,
      title: recorded.title,
      ideStore: recorded.ideStore === true,
      createdAt: recorded.createdAt,
    };
  }
  if (discoveredTarget) {
    if (!sameFolder(discoveredTarget.cwd, context.workspaceRoot)) {
      const folder = resolveFolderMismatch(
        request.agent,
        sessionId,
        subject,
        discoveredTarget.title,
        discoveredTarget.cwd,
        context.workspaceRoot,
      );
      if (!folder.ok) return { ok: false, result: folder.result };
    }
    return { ok: true, cwd: discoveredTarget.cwd, title: discoveredTarget.title, ideStore: false };
  }
  if (request.agent === 'copilot') {
    return {
      ok: false,
      result: refusedResult(
        request.agent,
        subject,
        sessionId,
        `session ${sessionId} is not in this chat's sessions or ${request.agent}'s store for this folder; nothing was sent. Call list_agent_targets, or ask without session_id for a new session.`,
      ),
    };
  }
  const found = await (options.findInStore ?? findInStore)(
    options.getConfig(),
    request.agent,
    sessionId,
    context.workspaceRoot,
    context.signal,
  );
  if (!found) {
    return {
      ok: false,
      result: refusedResult(
        request.agent,
        subject,
        sessionId,
        `session ${sessionId} is not in this chat's sessions or ${request.agent}'s store for this folder; nothing was sent. Call list_agent_targets, or ask without session_id for a new session.`,
      ),
    };
  }
  if (found.cwd && !sameFolder(found.cwd, context.workspaceRoot)) {
    const folder = resolveFolderMismatch(
      request.agent,
      sessionId,
      subject,
      found.title,
      found.cwd,
      context.workspaceRoot,
    );
    if (!folder.ok) return { ok: false, result: folder.result };
  }
  return {
    ok: true,
    cwd: found.cwd ?? context.workspaceRoot,
    title: found.title,
    ideStore: false,
  };
}

async function executeExplicitRun(
  input: ExplicitSessionInput,
  targetLink: AgentLink,
  prompt: string,
  subject: string,
  resolvedTitle: string,
  accepted: () => void,
): Promise<
  { ok: true; live: boolean; run: AskAgentRunResult } | { ok: false; refusal: AskAgentResult }
> {
  const { request, sessionId, context, options } = input;
  const live = await options.runtime.isLive(request.agent, targetLink);
  if (live) {
    context.signal.throwIfAborted();
    const run = await options.runtime.sendLive(
      request.agent,
      targetLink,
      prompt,
      context.signal,
      'ask',
      accepted,
      ...(request.origin ? [request.origin] : []),
    );
    return { ok: true, live: true, run };
  }
  if (
    request.agent === 'claude' &&
    options.runtime.hasLocalTranscript?.('claude', targetLink) === false
  ) {
    return {
      ok: false,
      refusal: refusedResult(
        request.agent,
        subject,
        resolvedTitle,
        `session ${sessionId} has no local transcript on this machine; nothing was sent.`,
      ),
    };
  }
  const run = await options.runtime.runHeadless({
    agent: request.agent,
    link: targetLink,
    prompt,
    sessionTitle: resolvedTitle,
    signal: context.signal,
    onAccepted: accepted,
    onSessionId: (reportedId) => {
      if (reportedId !== sessionId) {
        throw new Error(
          `${agentDisplayName(request.agent)} resume returned a different session id; nothing was changed.`,
        );
      }
    },
  });
  return { ok: true, live: false, run };
}

/** Deliver an ask to an explicit session (`session_id` or `existing_session` `target_id`). */
export async function deliverExplicitSession(input: ExplicitSessionInput): Promise<AskAgentResult> {
  const { request, sessionId, context, options } = input;
  context.signal.throwIfAborted();
  const subject = request.subject?.trim() || 'Selected agent task';
  const resolved = await resolveExplicitTarget(input, subject);
  if (!resolved.ok) return resolved.result;

  const now = Date.now();
  const targetLink: AgentLink = {
    kind: request.agent,
    sessionId,
    cwd: resolved.cwd,
    title: resolved.title,
    origin: 'user-set',
    linkedAt: resolved.createdAt ?? now,
    lastUsedAt: now,
  };
  const prompt = buildExplicitPrompt(request, context, subject);
  const accepted = (): void => context.onAccepted?.(targetLink);

  if (resolved.ideStore) {
    return runAntigravityIdeAsk({
      request,
      context,
      options,
      linked: targetLink,
      title: subject,
      prompt,
      markAccepted: accepted,
    });
  }

  const executed = await executeExplicitRun(
    input,
    targetLink,
    prompt,
    subject,
    resolved.title,
    accepted,
  );
  if (!executed.ok) return executed.refusal;
  const { run } = executed;

  if (run.sessionGone) {
    forgetSession(context.conversation, request.agent, sessionId);
    context.persistConversation();
    return refusedResult(
      request.agent,
      subject,
      resolved.title,
      `session ${sessionId} no longer exists in ${request.agent}'s store; nothing was sent.`,
    );
  }
  if (run.sessionLocked) {
    return refusedResult(
      request.agent,
      subject,
      resolved.title,
      `${agentDisplayName(request.agent)} session ${sessionId} is open in another Codex window (for example the VS Code Codex panel) and could not be resumed; nothing was sent.`,
    );
  }

  const recordTitle =
    request.subject?.trim() || request.message.trim().slice(0, 80) || resolved.title;
  recordSession(context.conversation, {
    agent: request.agent,
    sessionId,
    cwd: resolved.cwd,
    title: recordTitle,
    origin: 'existing_session',
    createdAt: resolved.createdAt ?? now,
    lastUsedAt: now,
  });
  context.persistConversation();

  // A session resumed in its own folder works outside this chat's workspace,
  // and the checkpoint above captures only the workspace: say where it runs and
  // that its edits there have no Undo entry.
  const crossFolder = sameFolder(resolved.cwd, context.workspaceRoot)
    ? ''
    : ` It works in its own folder ${resolved.cwd}, not the workspace of this chat; ` +
      'edits there are outside the rollback coverage of this ask.\n';
  return structuredAskResult(
    request.agent,
    subject,
    resolved.title,
    run,
    executed.live,
    `Selected ${request.agent} session <${sessionId}>.\n${crossFolder}`,
  );
}
