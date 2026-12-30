/**
 * How a call gets its owner's verdict.
 *
 * Split out of `ToolDispatch`. A direct call and a handler-side redirect share
 * one route — metadata, chat rules, then the approval queue — so the two cannot
 * answer differently for the same call. `toolCallPreflight.ts` decides whether a
 * call may run at all; this file decides who has to say yes.
 */

import * as fs from 'fs';
import { describeDelete } from '../approval/deletePreview';
import { resolveWorkspacePath } from '../../util/WorkspacePaths';
import { toolErrorText } from '../../tools/toolErrorText';
import { approvalCallOptions } from '../approval/approvalCallOptions';
import { ToolApprovalRefusal } from '../../tools/toolContract';
import {
  toolApprovalResult,
  type ApprovalGrantRecord,
  type ToolApprovalOutcome,
  type UngrantedApprovalOutcome,
} from '../approval/toolApprovalOutcome';
import {
  evaluateToolApproval,
  readToolApprovalMetadata,
  type CachedToolApproval,
} from '../approval/toolApprovalEvaluation';
import type { ChatRuleApproval } from '../approval/chatRuleApproval';
import type { RegisteredTool, ToolRegistry } from '../../tools/ToolRegistry';
import type { ToolCall } from '../../llm/types';
import type { ToolDispatchRoundContext } from './toolDispatchTypes';
import type { ToolDispatchDeps } from './ToolDispatch';

/** The routes this approval needs: the registry the metadata comes from, the
 *  chat rules, and the queue that asks the owner. */
export interface CallApprovalRoute {
  toolRegistry: ToolRegistry;
  requestApproval: ToolDispatchDeps['requestApproval'];
  chatRuleApproval?: ChatRuleApproval | undefined;
}

interface CallApprovalResult {
  outcome: ToolApprovalOutcome;
  allowOutsidePaths: boolean;
}

async function outsideWorkspaceCardDetail(
  toolName: string,
  outsidePaths: readonly string[],
  args: Record<string, unknown>,
): Promise<string> {
  const joined = outsidePaths.join(', ');
  if (toolName === 'delete_file') {
    return `Delete outside the workspace: ${joined}\n${await describeDelete(args)}`;
  }
  if (toolName === 'move_file') return `Move outside the workspace: ${joined}`;
  if (toolName === 'write_file') {
    const verb = outsidePaths.every((p) => !fs.existsSync(p)) ? 'Create' : 'Edit';
    return `${verb} outside the workspace: ${joined}`;
  }
  return `Edit outside the workspace: ${joined}`;
}

export async function approveToolCall(
  route: CallApprovalRoute,
  tc: ToolCall,
  args: Record<string, unknown>,
  reg: RegisteredTool,
  context: ToolDispatchRoundContext,
  cachedApproval: CachedToolApproval | undefined,
  grant: ApprovalGrantRecord,
): Promise<{
  evaluation: ReturnType<typeof evaluateToolApproval>;
  outcome: ToolApprovalOutcome;
  allowOutsidePaths: boolean;
}> {
  const approvalCache =
    cachedApproval ??
    (await readToolApprovalMetadata(reg, args, context.convId, route.toolRegistry.exfilTaint));
  const evaluation = evaluateToolApproval(
    tc,
    reg,
    args,
    context,
    approvalCache,
    route.toolRegistry,
  );
  const { outcome, allowOutsidePaths } = await requestCallApproval(
    route,
    tc,
    args,
    evaluation,
    context,
    grant,
  );
  return { evaluation, outcome, allowOutsidePaths };
}

export function approvalDeniedResult(
  route: CallApprovalRoute,
  toolName: string,
  outcome: UngrantedApprovalOutcome,
  evaluation: ReturnType<typeof evaluateToolApproval>,
  args: Record<string, unknown>,
): string {
  if (outcome === 'declined') {
    const outside = outsideWorkspaceDeclineResult(route, toolName, evaluation, args);
    if (outside !== undefined) return outside;
  }
  return toolApprovalResult(toolName, outcome, evaluation.declineAlternative);
}

