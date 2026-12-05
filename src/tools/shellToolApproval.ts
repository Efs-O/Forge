/**
 * The card a `shell` call asks for: what the classifier made of the command,
 * turned into approval metadata. Four classifications, four shapes.
 *
 * Split out of `shellTool.ts` for the 100-line function cap and the complexity
 * cap — that file owns running the command, this one owns what the owner sees
 * before it runs. Metadata only: no spawn, no cwd resolution, no output, so the
 * four shapes can be tested without a child process. The rule that picks which
 * approval key answers a card travels with them (`shellApprovalKeyFor`), because
 * every shape carries that key when it has one.
 */
import { unattendedConversations } from '../chat/unattendedConversations';
import type { ShellClassification } from './shellPolicy';
import type { ShellKind } from './shellCommandTokens';
import { clankerShellRefusalApproval, matchedRuleGate } from './shellToolCallGate';
import type { ToolApprovalMetadata } from './toolContract';

/**
 * The approval key for one classified call. The key the GATE knows (`rdelete:`,
 * `secret:`) wins over the key the EXIT knows (`net:prog:`), because the gate is
 * what raised this card: a command that both reads a secret file and runs `curl`
 * must not be answerable by a rule for `curl`, or the secret read goes unasked.
 */
export function shellApprovalKeyFor(classified: ShellClassification): string | undefined {
  return (
    classified.approvalKey ??
    (classified.networkProgram ? `net:prog:${classified.networkProgram}` : undefined)
  );
}

/** A refused command. Attended Clanker mode answers the stop itself for a rule
 *  that carries no gate of its own, so the card it returns says so rather than
 *  asking the owner something nobody will answer. */
function refusedApproval(
  result: ShellClassification,
  command: string,
  conversationId: string | undefined,
  clankerModeFor?: (conversationId: string) => boolean,
): ToolApprovalMetadata | undefined {
  return clankerShellRefusalApproval(
    result,
    command,
    conversationId !== undefined && clankerModeFor?.(conversationId) === true,
    conversationId !== undefined && !unattendedConversations.has(conversationId),
  );
}

/** A command that matched no rule. The detail is the card's text, not a gate:
 *  `untrustedExitPolicy.ts` decides whether a card opens at all, and a clean chat
 *  runs the command with none. */
function normalApproval(
  command: string,
  cwd: unknown,
  shell: ShellKind,
  result: ShellClassification,
  approvalKey: string | undefined,
): ToolApprovalMetadata {
  return {
    detail: `${command}\ncwd: ${String(cwd ?? '(workspace root)')}\nshell: ${shell}`,
    cardTextOnly: true,
    ...(result.networkReaching ? { reachesOut: 'network' } : {}),
    ...(approvalKey ? { approvalKey } : {}),
  };
}

/** A read-only command. It can still reach a host (`curl -I https://x`), and the
 *  classifier lets it through. In a flagged chat the egress rule still wants the
 *  owner, so the way out is reported even though this metadata asks for no card of
 *  its own — and the program is named with it, so that card is the one a chat rule
 *  can answer. */
function readOnlyApproval(
  result: ShellClassification,
  approvalKey: string | undefined,
): ToolApprovalMetadata | undefined {
  return result.networkReaching
    ? {
        cardTextOnly: true,
        reachesOut: 'network',
        ...(approvalKey ? { approvalKey } : {}),
      }
    : undefined;
}

/** A dangerous command: the rule it matched, the safer way the rule names, and
 *  everything the approval queue needs to answer this card once. */
function dangerousApproval(
  command: string,
  result: ShellClassification,
  approvalKey: string | undefined,
): ToolApprovalMetadata {
  return {
    detail: `${command}\nMatched rule: ${result.rule?.description ?? 'destructive command'}${
      result.rule?.alternative ? `\nSafer way: ${result.rule.alternative}` : ''
    }`,
    dangerous: true,
    ...(result.networkReaching ? { reachesOut: 'network' } : {}),
    ...(approvalKey ? { approvalKey } : {}),
    ...(result.approvalTargets ? { approvalTargets: result.approvalTargets } : {}),
    ...(result.rule?.alternative ? { declineHint: result.rule.alternative } : {}),
    ...matchedRuleGate(result.rule),
    ...(result.rule ? { cardReason: `Matched rule: ${result.rule.description}` } : {}),
  };
}

/** The card for one classified call, chosen by classification. */
export function shellApproval(input: {
  args: Record<string, unknown>;
  approvalContext?:
    | {
        conversationId?: string;
        exfilTaint?: import('./exfilTaint').ExfilTaintStore;
      }
    | undefined;
  shell: ShellKind;
  classified: ShellClassification;
  clankerModeFor?: ((conversationId: string) => boolean) | undefined;
}): ToolApprovalMetadata | undefined {
  const { args, approvalContext, shell, classified, clankerModeFor } = input;
  const command = String(args['command']);
  const approvalKey = shellApprovalKeyFor(classified);
  if (classified.classification === 'refused')
    return refusedApproval(classified, command, approvalContext?.conversationId, clankerModeFor);
  if (classified.classification === 'normal')
    return normalApproval(command, args['cwd'], shell, classified, approvalKey);
  if (classified.classification === 'read_only') return readOnlyApproval(classified, approvalKey);
  if (classified.classification === 'dangerous')
    return dangerousApproval(command, classified, approvalKey);
  return undefined;
}
