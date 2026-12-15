/**
 * Builds the approval key shown on a card and reused by chat rules and gate logs.
 * Unreadable targets receive no key, and owner-only/deny-list walls are checked before a key can answer a call.
 */
import {
  DELEGATE_KEY,
  GITPUSH_KEY,
  NET_KEY,
  RDELETE_KEY,
  SECRET_NET_KEY,
  TOOL_KEY,
  WRITE_KEY,
  commonFolderOf,
  holdsProtectedFolder,
  keyPathOf,
  pathInsideFolder,
  pathStrictlyInsideFolder,
  sanctionedRootFor,
  validateRuleKey,
  type ApprovalKeyContext,
  type ApprovalRequirement,
} from './approvalKeyGrammar';
import type { ExitKind } from '../sidebar/approval/untrustedExitPolicy';

/** The rule grammar, re-exported so `chatApprovalRules.ts`, phase 4's policy
 *  loader and the tests all read the key rules through this one module. */
export {
  GITPUSH_TAG_KEY,
  NET_KEY,
  NET_PROG_KEY,
  keyPathOf,
  ruleCovers,
  validateRuleKey,
  type ApprovalKeyContext,
  type ApprovalRequirement,
} from './approvalKeyGrammar';

/** Either the keys the call needs (all must be covered), or why it has none and
 *  must always ask. A call is never part-keyed: half a key is not an approval. */
export type CallApprovalKeys =
  | { kind: 'keyed'; requirements: readonly ApprovalRequirement[] }
  | { kind: 'unkeyable'; why: string; ownerOnly?: true };

/** What `ToolDispatch` already worked out for `decideUntrustedExit`, plus the
 *  things only the gate that raised the card knows.
 *
 *  It deliberately does NOT carry the two chat flags: by the time this is asked
 *  the card has already been decided, and `exitGateKind` says whether the flag or
 *  a gate raised it. Re-reading the flags here would let a chat that changed state
 *  between the decision and the key lookup answer a card it was never raised for.
 */
export interface ApprovalKeyInput {
  toolName: string;
  /** The tool's own gate called this dangerous. */
  dangerous: boolean;
  /** The tool's own gate wants the owner to see this call (metadata that is not
   *  `cardTextOnly`). */
  toolGate: boolean;
  /** A mutation lands outside the workspace. */
  outsideWorkspace: boolean;
  /** The tool declared itself structurally bounded (`autoApprove`/`autoApproveIf`). */
  declaredSafe: boolean;
  /** Which way this call leaves the machine. */
  reachesOut: ExitKind;
  /** The gate that raised the card called it this kind. `denyList` is the deny
   *  list's own answer; a `taintGate` or `ownerGate` from a GATE gets no key here
   *  either, because those are the gates the plan says only the owner may settle. */
  approvalGateKind?: 'ownerGate' | 'taintGate' | 'denyList';
  /** The card rule's kind for the same card (`untrustedExitPolicy.ts`), asked
   *  separately because a gate's kind and the flag's kind are different facts and
   *  `requestApproval` collapses them into one. */
  exitGateKind?: 'ownerGate' | 'taintGate' | 'denyList';
  /** Set by the gate that knows the answer (`toolContract.ts`): `net:<host>`,
   *  `net:prog:<program>`, `secret:<file>`, `rdelete:<folder>`, or the `gitpush:`
   *  keys a plain push names — joined with `,` when it names several refspecs. */
  approvalKey?: string;
  /** The targets behind an `rdelete:` or `write:` key, resolved by that gate. */
  approvalTargets?: readonly string[];
  /** Every path this call would change, resolved. Checked against the walls. */
  mutationPaths?: readonly string[];
  /** The subset that lands outside the workspace: what a `write:` key must cover. */
  outsideMutationPaths?: readonly string[];
  /** The agent this call hands its task to, lower-cased (`ask_agent`'s `agent`).
   *  Absent when the call names none. */
  delegateTarget?: string;
}

/** Delegation target arguments, consulted only for delegation exits; `ask_agent` uses the whole-call `cross_chat` key. */
const DELEGATE_TARGET_ARGS: Readonly<Record<string, string>> = {
  ask_agent: 'agent',
};

/** The target agent this call names, lower-cased, or undefined when it names none
 *  (a missing or non-string argument, or a tool that is not a delegation). */
export function delegateTargetFor(
  toolName: string,
  args: Record<string, unknown>,
): string | undefined {
  const field = DELEGATE_TARGET_ARGS[toolName];
  if (!field) return undefined;
  const value = args[field];
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim().toLowerCase();
  return trimmed.length > 0 ? trimmed : undefined;
}

const unkeyable = (why: string, ownerOnly = false): CallApprovalKeys => ({
  kind: 'unkeyable',
  why,
  ...(ownerOnly ? { ownerOnly: true } : {}),
});