function outsideWorkspaceDeclineResult(
  route: CallApprovalRoute,
  toolName: string,
  evaluation: ReturnType<typeof evaluateToolApproval>,
  args: Record<string, unknown>,
): string | undefined {
  if (
    evaluation.outsideMutationPaths.length === 0 ||
    evaluation.isDangerous ||
    evaluation.exitInput.toolGate ||
    evaluation.exitVerdict.gateKind === 'taintGate'
  ) {
    return undefined;
  }
  const extraRoots = route.chatRuleApproval?.extraFileRoots?.() ?? [];
  for (const outsidePath of evaluation.outsideMutationPaths) {
    try {
      resolveWorkspacePath(outsidePath, { mustBeInsideWorkspace: true, extraRoots });
    } catch (err) {
      return toolErrorText(toolName, err, args);
    }
  }
  return undefined;
}

/** Chat rules first: a rule that already covers this call answers it before a
 *  card opens. Only a call the exit gates want a card for reaches the queue. */
async function requestCallApproval(
  route: CallApprovalRoute,
  tc: ToolCall,
  args: Record<string, unknown>,
  evaluation: ReturnType<typeof evaluateToolApproval>,
  context: ToolDispatchRoundContext,
  grant: ApprovalGrantRecord,
): Promise<CallApprovalResult> {
  const { approvalMetadata, isDangerous, exitInput, exitVerdict } = evaluation;
  const chatRule =
    exitVerdict.card && context.convId !== undefined
      ? route.chatRuleApproval?.decide({
          ...exitInput,
          args,
          approvalMetadata,
          exitVerdict,
          mutationPaths: evaluation.mutationPaths,
          outsideMutationPaths: evaluation.outsideMutationPaths,
          conversationId: context.convId,
          conversation: context.modelContext?.conversation,
        })
      : undefined;
  if (chatRule?.kind === 'unattended-outside-refusal' || !exitVerdict.card) {
    return { outcome: 'approved', allowOutsidePaths: false };
  }
  if (chatRule?.kind === 'answered') {
    return { outcome: 'approved', allowOutsidePaths: true };
  }
  const raw = JSON.stringify(args, null, 2);
  const fallbackDetail = raw.length > 300 ? raw.slice(0, 300) + '\n…' : raw;
  const detail =
    approvalMetadata?.detail ??
    (evaluation.outsideMutationPaths.length > 0
      ? await outsideWorkspaceCardDetail(tc.function.name, evaluation.outsideMutationPaths, args)
      : tc.function.name === 'delete_file'
        ? await describeDelete(args)
        : fallbackDetail);
  const callOptions = approvalCallOptions(
    approvalMetadata,
    exitVerdict,
    chatRule,
    exitInput.reachesOut,
  );
  callOptions.grant = grant;
  // A shell card is the one card whose subject is a command the owner may want
  // elsewhere. The argument is what carries it: the detail below is formatted,
  // clipped and may carry a prefix, so copying it back would copy the wrong text.
  if (tc.function.name === 'shell') {
    const command = args.command;
    if (typeof command === 'string') callOptions.command = command;
  }
  const outcome = await route.requestApproval(
    tc.function.name,
    detail,
    isDangerous,
    context.convId,
    context.signal,
    callOptions,
  );
  return { outcome, allowOutsidePaths: outcome === 'approved' };
}

/** A handler-side redirect is approved on the URL it actually reaches, through
 *  the same metadata, chat rules and queue as the direct call. */
export async function requestFetchRedirectApproval(
  route: CallApprovalRoute,
  url: string,
  tc: ToolCall,
  args: Record<string, unknown>,
  reg: RegisteredTool,
  context: ToolDispatchRoundContext,
  grant: ApprovalGrantRecord,
): Promise<void> {
  const redirectArgs = { ...args, url };
  const cached = await readToolApprovalMetadata(
    reg,
    redirectArgs,
    context.convId,
    route.toolRegistry.exfilTaint,
  );
  const evaluation = evaluateToolApproval(
    tc,
    reg,
    redirectArgs,
    context,
    cached,
    route.toolRegistry,
  );
  const metadata = evaluation.approvalMetadata;
  if (!metadata) throw new Error('web_fetch redirect approval metadata is missing.');
  if (metadata.cardTextOnly) return;
  const { outcome } = await requestCallApproval(
    route,
    tc,
    redirectArgs,
    evaluation,
    context,
    grant,
  );
  if (outcome !== 'approved') {
    throw new ToolApprovalRefusal(
      `${toolApprovalResult(tc.function.name, outcome)} Redirect host: ${new URL(url).hostname}.`,
    );
  }
}
