/**
 * The chat-rule DECISION: what one gated call gets, read from the rules this chat
 * already holds, and the two writes that follow the owner's click (`allow`,
 * `always`). The rules themselves — what may be stored, the fetch-store split for
 * `net:`, what clears them — stay in `../../approval/chatApprovalRules`, which this
 * module reads and never answers to; the split is storage vs. the per-call verdict
 * that reads it.
 */
import { unattendedConversations } from '../../chat/unattendedConversations';
import { describeApprovalKeys } from '../../approval/approvalKeyWords';
import {
  approvalPolicyDecision,
  type AlwaysApprovalWriteResult,
} from '../../approval/approvalPolicyRules';
import { createApprovalPolicySession } from './approvalPolicySession';
import type { ApprovalOffer } from './approvalMessages';
import type { ForgeConfig } from '../../config/types';
import type { ToolApprovalMetadata } from '../../tools/toolContract';
import type { ToolApprovalAutoApprovedEvent } from './toolApprovalEvents';
import type { UntrustedExitVerdict, ExitKind } from './untrustedExitPolicy';
import {
  GITPUSH_TAG_KEY,
  approvalKeysFor,
  approvalKeysText,
  delegateTargetFor,
  type ApprovalKeyInput,
} from '../../approval/approvalKey';
import { allowForChat, approvalEnvFor, coveredByChatRules } from '../../approval/chatApprovalRules';
import { sanctionedRootFor } from '../../approval/approvalKeyGrammar';
import type { ConversationRuntime } from '../conversation/sessionTypes';

/**
 * Everything the chat-rule decision needs about one gated call — in the shape
 * `ToolDispatch` already has it, so the dispatch stays a lookup and every rule that
 * decides whether a card may be skipped lives here.
 */
export interface ChatRuleCall {
  toolName: string;
  args: Record<string, unknown>;
  /** The tool's own gate called this dangerous. */
  dangerous: boolean;
  /** The tool's own gate wants the owner to see this call.
   *  (`approvalMetadata !== undefined && !cardTextOnly`.) */
  toolGate: boolean;
  outsideWorkspace: boolean;
  declaredSafe: boolean;
  reachesOut: ExitKind;
  /** The metadata the tool's gate returned, whatever it knows about this call. */
  approvalMetadata: ToolApprovalMetadata | undefined;
  /** The card rule's verdict for this call, which says whether the flag or a gate
   *  raised the card being skipped. */
  exitVerdict: UntrustedExitVerdict;
  mutationPaths: readonly string[];
  outsideMutationPaths: readonly string[];
  conversationId: string;
  conversation: ConversationRuntime | undefined;
}

/** Queue outcome: `answered` bypasses the card, and `offer` adds chat/project rules.
 * `undefined` leaves the queue to apply the Clanker stop filter and card behavior.
 */
export type ChatRuleDecision =
  | { kind: 'answered'; key?: string }
  | { kind: 'offer'; offer: ApprovalOffer; alwaysInProject?: ApprovalOffer }
  | { kind: 'policy-denied'; allowPath: string; key: string }
  | { kind: 'unattended-outside-refusal' };

/** A key an "Allow for this chat" click could not store, with the reason it
 *  refused it — reported to the owner, because the call ran either way and a rule
 *  that did not land means the next identical call asks again.
 */
interface ChatRuleAllowFailure {
  key: string;
  reason: string;
}

/** The seam, in both directions: `decide` answers a card about to open from the
 *  rules this chat already holds, and `allow` stores the keys the card offered when
 *  the owner clicked. Both read the same environment and the same conversation
 *  record, which is what makes the answer a card shows and the rule the click writes
 *  one fact read twice rather than two facts that can disagree.
 */