/** The first path this call touches that sits inside Forge's own files. Checked
 *  before any key is built, because the wall is not a key question: a rule for the
 *  right folder must not answer a call that touches Forge's own guards. */
function firstOwnerOnlyPath(input: ApprovalKeyInput, ctx: ApprovalKeyContext): string | undefined {
  const candidates: string[] = [
    ...(input.mutationPaths ?? []),
    ...(input.outsideMutationPaths ?? []),
    ...(input.approvalTargets ?? []),
  ];
  const key = input.approvalKey ?? '';
  for (const prefix of [WRITE_KEY, 'secret:', RDELETE_KEY]) {
    if (key.startsWith(prefix)) candidates.push(key.slice(prefix.length));
  }
  for (const raw of candidates) {
    const resolved = keyPathOf(raw, ctx);
    if (!resolved) continue;
    if (ctx.ownerOnly.some((root) => pathInsideFolder(resolved, root, ctx))) return resolved;
  }
  return undefined;
}

/** Return the refusal reason, if any; targets must be inside a chat-held key.
 * Recursive-delete targets must be strictly inside and must not contain protected folders.
 */
function requirementProblem(req: ApprovalRequirement, ctx: ApprovalKeyContext): string | undefined {
  const invalid = validateRuleKey(req.key, ctx);
  if (invalid) return `the key this call needs cannot be allowed by a chat: ${invalid}`;
  const folderPrefix = req.key.startsWith(WRITE_KEY)
    ? WRITE_KEY
    : req.key.startsWith(RDELETE_KEY)
      ? RDELETE_KEY
      : undefined;
  if (folderPrefix === undefined) return undefined;
  const targets = req.targets ?? [];
  if (targets.length === 0) {
    return `the key ${req.key} names no target a folder rule could be checked against`;
  }
  const folder = keyPathOf(req.key.slice(req.key.indexOf(':') + 1), ctx);
  for (const target of targets) {
    const covered =
      folder &&
      (folderPrefix === RDELETE_KEY
        ? pathStrictlyInsideFolder(target, folder, ctx)
        : pathInsideFolder(target, folder, ctx));
    if (!covered) {
      return `a target this call touches (${target}) is outside the folder ${req.key} names`;
    }
    if (folderPrefix === RDELETE_KEY) {
      const guarded = holdsProtectedFolder(target, ctx);
      if (guarded) {
        return (
          `a target this call would delete (${target}) holds ${guarded}, which only the ` +
          'owner may delete'
        );
      }
    }
  }
  return undefined;
}

/** What one rule decided about this call: it vetoes the whole call, contributes
 *  one or more keys, or has nothing to say. A plain push contributes several at
 *  once — one per remote refspec — and every one must be covered. */
type RuleOutcome =
  | { kind: 'unkeyable'; reason: string }
  | { kind: 'require'; requirements: readonly ApprovalRequirement[] }
  | { kind: 'none' };

/** 2. The deny list: no key, except a recursive delete whose targets it could read,
 *  or a plain push whose gate named the remote refs it would send. */
function denyListRule(input: ApprovalKeyInput, denyList: boolean): RuleOutcome {
  if (!denyList) return { kind: 'none' };
  const key = input.approvalKey ?? '';
  if (key.startsWith(GITPUSH_KEY)) {
    const pushKeys = key
      .split(',')
      .map((part) => part.trim())
      .filter((part) => part.startsWith(GITPUSH_KEY));
    if (pushKeys.length === 0) {
      return {
        kind: 'unkeyable',
        reason:
          'the deny list called this push dangerous but named no remote ref, ' +
          'so it always asks the owner.',
      };
    }
    return { kind: 'require', requirements: pushKeys.map((pushKey) => ({ key: pushKey })) };
  }
  const targets = input.approvalTargets ?? [];
  if (!key.startsWith(RDELETE_KEY) || targets.length === 0) {
    return {
      kind: 'unkeyable',
      reason:
        'the deny list calls this command dangerous and cannot name a folder for it, ' +
        'so it always asks the owner.',
    };
  }
  return { kind: 'require', requirements: [{ key, targets }] };
}

/** 3. A card the untrusted flag raised, and nothing else did: the way out is the key. */
function taintRule(input: ApprovalKeyInput, denyList: boolean): RuleOutcome {
  if (denyList || input.exitGateKind !== 'taintGate') return { kind: 'none' };
  if (input.reachesOut === 'network') {
    const key = input.approvalKey ?? '';
    if (!key.startsWith(NET_KEY) && !key.startsWith(SECRET_NET_KEY)) {
      return {
        kind: 'unkeyable',
        reason:
          'this chat has taken in outside content, and this command reaches the network ' +
          'through more than one program or through a shell this matcher cannot read, ' +
          'so there is no single program to allow.',
      };
    }
    return { kind: 'require', requirements: [{ key }] };
  }
  if (input.reachesOut === 'cross_chat') {
    return { kind: 'require', requirements: [{ key: 'cross_chat' }] };
  }
  if (input.reachesOut === 'delegation') {
    const target = input.delegateTarget;
    if (!target) {
      return {
        kind: 'unkeyable',
        reason:
          'this call hands its task to another model without naming which one, so there ' +
          'is no target to allow.',
      };
    }
    return { kind: 'require', requirements: [{ key: `${DELEGATE_KEY}${target}` }] };
  }
  return {
    kind: 'unkeyable',
    reason: 'this card was raised for a way out that has no key.',
  };
}

