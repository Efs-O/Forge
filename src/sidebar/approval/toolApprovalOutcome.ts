/** Shapes and model-facing text for non-user approval outcomes and unanswerable gates.
 * `ToolApprovalService` remains the owner of approval queue state.
 */

import type { ApprovalOffer } from './approvalMessages';
import { ToolApprovalRefusal } from '../../tools/toolContract';

export type ToolApprovalOutcome =
  | 'approved'
  | 'declined'
  | { kind: 'timeout'; minutes: number; carried?: true; detail?: string };

/** Anything that is not a granted approval: the outcomes `toolApprovalResult` words. */
export type UngrantedApprovalOutcome =
  | 'declined'
  | { kind: 'timeout'; minutes: number; carried?: true; detail?: string };

/** `41s`, `5m09s`, `12m` — the wait an approval cost, in the shape a card's
 *  answer takes in a sentence. Minutes first, because a card that gets answered
 *  at all usually waited minutes, which is the whole point of reporting it. */
export function formatApprovalWait(ms: number): string {
  const total = Math.max(0, Math.round(ms / 1000));
  if (total < 60) return `${total}s`;
  const minutes = Math.floor(total / 60);
  const seconds = total % 60;
  return seconds === 0 ? `${minutes}m` : `${minutes}m${String(seconds).padStart(2, '0')}s`;
}

/** The line a granted card approval adds to the tool result, or '' when nobody
 *  waited. One place, so every gated tool attributes the wait the same way instead
 *  of each tool inventing its own claim about who said yes (BUG-14: `web_fetch`
 *  said "approved for the rest of it" and the model read that as automatic). */
export function approvalGrantNote(waitedMs: number | undefined): string {
  if (waitedMs === undefined) return '';
  return `[you approved this call after ${formatApprovalWait(waitedMs)}]`;
}

/** Identifies the exact approval a timeout silences; use offered keys when present, otherwise the tool and gate kind. */
export function approvalCarryKey(
  toolName: string,
  options?: Pick<ToolApprovalCallOptions, 'allowForChat' | 'policyApprovalKey' | 'gateKind'>,
): string {
  const offered = options?.allowForChat?.keys;
  if (offered && offered.length > 0) return `keys:${[...offered].sort().join('|')}`;
  if (options?.policyApprovalKey) return `key:${options.policyApprovalKey}`;
  return `tool:${toolName}${options?.gateKind ? `:gate:${options.gateKind}` : ''}`;
}

const MAX_TIMEOUT_DETAIL_CHARS = 200;

function formatTimeoutDetail(detail: string | undefined): string {
  const trimmed = detail?.trim();
  if (!trimmed) return '';
  const capped =
    trimmed.length > MAX_TIMEOUT_DETAIL_CHARS
      ? `${trimmed.slice(0, MAX_TIMEOUT_DETAIL_CHARS - 3)}...`
      : trimmed;
  return ` (${capped})`;
}

/** Format a decline or timeout for the model's tool-result row.
 * Never include alternatives after a human decline — they stay on the card or in
 * an unattended refusal — with one exception: a caller that names one
 * (`declineAlternative`) gets it appended, because the policy edit's rule tells
 * the model to stop and ask, which only makes sense in the sentence it declined.
 */
export function toolApprovalResult(
  toolName: string,
  outcome: UngrantedApprovalOutcome,
  declineAlternative?: string,
): string {
  if (typeof outcome === 'string') {
    return `User declined: ${toolName}. The user said no to this action: do not do the same thing another way (another tool, command or path) unless they ask for it.${declineAlternative ? ` ${declineAlternative}` : ''}`;
  }
  const detailPart = formatTimeoutDetail(outcome.detail);
  return outcome.carried
    ? `Not run: this ${toolName}${detailPart} call needs the approval that went unanswered earlier in this turn (${outcome.minutes} min), so no new card was shown. Do not retry it this turn. Finish the remaining steps, then list this one as not done in your final reply.`
    : `Not run: nobody answered the approval for ${toolName}${detailPart} within ${outcome.minutes} min. ` +
        'Do not retry it this turn. Finish the remaining steps, then list this one as not done in your final reply.';
}

/** Why secret egress is refused on the spot in an unattended run. It lives here
 *  because this is the wording the model acts on, not the queue's business. An
 *  attended Clanker chat keeps the secret-egress stop as an owner card; unattended
 *  runs retain their existing policy-denied outcome. */
export const SECRET_TAINT_REFUSAL_REASON =
  'This chat has read a secret file, so nothing more is sent out of it without you.';

/** Close a fragment into a sentence. A refusal's `why` and `alternative` come
 *  from whoever raised the card — a deny-list rule name (`git checkout/restore
 *  discarding work`), a secret-path gate's line naming the pattern it matched —
 *  and they may not end with a full stop, which is how "…discarding work Use
 *  this instead" reached the model. A part that already ends a sentence is left
 *  exactly as it is, so nothing that reads well today is re-punctuated.
 */
