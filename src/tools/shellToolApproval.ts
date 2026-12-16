/**
 * The card a `shell` call asks for: what the classifier made of the command,
 * turned into approval metadata. Four classifications, four shapes.
 *
 * Split out of `shellTool.ts` for the 100-line function cap and the complexity
 * cap — that file owns running the command, this one owns what the owner sees
 * before it runs. No spawn, no output: the four shapes can be tested without a
 * child process. The rule that picks which approval key answers a card travels
 * with them (`shellApprovalKeyFor`), because every shape carries that key when
 * it has one. The one thing that does wait is a recursive delete: its redirect
 * and its `.forge/tmp` carve-out are filesystem questions, settled here in the
 * gate layer (`shellDeleteContainment.ts`, `shellTempDelete.ts`) rather than in
 * the pure classifier.
 */
import * as os from 'os';
import { unattendedConversations } from '../chat/unattendedConversations';
import type { ShellClassification } from './shellPolicy';
import type { ShellKind } from './shellCommandTokens';
import type { ShellTokenRule } from './DenyList';
import { clankerShellRefusalApproval, matchedRuleGate } from './shellToolCallGate';
import { allTargetsContained, type DeleteContainmentContext } from './shellDeleteContainment';
import { singleStatementDeleteTargets, targetsAreTempOnly } from './shellTempDelete';
import type { ToolApprovalMetadata } from './toolContract';

/**
 * What the gate layer needs beyond the classification to judge a recursive
 * delete: the folders `delete_file` accepts, and the command's own execution
 * folder, home and platform, so a target is resolved the way the shell would
 * have resolved it.
 */
export interface ShellDeleteGateContext extends DeleteContainmentContext {
  /** The folder the command's relative paths resolve against. */
  cwd?: string;
}

/**
 * The approval key for one classified call. The key the GATE knows (`rdelete:`,
 * `secret:`) wins over the key the EXIT knows (`net:prog:`), because the gate is
 * what raised this card: a command that both reads a secret file and runs `curl`
 * must not be answerable by a rule for `curl`, or the secret read goes unasked.
 * A `dangerous` call takes NO exit key at all: the fallback would let a stored
 * rule for one program answer a whole dangerous line — `git rebase main && curl
 * https://x` keyed as `net:prog:curl` while the rebase rule carries no key of its
 * own, so a chat rule for `curl` approved the rebase unseen
 * (`APPROVAL_EASE_PLAN.md` fix round, finding 1). Only the gate's own key names
 * everything the card gates.
 */
