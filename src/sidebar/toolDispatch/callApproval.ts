/**
 * How a call gets its owner's verdict.
 *
 * Split out of `ToolDispatch`. A direct call and a handler-side redirect share
 * one route — metadata, chat rules, then the approval queue — so the two cannot
 * answer differently for the same call. `toolCallPreflight.ts` decides whether a
 * call may run at all; this file decides who has to say yes.
 */

import { describeDelete } from '../approval/deletePreview';
import { approvalCallOptions } from '../approval/approvalCallOptions';
import { ToolApprovalRefusal } from '../../tools/toolContract';
import { toolApprovalResult } from '../approval/toolApprovalOutcome';
import { evaluateToolApproval, readToolApprovalMetadata } from '../approval/toolApprovalEvaluation';
import type { ChatRuleApproval } from '../approval/chatRuleApproval';
import type { ApprovalGrantRecord, ToolApprovalOutcome } from '../approval/toolApprovalOutcome';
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

/** Chat rules first: a rule that already covers this call answers it before a
 *  card opens. Only a call the exit gates want a card for reaches the queue. */
export async function requestCallApproval(
  route: CallApprovalRoute,
  tc: ToolCall,
  args: Record<string, unknown>,
  evaluation: ReturnType<typeof evaluateToolApproval>,
  context: ToolDispatchRoundContext,
  grant: ApprovalGrantRecord,
): Promise<ToolApprovalOutcome> {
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
  if (!exitVerdict.card || chatRule?.kind === 'answered') return 'approved';
  const raw = JSON.stringify(args, null, 2);
  const fallbackDetail = raw.length > 300 ? raw.slice(0, 300) + '\n…' : raw;
  const detail =
    approvalMetadata?.detail ??
    (tc.function.name === 'delete_file' ? await describeDelete(args) : fallbackDetail);
  const callOptions = approvalCallOptions(
    approvalMetadata,
    exitVerdict,
    chatRule,
    exitInput.reachesOut,
  );
  callOptions.grant = grant;
  return route.requestApproval(
    tc.function.name,
    detail,
    isDangerous,
    context.convId,
    context.signal,
    callOptions,
  );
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
  const outcome = await requestCallApproval(route, tc, redirectArgs, evaluation, context, grant);
  if (outcome !== 'approved') {
    throw new ToolApprovalRefusal(
      `${toolApprovalResult(tc.function.name, outcome)} Redirect host: ${new URL(url).hostname}.`,
    );
  }
}