/**
 * 4. The tool's own gate: its own key if it set one, else a tool key only for a
 * call that is not dangerous and has no gate kind of its own. A `denyList` call
 * is skipped here because its key, if it has one, was already answered above —
 * adding it twice would ask the owner to allow the same thing twice.
 */
function toolGateRule(input: ApprovalKeyInput, denyList: boolean): RuleOutcome {
  if (!input.toolGate || denyList) return { kind: 'none' };
  const key = input.approvalKey;
  if (key !== undefined && key.length > 0) {
    return {
      kind: 'require',
      requirements: [
        {
          key,
          ...(input.approvalTargets && input.approvalTargets.length > 0
            ? { targets: input.approvalTargets }
            : {}),
        },
      ],
    };
  }
  if (!input.dangerous && input.approvalGateKind === undefined) {
    return { kind: 'require', requirements: [{ key: `${TOOL_KEY}${input.toolName}` }] };
  }
  return {
    kind: 'unkeyable',
    reason:
      'this gate called itself dangerous without naming the folder, host or file it is ' +
      'asking about, so it fails closed and asks the owner every time.',
  };
}

/** 5. A write outside the workspace: the folder the owner sanctioned, else the
 *  parent folder of the paths — the folder the card names. */
function outsideWorkspaceRule(input: ApprovalKeyInput, ctx: ApprovalKeyContext): RuleOutcome {
  if (!input.outsideWorkspace || input.declaredSafe) return { kind: 'none' };
  const paths = input.outsideMutationPaths ?? [];
  if (paths.length === 0) {
    return {
      kind: 'unkeyable',
      reason: 'this call writes outside the workspace without naming a path.',
    };
  }
  const root = sanctionedRootFor(paths, ctx) ?? commonFolderOf(paths, ctx);
  if (!root) {
    return {
      kind: 'unkeyable',
      reason:
        'the paths this call writes have no single parent folder, so there is no folder ' +
        'a chat rule could name.',
    };
  }
  return { kind: 'require', requirements: [{ key: `${WRITE_KEY}${root}`, targets: paths }] };
}

/**
 * The keys this call needs, in the plan §2 order.
 *
 * One pass, five rules: the walls first, then the deny list, then the flagged
 * exit, then the tool's own gate, then the write outside the workspace. Each rule
 * that applies contributes one requirement, and any part that has no key makes the
 * whole call `unkeyable` — a call is never half-keyed, because answering half a
 * card and running it would run the half nobody answered.
 */
export function approvalKeysFor(
  input: ApprovalKeyInput,
  ctx: ApprovalKeyContext,
): CallApprovalKeys {
  // 1. The walls, ahead of everything.
  const wall = firstOwnerOnlyPath(input, ctx);
  if (wall) {
    return unkeyable(
      `${wall} is inside Forge's own files, which only the owner may change: no key, ` +
        'no Clanker and no policy rule reaches past it.',
      true,
    );
  }

  const denyList = input.approvalGateKind === 'denyList' || input.exitGateKind === 'denyList';
  const requirements: ApprovalRequirement[] = [];
  for (const outcome of [
    denyListRule(input, denyList),
    taintRule(input, denyList),
    toolGateRule(input, denyList),
    outsideWorkspaceRule(input, ctx),
  ]) {
    if (outcome.kind === 'unkeyable') return unkeyable(outcome.reason);
    if (outcome.kind === 'require') requirements.push(...outcome.requirements);
  }

  if (requirements.length === 0) {
    return unkeyable(
      'nothing in this call has a key the owner could allow, so it asks every time.',
    );
  }
  for (const req of requirements) {
    const problem = requirementProblem(req, ctx);
    if (problem) return unkeyable(problem);
  }
  // Deduped by key, so a call whose rules agree on one key is one requirement: the
  // owner is asked to allow one thing, and the `gate` row names one key.
  const unique = requirements.filter(
    (req, index) => requirements.findIndex((other) => other.key === req.key) === index,
  );
  return { kind: 'keyed', requirements: unique };
}

/** The keys a call needs, joined for the `approval_key` column of the `gate` row. */
export function approvalKeysText(requirements: readonly ApprovalRequirement[]): string {
  return requirements.map((req) => req.key).join(',');
}
