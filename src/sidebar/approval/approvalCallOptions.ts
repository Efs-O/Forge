/** Assemble the approval queue options in one place; this helper is pure.
 * Callers provide the card reason, gate kind, alternative, and chat-rule offer.
 */
import type { ToolApprovalMetadata } from '../../tools/toolContract';
import type { ExitKind, UntrustedExitVerdict } from './untrustedExitPolicy';
import type { ToolApprovalCallOptions } from './toolApprovalOutcome';
import type { ChatRuleDecision } from './chatRuleApproval';

function isClankerStopped(
  metadata: ToolApprovalMetadata | undefined,
  gateKind: ToolApprovalCallOptions['gateKind'],
  exitVerdict: UntrustedExitVerdict,
  reachesOut: ExitKind,
): boolean {
  return (
    metadata?.clankerStop === true ||
    gateKind === 'denyList' ||
    metadata?.secretReadTaint === true ||
    (exitVerdict.flaggedBy === 'secret' && reachesOut !== 'none')
  );
}

function applyChatRuleOptions(
  options: ToolApprovalCallOptions,
  chatRule: ChatRuleDecision | undefined,
): void {
  if (chatRule?.kind === 'offer') {
    options.allowForChat = chatRule.offer;
    if (chatRule.alwaysInProject !== undefined) options.alwaysInProject = chatRule.alwaysInProject;
  } else if (chatRule?.kind === 'policy-denied') {
    options.policyAllowPath = chatRule.allowPath;
    options.policyApprovalKey = chatRule.key;
  }
}

/** The stopping rule's own answer for a Clanker chat, carried as it was written:
 *  which of the three stops it is, decided where the rule is written. */
function applyClankerStopOptions(
  options: ToolApprovalCallOptions,
  metadata: ToolApprovalMetadata | undefined,
): void {
  if (metadata?.clankerRedirect === true) options.clankerRedirect = true;
  if (metadata?.clankerRefuse === true) options.clankerRefuse = true;
  if (metadata?.clankerRefuseAlways === true) options.clankerRefuseAlways = true;
}

/** Build options for one gated call; omit fields the caller left undefined.
 * An undefined offer means no key is available, no owner is present, or a rule answered already.
 */
export function approvalCallOptions(
  metadata: ToolApprovalMetadata | undefined,
  exitVerdict: UntrustedExitVerdict,
  chatRule: ChatRuleDecision | undefined,
  reachesOut: ExitKind,
): ToolApprovalCallOptions {
  const options: ToolApprovalCallOptions = {};
  const gateKind = metadata?.gateKind ?? exitVerdict.gateKind;
  if (gateKind !== undefined) options.gateKind = gateKind;
  const cardReason = metadata?.cardReason ?? exitVerdict.cardReason;
  if (cardReason !== undefined) options.cardReason = cardReason;
  const alternative = metadata?.declineHint ?? exitVerdict.alternative;
  if (alternative !== undefined) options.alternative = alternative;
  if (metadata?.denyRule !== undefined) options.denyRule = metadata.denyRule;
  applyClankerStopOptions(options, metadata);
  if (isClankerStopped(metadata, gateKind, exitVerdict, reachesOut)) options.clankerStop = true;
  applyChatRuleOptions(options, chatRule);
  if (metadata?.softDenial === true) options.softDenial = true;
  return options;
}