export interface ChatRuleApproval {
  decide(call: ChatRuleCall): ChatRuleDecision | undefined;
  /** Read the same chat-scoped flag for tool behavior that is not an approval card. */
  isClankerEnabled?(conversationId: string): boolean;
  /** Store each offered key as this chat's rule and save the chat. Returns the keys
   *  it refused, which should be none (`decide` validated them before the card was
   *  built) and is shown to the owner when it is not.
   */
  allow(conversationId: string, keys: readonly string[]): readonly ChatRuleAllowFailure[];
  /** Persist the owner's separate "Always in this project" click. */
  always(keys: readonly string[]): AlwaysApprovalWriteResult;
  /** Configured `extra_file_roots` for this window, if known. */
  extraFileRoots?(): readonly string[];
}

/** The key input for one gated call, read from the pieces `ToolDispatch` handed
 *  over. `delegateTarget` comes from the argument that names the target agent, so
 *  the dispatch does not have to know which tool names its target where. */
function keyInputFor(call: ChatRuleCall): ApprovalKeyInput {
  const metadata = call.approvalMetadata;
  const delegateTarget = delegateTargetFor(call.toolName, call.args);
  return {
    toolName: call.toolName,
    dangerous: call.dangerous,
    toolGate: call.toolGate,
    outsideWorkspace: call.outsideWorkspace,
    declaredSafe: call.declaredSafe,
    reachesOut: call.reachesOut,
    ...(metadata?.approvalKey !== undefined ? { approvalKey: metadata.approvalKey } : {}),
    ...(metadata?.approvalTargets !== undefined
      ? { approvalTargets: metadata.approvalTargets }
      : {}),
    ...(metadata?.gateKind !== undefined ? { approvalGateKind: metadata.gateKind } : {}),
    ...(call.exitVerdict.gateKind !== undefined ? { exitGateKind: call.exitVerdict.gateKind } : {}),
    ...(delegateTarget !== undefined ? { delegateTarget } : {}),
    mutationPaths: call.mutationPaths,
    outsideMutationPaths: call.outsideMutationPaths,
  };
}

type CreateChatRuleApprovalOptions = {
  getConfig?: () => ForgeConfig | undefined;
  workspaceRoot?: string;
  configPath?: string;
  /** The home and platform to judge keys against. Absent: this machine's, which is
   *  what a window has; injectable so a test can pin a win32 home without running on
   *  Windows. */
  home?: string;
  platform?: NodeJS.Platform;
  /** Whether THIS chat has Clanker on, read from the queue that owns the flag
   *  (`ToolApprovalService.getClankerMode`) so both decision points see one answer.
   *  Absent: no chat has it, which is what a window with nothing armed has, and what
   *  a test that arms one replaces. */
  clankerMode?: (conversationId: string) => boolean;
  recordAutoGate(event: ToolApprovalAutoApprovedEvent): void;
  /** The conversation whose record these rules live on, read when a click writes
   *  them. Absent: this window has no records to write — the shape a window that has
   *  loaded no conversations has, and the shape a test that hands in its own chat
   *  replaces. */
  lookup?: (conversationId: string) => ConversationRuntime | undefined;
  /** Save the chat whose rules just changed. `allow` calls it once per click: a rule
   *  no save carried is a rule a reload forgets, and a rule the owner clicked that a
   *  reload forgot asks for its card again — which fails closed, the way plan §7 says
   *  a lost save must.
   */
  persist?: (conversationId: string) => void;
  /** Present only when this chat has a workspace and ConfigWriter is wired. */
  writeAlways?: (keys: readonly string[]) => AlwaysApprovalWriteResult;
};

type ApprovalEnv = ReturnType<typeof approvalEnvFor>;
type ApprovalPolicySession = ReturnType<typeof createApprovalPolicySession>;

function canClankerAnswer(
  options: CreateChatRuleApprovalOptions,
  call: Parameters<ChatRuleApproval['decide']>[0],
  keyInput: ReturnType<typeof keyInputFor>,
  unattended: boolean,
): boolean {
  return (
    !unattended &&
    options.clankerMode?.(call.conversationId) === true &&
    keyInput.approvalGateKind !== 'denyList' &&
    keyInput.exitGateKind !== 'denyList' &&
    call.approvalMetadata?.clankerStop !== true &&
    call.approvalMetadata?.secretReadTaint !== true &&
    !(call.exitVerdict.flaggedBy === 'secret' && call.reachesOut !== 'none')
  );
}

