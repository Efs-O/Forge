/** Resolve the two standing pre-card answers; the approval queue remains the card-state owner.
 * Unattended runs refuse disallowed keyed calls, taint, and dangerous calls; other calls pass.
 * Clanker answers its own chat except owner-only stops: destructive shell, guard files,
 * and secret-read followed by egress. Redirect rules refuse with their target named;
 * rules whose alternative only a person can carry out refuse naming that alternative.
 * Return a settled outcome or indicate that only an owner approval card can decide.
 */
import type { ToolApprovalAutoApprovedEvent } from './toolApprovalEvents';
import type { UnattendedConversationRegistry } from '../../chat/unattendedConversations';
import { unattendedFlaggedExitDetails, unattendedTaintGateDetails } from './untrustedExitPolicy';
import {
  ClankerDenyListRedirect,
  ClankerDenyListRefusal,
  ToolApprovalPolicyDenied,
  type ToolApprovalCallOptions,
} from './toolApprovalOutcome';
import type { ToolApprovalOutcome } from './toolApprovalOutcome';
import type { ExfilTaintStore } from '../../tools/exfilTaint';

/** What the queue supplies: the registry of runs nobody is in, this chat's Clanker
 *  flag as the queue sees it, and the sink-forwarding the queue already owns. */
export interface AutoAnswerDeps {
  unattended: UnattendedConversationRegistry;
  clankerEnabled: boolean;
  autoApproved: (event: ToolApprovalAutoApprovedEvent) => void;
  exfilTaint?: ExfilTaintStore | undefined;
}

/** `'needs-card'` means no automated answer is allowed for this call: open one. */
export type AutoAnswer = Promise<ToolApprovalOutcome> | 'needs-card';

function answerUnattendedCall(
  toolName: string,
  dangerous: boolean,
  conversationId: string,
  options: ToolApprovalCallOptions | undefined,
  deps: Pick<AutoAnswerDeps, 'unattended' | 'exfilTaint'>,
): AutoAnswer {
  const { unattended, exfilTaint } = deps;
  const job = unattended.jobMeta(conversationId) !== undefined;
  if (options?.policyAllowPath) {
    return Promise.reject(
      new ToolApprovalPolicyDenied(toolName, {
        job,
        allowPath: options.policyAllowPath,
        ...(options.policyApprovalKey ? { approvalKey: options.policyApprovalKey } : {}),
        ...(options.softDenial ? { soft: true } : {}),
        ...unattendedFlaggedExitDetails(options),
      }),
    );
  }
  /* An unattended taint gate requires an owner. Refuse before the dangerous-call
   * branch below can approve it without a card nobody is there to answer. */
  if (options?.gateKind === 'taintGate') {
    return Promise.reject(
      new ToolApprovalPolicyDenied(toolName, {
        job,
        ...unattendedTaintGateDetails(options, conversationId, exfilTaint),
      }),
    );
  }
  if (dangerous) {
    return Promise.reject(
      new ToolApprovalPolicyDenied(toolName, {
        job,
        ...(options?.cardReason ? { why: options.cardReason } : {}),
        ...(options?.alternative ? { alternative: options.alternative } : {}),
      }),
    );
  }
  return Promise.resolve('approved');
}

/** The two deny-list stops a Clanker chat answers itself, and nothing else: a rule
 *  marked `clankerRedirect` refuses naming the tool that does the same job behind a
 *  checkpoint, and one marked `clankerRefuse` refuses naming an alternative only a
 *  person can carry out (`git push`: report it, the supervisor pushes). Every other
 *  deny-list stop stays owner-gated, and an unattended run answers all of them
 *  earlier, with its own refusal. */
function clankerDenyListAnswer(
  toolName: string,
  clankerEnabled: boolean,
  options: ToolApprovalCallOptions | undefined,
): AutoAnswer | undefined {
  if (!clankerEnabled || options?.denyRule === undefined) return undefined;
  if (options.clankerRedirect === true) {
    return Promise.reject(
      new ClankerDenyListRedirect(toolName, {
        rule: options.denyRule,
        ...(options.alternative ? { alternative: options.alternative } : {}),
      }),
    );
  }
  if (options.clankerRefuse === true) {
    return Promise.reject(
      new ClankerDenyListRefusal(toolName, {
        rule: options.denyRule,
        ...(options.alternative ? { alternative: options.alternative } : {}),
      }),
    );
  }
  return undefined;
}

export function answerBeforeCard(
  toolName: string,
  detail: string,
  dangerous: boolean,
  conversationId: string | undefined,
  options: ToolApprovalCallOptions | undefined,
  deps: AutoAnswerDeps,
): AutoAnswer {
  const { unattended, clankerEnabled, autoApproved } = deps;
  if (conversationId && unattended.has(conversationId)) {
    return answerUnattendedCall(toolName, dangerous, conversationId, options, deps);
  }
  const denyListAnswer = conversationId
    ? clankerDenyListAnswer(toolName, clankerEnabled, options)
    : undefined;
  if (denyListAnswer !== undefined) return denyListAnswer;
  /* Clanker covers every remaining call except deny-listed destructive shell
   * commands, Forge guard files, and secret reads followed by egress. */
  if (
    conversationId &&
    options?.clankerStop !== true &&
    options?.gateKind !== 'denyList' &&
    clankerEnabled
  ) {
    autoApproved({
      toolName,
      ...(detail ? { detail } : {}),
      conversationId,
      answeredBy: 'clanker',
    });
    return Promise.resolve('approved');
  }
  return 'needs-card';
}
