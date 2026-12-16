/** Resolve the two standing pre-card answers; the approval queue remains the card-state owner.
 * Unattended runs refuse disallowed keyed calls, taint, and dangerous calls; other calls pass.
 * Clanker answers its own chat except owner-only stops: destructive shell, guard files,
 * and secret-read followed by egress. Redirect rules refuse with their target named;
 * rules whose alternative only a person can carry out refuse naming that alternative,
 * but only when no card timeout is configured — with one, the call reaches the owner's card.
 * A rule marked always-refuse refuses at any timeout.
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

/** This chat's Clanker as the queue sees it: the flag, and the card timeout a
 *  card here would carry. The two travel together because they answer one
 *  question — whether Clanker can answer this call, or whether only an owner can. */
interface ClankerAutoAnswerRole {
  /** This chat's Clanker flag as the queue sees it. */
  enabled: boolean;
  /** The card timeout the queue would give a card here, from the service's
   *  `getTimeoutMinutes()` (`permissions.approval_timeout_minutes`). Undefined means
   *  an unanswered card would wait forever, which is the one state in which a
   *  `clankerRefuse` rule refuses ahead of the card; a `clankerRefuseAlways` rule
   *  refuses ahead of it whatever this is. */
  cardTimeoutMinutes?: number | undefined;
}

/** What the queue supplies: the registry of runs nobody is in, the Clanker role
 *  this chat plays, and the sink-forwarding the queue already owns. */
export interface AutoAnswerDeps {
  unattended: UnattendedConversationRegistry;
  clanker: ClankerAutoAnswerRole;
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

/** The three deny-list stops a Clanker chat answers itself, and nothing else: a rule
 *  marked `clankerRedirect` refuses naming the tool that does the same job behind a
 *  checkpoint, one marked `clankerRefuse` refuses naming an alternative only a
 *  person can carry out (`git push`: report it, the supervisor pushes) — but only
 *  when no card timeout is configured, because with one the owner can answer the
 *  card the call then reaches — and one marked `clankerRefuseAlways` beside it, which
 *  refuses at ANY timeout because its alternative is the chat's own next action. Every
 *  other deny-list stop stays owner-gated, and an unattended run answers all of them
 *  earlier, with its own refusal. */
function clankerDenyListAnswer(
  toolName: string,
  clankerEnabled: boolean,
  options: ToolApprovalCallOptions | undefined,
  cardTimeoutMinutes: number | undefined,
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
    // A configured timeout means an owner can answer the card: let the call through
    // to the queue instead of refusing ahead of it. Clanker still never auto-approves
    // it: `answerBeforeCard` skips the auto-approval for `gateKind === 'denyList'`.
    // With no timeout the card would wait forever, so the refusal stays. An
    // always-rule refuses at ANY timeout: its alternative is the chat's own next
    // action, so a card here would only stall the turn.
    if (options.clankerRefuseAlways !== true && cardTimeoutMinutes !== undefined) return undefined;
    return Promise.reject(
      new ClankerDenyListRefusal(toolName, {
        rule: options.denyRule,
        ...(options.alternative ? { alternative: options.alternative } : {}),
        ...(options.clankerRefuseAlways === true ? { clankerAlways: true } : {}),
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
  const { unattended, clanker, autoApproved } = deps;
  if (conversationId && unattended.has(conversationId)) {
    return answerUnattendedCall(toolName, dangerous, conversationId, options, deps);
  }
  const denyListAnswer = conversationId
    ? clankerDenyListAnswer(toolName, clanker.enabled, options, clanker.cardTimeoutMinutes)
    : undefined;
  if (denyListAnswer !== undefined) return denyListAnswer;
  /* Clanker covers every remaining call except deny-listed destructive shell
   * commands, Forge guard files, and secret reads followed by egress. */
  if (
    conversationId &&
    options?.clankerStop !== true &&
    options?.gateKind !== 'denyList' &&
    clanker.enabled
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