function recordChatRuleAnswer(
  options: CreateChatRuleApprovalOptions,
  call: Parameters<ChatRuleApproval['decide']>[0],
  answeredBy: 'policy_rule' | 'chat_rule' | 'clanker',
  approvalKey: string | undefined,
): void {
  options.recordAutoGate({
    toolName: call.toolName,
    ...(call.approvalMetadata?.detail ? { detail: call.approvalMetadata.detail } : {}),
    conversationId: call.conversationId,
    ...(call.dangerous ? { dangerous: true } : {}),
    ...(approvalKey !== undefined ? { approvalKey } : {}),
    answeredBy,
  });
}

function policyDeniedResult(
  conversationId: string,
  policy: ReturnType<typeof approvalPolicyDecision>,
  approvalKey: string,
): ReturnType<ChatRuleApproval['decide']> {
  const job = unattendedConversations.jobMeta(conversationId);
  return {
    kind: 'policy-denied',
    allowPath:
      policy.kind === 'denied'
        ? policy.allowPath
        : job
          ? `approvals.jobs.${job.jobId}.allow`
          : 'approvals.unattended_bus.allow',
    key: approvalKey,
  };
}

function isUnapprovedOutsideOnlyCall(
  call: Parameters<ChatRuleApproval['decide']>[0],
  ctx: ApprovalEnv['ctx'],
): boolean {
  return (
    !call.dangerous &&
    !call.toolGate &&
    call.exitVerdict.gateKind !== 'taintGate' &&
    call.outsideWorkspace &&
    call.outsideMutationPaths.length > 0 &&
    sanctionedRootFor(call.outsideMutationPaths, ctx) === undefined
  );
}

function decideChatRuleCall(
  options: CreateChatRuleApprovalOptions,
  env: (workspaceRoot?: string) => ApprovalEnv,
  policySession: ApprovalPolicySession,
  call: Parameters<ChatRuleApproval['decide']>[0],
): ReturnType<ChatRuleApproval['decide']> {
  const { ctx, config } = env(call.conversation?.workFolder ?? options.workspaceRoot);
  const keyInput = keyInputFor(call);
  const keys = approvalKeysFor(keyInput, ctx);
  const unattended = unattendedConversations.has(call.conversationId);
  // The owner-only wall is the first result from approvalKeysFor, before any
  // policy or Clanker lookup. Keep that ordering even for a keyless call.
  if (keys.kind === 'unkeyable' && keys.ownerOnly) return undefined;
  const clankerMayAnswer = canClankerAnswer(options, call, keyInput, unattended);
  if (keys.kind !== 'keyed') {
    if (!clankerMayAnswer) return undefined;
    // An unkeyable call has no key text, so its answer carries none.
    recordChatRuleAnswer(options, call, 'clanker', undefined);
    return { kind: 'answered' };
  }
  const approvalKey = approvalKeysText(keys.requirements);
  const policy = approvalPolicyDecision(
    policySession.rulesFor(config?.approvals),
    keys.requirements,
    ctx,
    options.workspaceRoot,
    unattended,
    unattendedConversations.jobMeta(call.conversationId)?.jobId,
  );
  if (policy.kind === 'allowed') {
    recordChatRuleAnswer(options, call, 'policy_rule', approvalKey);
    return { kind: 'answered', key: approvalKey };
  }
  if (unattended) {
    return isUnapprovedOutsideOnlyCall(call, ctx)
      ? { kind: 'unattended-outside-refusal' }
      : policyDeniedResult(call.conversationId, policy, approvalKey);
  }
  if (coveredByChatRules(call.conversation, call.conversationId, keys, ctx, config)) {
    recordChatRuleAnswer(options, call, 'chat_rule', approvalKey);
    return { kind: 'answered', key: approvalKey };
  }
  const denyList = keyInput.approvalGateKind === 'denyList' || keyInput.exitGateKind === 'denyList';
  if (clankerMayAnswer && !denyList) {
    recordChatRuleAnswer(options, call, 'clanker', approvalKey);
    return { kind: 'answered', key: approvalKey };
  }
  const offered = keys.requirements.map((requirement) => requirement.key);
  const offer = { keys: offered, label: describeApprovalKeys(offered) };
  // "Always in this project" is a standing rule, and a `v*` tag push runs
  // `.github/workflows/publish.yml` and publishes a release, so a tag key never
  // becomes one (owner decision 2026-12-15: tag pushes stay "Allow for this
  // chat" only). A card mixing branch and tag keys offers chat only; every other key
  // keeps the standing-rule offer.
  const standingEligible = !offered.some((key) => key.startsWith(GITPUSH_TAG_KEY));
  return {
    kind: 'offer',
    offer,
    ...(options.workspaceRoot && options.configPath && options.writeAlways && standingEligible
      ? { alwaysInProject: offer }
      : {}),
  };
}