function asSentence(part: string): string {
  const text = part.trim();
  return /[.?!]["')\]]*$/u.test(text) ? text : `${text}.`;
}

/** A tool was refused by policy rather than by a human. Unattended runs retain
 *  this outcome; attended Clanker calls are handled by the three stops (deny-listed
 *  destructive shell commands, Forge guard files, and secret reads followed by
 *  egress) before they reach the queue. */
export class ToolApprovalPolicyDenied extends ToolApprovalRefusal {
  constructor(
    toolName: string,
    run: {
      /** False for an unattended bus turn, which has no RESULT contract. */
      job?: boolean;
      /** The exact unattended policy list this key must be added to. */
      allowPath?: string;
      approvalKey?: string;
      /** Why this call is dangerous, in one line, from the gate that raised it. */
      why?: string;
      /** What the agent should do instead, from that same gate. A refusal that
       *  only says "no" sends the model back at the same wall; this is what
       *  changes its next move. */
      alternative?: string;
      /** True for a gate whose refusal the run is meant to carry on past. The two
       *  tails below both end by naming the next step, and for this one the next
       *  step is the run itself: a memory that did not save is not a failed job. */
      soft?: boolean;
    } = {},
  ) {
    const job = run.job ?? true;
    const denied = run.allowPath
      ? `unattended: approval key denied by policy: "${toolName}".`
      : `unattended: dangerous tool denied by policy: "${toolName}".`;
    super(
      [
        denied,
        run.allowPath && run.approvalKey
          ? `Add ${run.approvalKey} to ${run.allowPath} in ~/.forge/policy.yaml.`
          : '',
        run.why ? asSentence(run.why) : '',
        run.alternative ? `Use this instead: ${asSentence(run.alternative)}` : '',
        run.soft
          ? 'This refusal ends nothing else: continue the run.'
          : job
            ? 'Stop and report RESULT: failed naming the action you needed.'
            : 'Nobody is present to approve it, so do not retry it. ' +
              // The recycle-bin hint is delete_file's alone: on any other tool it
              // points the model at a to_trash argument that tool does not take.
              (toolName === 'delete_file'
                ? 'Recycle-bin deletes are allowed; only a permanent delete (to_trash: false) is dangerous. '
                : '') +
              'Continue with safe steps or report the step as not done.',
      ]
        .filter((part) => part !== '')
        .join(' '),
    );
    this.name = 'ToolApprovalPolicyDenied';
  }
}

/** Clanker answers only deny-list rules marked `clankerRedirect` in an attended chat.
 * Include the rule name, sanctioned alternative, and that Undo has snapshotted the target file.
 */
export class ClankerDenyListRedirect extends ToolApprovalRefusal {
  constructor(
    toolName: string,
    redirect: {
      /** The rule that stopped the call, in the deny list's own words. */
      rule: string;
      /** The tool the agent should use instead, from that same rule. */
      alternative?: string;
    },
  ) {
    super(
      [
        `Clanker: "${toolName}" was not run: ${asSentence(redirect.rule)}`,
        redirect.alternative ? `Use this instead: ${asSentence(redirect.alternative)}` : '',
        'Forge snapshots the file first, so Undo can bring it back.',
        'No approval card was raised.',
      ]
        .filter((part) => part !== '')
        .join(' '),
    );
    this.name = 'ClankerDenyListRedirect';
  }
}

/** A deny-list rule whose alternative only a person can carry out (`clankerRefuse`)
 *  refuses at once in a Clanker chat: `git push` is the owner's or the supervising
 *  chat's action, so the lane's next move is to report, not to wait on a card nobody
 *  in a lane answers. How long that refusal holds depends on the rule's own marker:
 *  `clankerRefuse` alone refuses only when no card timeout is configured — with
 *  `permissions.approval_timeout_minutes` set the call reaches the owner's card
 *  instead (`approvalAutoAnswer.ts` decides which of the two happens) — while a rule
 *  marked `clankerRefuseAlways` (`stop.clankerAlways`) refuses at ANY card timeout,
 *  because its alternative is an action the chat takes itself, so a card there would
 *  only stall the turn; that wording claims nothing about a timeout and nothing about
 *  who is at the card.
 *  Not `ClankerDenyListRedirect`: that one promises the target was
 *  snapshotted and Undo can bring it back, which is nothing a push that never ran
 *  can honour. */
export class ClankerDenyListRefusal extends ToolApprovalRefusal {
  constructor(
    toolName: string,
    stop: {
      /** The rule that stopped the call, in the deny list's own words. */
      rule: string;
      /** What to do instead, from that same rule. */
      alternative?: string;
      /** The rule refuses in a Clanker chat whatever the card timeout is: the
       *  alternative is the chat's own next action, not a person's click, so no card
       *  is raised at any timeout. Set from `ToolApprovalCallOptions.clankerRefuseAlways`. */
      clankerAlways?: boolean;
    },
  ) {
    super(
      [
        `Clanker: "${toolName}" was not run: ${asSentence(stop.rule)}`,
        stop.alternative ? `Use this instead: ${asSentence(stop.alternative)}` : '',
        ...(stop.clankerAlways === true
          ? [
              'No approval card was raised: this rule answers itself in a Clanker chat ' +
                'whatever the card timeout is, because its alternative is an action this ' +
                'chat can carry out on its own.',
            ]
          : [
              'No approval card was raised: a Clanker chat has nobody at its card.',
              'No card timeout is configured, so a card would wait forever: set ' +
                '`permissions.approval_timeout_minutes` (10 on new installs) to raise an owner card ' +
                'for this call instead.',
            ]),
        'Report this step as not done in your final reply rather than retrying it.',
      ]
        .filter((part) => part !== '')
        .join(' '),
    );
    this.name = 'ClankerDenyListRefusal';
  }
}

/** Classify why a gate raised a card; it does not select the answerer.
 * Unattended owner/taint gates refuse; Clanker preserves deny-list, guard-file, and secret-egress stops.
 */
export interface ToolApprovalCallOptions {
  gateKind?: 'ownerGate' | 'taintGate' | 'denyList';
  /** A tool-owned protected stop that attended Clanker must leave to the owner. */
  clankerStop?: boolean;
  /** What made this card exist, in one line, from the gate that knows it. */
  cardReason?: string;
  /** What the agent should do instead, from the same gate. It travels with the
   *  request so a refusal by policy can name the alternative, not just the no. */
  alternative?: string;
  /** The deny-list rule that stopped this call, named by the rule itself
   *  (`git checkout/restore discarding work`), from `ToolApprovalMetadata.denyRule`.
   *  The typed identity a decision can be made on: `cardReason` is the card's
   *  prose around the same name, and a decision that read the card's text back
   *  would break the day the card is reworded. */
  denyRule?: string;
  /** The stopping rule's own answer for a Clanker chat: refuse and name the
   *  alternative, no card. From `ShellTokenRule.clankerRedirect`, so which rules
   *  answer themselves is decided where the rule is written, not here. */
  clankerRedirect?: boolean;
  /** The stopping rule's own answer for a Clanker chat when its alternative is a
   *  person's action: refuse and name it, no card. From `ShellTokenRule.clankerRefuse`. */
  clankerRefuse?: boolean;
  /** The stopping rule's own answer for a Clanker chat whatever the card timeout is:
   *  refuse and name it, no card at any timeout. From
   *  `ShellTokenRule.clankerRefuseAlways`, set only beside `clankerRefuse`. */
  clankerRefuseAlways?: boolean;
  /** The card's "Allow for this chat" offer: the keys this call needs that the
   *  owner could allow, and what they say in plain words. Written by
   *  `chatApprovalRules.ts` when nothing had already answered the call, and read
   *  by every surface that renders the card, so a card that cannot be allowed
   *  shows two buttons everywhere rather than three in one place and two in
   *  another. `approvalCallOptions.ts` is the one place that assembles it.
   */
  allowForChat?: ApprovalOffer;
  /** The distinct owner-only project-policy button, available only when there
   *  is a workspace and a key the policy can store. */
  alwaysInProject?: ApprovalOffer;
  /** Set only for a keyed unattended call that policy did not allow. */
  policyAllowPath?: string;
  policyApprovalKey?: string;
  /** The gate says a refusal of this call must not end the run. From
   *  `ToolApprovalMetadata.softDenial`, carried so the refusal can say what the run
   *  does instead of stopping: a job's tail would fail the whole run over one note. */
  softDenial?: boolean;
  /** A box the caller hands in and reads back. The queue writes the owner's wait
   *  into it when it answers this call from a card, so the wait can reach the
   *  tool result while the outcome stays the plain `'approved'` string every
   *  consumer already compares against — no second ledger to consult. */
  grant?: ApprovalGrantRecord;
  /**
   * The raw command a shell call is about, carried from the arguments so a card
   * can offer to copy it. Only the shell route sets it; nothing re-parses the
   * card's formatted detail to guess the command back.
   */
  command?: string;
}

/** What the queue reports back through `ToolApprovalCallOptions.grant`. */
export interface ApprovalGrantRecord {
  /** Set when a card was shown and answered: how long the owner took, measured
   *  from the moment the card was SHOWN. A card that queued behind another was
   *  not on screen for its share of the turn, so that share is not charged here. */
  waitedMs?: number;
}