function shellApprovalKeyFor(classified: ShellClassification): string | undefined {
  if (classified.classification === 'dangerous') return classified.approvalKey;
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

/**
 * The three gate fields a matched deny-list rule contributes — after the gate
 * layer arbitrates a recursive delete.
 *
 * Two things the rule cannot know are settled here:
 *
 * 1. `<workspace>/.forge/tmp` (see `shellTempDelete.ts`). A scratch delete in
 *    Forge's own temp folder does not deserve a deny-list stop, so the GATE is
 *    downgraded to `ownerGate`: attended Clanker answers it, an unattended run
 *    still refuses (`dangerous: true` stays), an ordinary attended chat still
 *    gets its card. The `DenyList` rule object is never mutated, so the deny
 *    list's own answer for every other run of the same command is unchanged.
 * 2. Containment. A `clankerRedirect` on a `keyKind: 'rdelete'` rule is only a
 *    candidate: the rule reads tokens and cannot see where the targets live. The
 *    redirect survives only when every target sits inside the workspace or
 *    `extra_file_roots`, which is exactly the set `delete_file` accepts. Anything
 *    else — an unresolvable target, a path under `~/.cache` — keeps the owner
 *    card rather than dead-ending on `delete_file`'s refusal. This check stays
 *    `rdelete`-only: a `keyKind: 'gitpush'` rule names remote refs, not workspace
 *    targets, so there is nothing here for containment to arbitrate.
 */
async function deleteGateFields(
  rule: ShellTokenRule | undefined,
  command: string,
  shell: ShellKind,
  gate: ShellDeleteGateContext,
): Promise<
  Pick<
    ToolApprovalMetadata,
    'gateKind' | 'denyRule' | 'clankerRedirect' | 'clankerRefuse' | 'clankerRefuseAlways'
  >
> {
  const fields = matchedRuleGate(rule);
  if (rule?.keyKind !== 'rdelete') return fields;
  const targets = singleStatementDeleteTargets(command, {
    shell,
    ...(gate.home ? { home: gate.home } : {}),
    ...(gate.platform ? { platform: gate.platform } : {}),
    ...(gate.cwd ? { cwd: gate.cwd } : {}),
  });
  if (
    targets !== undefined &&
    (await targetsAreTempOnly(targets, gate.workspaceRoot, gate.platform ?? process.platform))
  )
    return { gateKind: 'ownerGate' };
  const redirectSurvives =
    fields.clankerRedirect === true && targets !== undefined && allTargetsContained(targets, gate);
  return {
    ...(fields.gateKind ? { gateKind: fields.gateKind } : {}),
    ...(fields.denyRule ? { denyRule: fields.denyRule } : {}),
    ...(redirectSurvives ? { clankerRedirect: true } : {}),
    // Not target-dependent, so containment cannot revoke it: a rule that says a
    // Clanker chat reports instead of waiting says so wherever it matched.
    ...(fields.clankerRefuse ? { clankerRefuse: true } : {}),
    ...(fields.clankerRefuseAlways ? { clankerRefuseAlways: true } : {}),
  };
}

/** A dangerous command: the rule it matched, the safer way the rule names, and
 *  everything the approval queue needs to answer this card once. */
async function dangerousApproval(
  command: string,
  result: ShellClassification,
  approvalKey: string | undefined,
  shell: ShellKind,
  gate: ShellDeleteGateContext,
): Promise<ToolApprovalMetadata> {
  const gateFields = await deleteGateFields(result.rule, command, shell, gate);
  return {
    detail: `${command}\nMatched rule: ${result.rule?.description ?? 'destructive command'}${
      result.rule?.alternative ? `\nSafer way: ${result.rule.alternative}` : ''
    }`,
    dangerous: true,
    ...(result.networkReaching ? { reachesOut: 'network' } : {}),
    ...(approvalKey ? { approvalKey } : {}),
    ...(result.approvalTargets ? { approvalTargets: result.approvalTargets } : {}),
    ...(result.rule?.alternative ? { declineHint: result.rule.alternative } : {}),
    ...gateFields,
    ...(result.rule ? { cardReason: `Matched rule: ${result.rule.description}` } : {}),
  };
}

/** The card for one classified call, chosen by classification.
 *
 *  Async because a recursive delete's gate is answered with the filesystem: the
 *  `.forge/tmp` carve-out and the containment check both `realpath` the targets.
 *  Nothing else here waits on anything.
 */
export async function shellApproval(input: {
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
  /** The folders a redirected delete would be accepted inside, and the command's
   *  own execution context. Absent means "nothing is contained": every recursive
   *  delete keeps its owner card, which is what a wiring that supplies no roots
   *  got before the redirect existed. */
  deleteGate?: ShellDeleteGateContext | undefined;
}): Promise<ToolApprovalMetadata | undefined> {
  const { args, approvalContext, shell, classified, clankerModeFor } = input;
  const command = String(args['command']);
  const approvalKey = shellApprovalKeyFor(classified);
  if (classified.classification === 'refused')
    return refusedApproval(classified, command, approvalContext?.conversationId, clankerModeFor);
  if (classified.classification === 'normal')
    return normalApproval(command, args['cwd'], shell, classified, approvalKey);
  if (classified.classification === 'read_only') return readOnlyApproval(classified, approvalKey);
  if (classified.classification === 'dangerous')
    return dangerousApproval(command, classified, approvalKey, shell, {
      workspaceRoot: input.deleteGate?.workspaceRoot,
      extraFileRoots: input.deleteGate?.extraFileRoots ?? [],
      platform: input.deleteGate?.platform ?? process.platform,
      home: input.deleteGate?.home ?? os.homedir(),
      ...(input.deleteGate?.cwd !== undefined ? { cwd: input.deleteGate.cwd } : {}),
    });
  return undefined;
}