function allowChatRuleKeys(
  options: CreateChatRuleApprovalOptions,
  env: (workspaceRoot?: string) => ApprovalEnv,
  conversationId: string,
  offeredKeys: readonly string[],
): ChatRuleAllowFailure[] {
  const conversation = options.lookup?.(conversationId);
  if (!conversation) {
    // A chat this window cannot see has no record to write the rule on, so the
    // click still runs the call it approved and reports why the rule did not.
    return offeredKeys.map((key) => ({
      key,
      reason: 'this window has no record for this chat, so the rule was not stored',
    }));
  }
  const { ctx } = env(conversation.workFolder ?? options.workspaceRoot);
  const failures: ChatRuleAllowFailure[] = [];
  for (const key of offeredKeys) {
    const reason = allowForChat(conversation, conversationId, key, ctx);
    if (reason) failures.push({ key, reason });
  }
  options.persist?.(conversationId);
  return failures;
}

/** Resolve pre-card answers for attended chats; unattended runs never use chat rules or Clanker.
 * Clanker still refuses deny-list, owner-only, marked-destructive, and secret-read egress calls.
 * Keep rule validation in this environment so cards cannot offer keys the store rejects.
 */
export function createChatRuleApproval(options: CreateChatRuleApprovalOptions): ChatRuleApproval {
  const env = (workspaceRoot = options.workspaceRoot) =>
    approvalEnvFor({
      ...(options.getConfig ? { getConfig: options.getConfig } : {}),
      ...(workspaceRoot !== undefined ? { workspaceRoot } : {}),
      ...(options.configPath !== undefined ? { configPath: options.configPath } : {}),
      ...(options.home !== undefined ? { home: options.home } : {}),
      ...(options.platform !== undefined ? { platform: options.platform } : {}),
    });
  const policySession = createApprovalPolicySession({
    ...(options.workspaceRoot ? { workspaceRoot: options.workspaceRoot } : {}),
    ...(options.getConfig ? { getConfig: options.getConfig } : {}),
  });
  return {
    isClankerEnabled: (conversationId) => options.clankerMode?.(conversationId) === true,
    decide: (call) => decideChatRuleCall(options, env, policySession, call),
    allow: (conversationId, offeredKeys) =>
      allowChatRuleKeys(options, env, conversationId, offeredKeys),
    always: (keys) => {
      const result = options.writeAlways?.(keys) ?? {
        kind: 'failed' as const,
        message: 'Always in this project is unavailable for this chat.',
      };
      if (result.kind === 'written') policySession.rememberWritten(keys);
      return result;
    },
    extraFileRoots: () => options.getConfig?.()?.extra_file_roots ?? [],
  };
}
