/** Stores per-chat approval rules on the conversation; host approvals are rehydrated into the live fetch store after reload. */
import * as os from 'os';
import {
  approvedHostsFor,
  clearConversationHostApprovals,
  hostApprovedForChat,
  markHostApproved,
} from '../tools/fetchHostApprovals';
import { ownerOnlySetFor } from '../tools/ownerPaths';
import { openForgeFileRoots } from '../tools/ownerPathsOpen';
import { describeApprovalKeys } from './approvalKeyWords';
import type { ForgeConfig } from '../config/types';
import {
  NET_KEY,
  NET_PROG_KEY,
  ruleCovers,
  validateRuleKey,
  type ApprovalKeyContext,
  type CallApprovalKeys,
} from './approvalKey';
import type { ConversationRuntime } from '../sidebar/conversation/sessionTypes';

/** Environment for `approvalKey.ts`: this window's config, workspace and owner-only roots.
 *
 *  This is the impure half of the key story on purpose — `approvalKey.ts` itself
 *  reads nothing, so the same code answers for a chat rule today and for
 *  `policy.yaml` in phase 4. `os.homedir()` and `process.platform` are read here
 *  because they are the machine, not the chat, and a test injects its own.
 */
export function approvalEnvFor(options: {
  getConfig?: () => ForgeConfig | undefined;
  workspaceRoot?: string;
  home?: string;
  platform?: NodeJS.Platform;
  /** The config file this window actually loads, so the owner-only root set is the
   *  one this window has (`ownerPaths.ts` asks whether the policy file exists). */
  configPath?: string;
}): { ctx: ApprovalKeyContext; config: ForgeConfig | undefined } {
  const config = options.getConfig?.();
  const platform = options.platform ?? process.platform;
  const home = options.home ?? os.homedir();
  const workspaceRoot = options.workspaceRoot;
  const set = ownerOnlySetFor({
    ...(workspaceRoot !== undefined ? { workspaceRoot } : {}),
    home,
    platform,
    ...(options.configPath !== undefined ? { configPath: options.configPath } : {}),
  });
  return {
    ctx: {
      platform,
      home,
      workspaceRoot,
      ownerOnly: set.roots,
      extraFileRoots: [...(config?.extra_file_roots ?? []), ...openForgeFileRoots(home)],
    },
    config,
  };
}

/** Has this chat already been allowed every key this call needs?
 *
 *  False for `unkeyable`. The caller applies Clanker's separate stop filter to
 *  those calls: non-protected ones are answered, while the deny list and owner-only
 *  wall remain in force. A `net:<host>` requirement is answered from the fetch
 *  store (so `fetch.allowed_hosts` counts too); every other key is matched against
 *  the chat's rules with `ruleCovers`, which refuses a rule that is not a legal key.
 */
export function coveredByChatRules(
  conversation: ConversationRuntime | undefined,
  conversationId: string | undefined,
  keys: CallApprovalKeys,
  ctx: ApprovalKeyContext,
  config: ForgeConfig | undefined,
): boolean {
  if (keys.kind !== 'keyed' || keys.requirements.length === 0) return false;
  const rules = conversation?.approval_rules ?? [];
  const hostApproved = hostApprovedForChat(config, conversationId);
  return keys.requirements.every((requirement) => {
    const key = requirement.key;
    if (key.startsWith(NET_PROG_KEY))
      return rules.some((rule) => ruleCovers(rule, requirement, ctx));
    if (key.startsWith(NET_KEY)) {
      const host = key.slice(NET_KEY.length);
      if (validateRuleKey(key, ctx) !== undefined) return false;
      return hostApproved(host);
    }
    return rules.some((rule) => ruleCovers(rule, requirement, ctx));
  });
}

/** Record a chat rule after validation and deduplicate existing keys; return a refusal reason.
 * Persist `net:<host>` in the fetch store and chat record; keep `net:prog:` in the record only.
 * The caller owns saving the conversation.
 */
export function allowForChat(
  conversation: ConversationRuntime,
  conversationId: string | undefined,
  key: string,
  ctx: ApprovalKeyContext,
): string | undefined {
  const value = key.trim();
  const invalid = validateRuleKey(value, ctx);
  if (invalid) return invalid;
  const rules = conversation.approval_rules ?? [];
  const already = rules.some((stored) => stored.trim().toLowerCase() === value.toLowerCase());
  // `net:prog:` is a program, not a host, and the fetch store has no idea what a
  // program is: only the plain `net:<host>` form goes there, and only that form
  // needs the durable copy below.
  if (!value.startsWith(NET_PROG_KEY) && value.startsWith(NET_KEY)) {
    markHostApproved(conversationId, value.slice(NET_KEY.length).toLowerCase());
    if (!already) conversation.approval_rules = [...rules, value];
    return undefined;
  }
  if (already) return undefined;
  conversation.approval_rules = [...rules, value];
  return undefined;
}

/** Rebuild the live approved-host set from persisted `net:` rules when a chat loads.
 * Add recorded hosts only; ordinary Approve clicks are session-local and must be forgotten on reload.
 */
export function seedChatHostApprovals(conversation: ConversationRuntime): void {
  for (const rule of conversation.approval_rules ?? []) {
    const value = rule.trim();
    if (!value.startsWith(NET_KEY) || value.startsWith(NET_PROG_KEY)) continue;
    const host = value.slice(NET_KEY.length).toLowerCase();
    if (host.length > 0) markHostApproved(conversation.id, host);
  }
}

/** Drop this chat's rules: `/clear`, Reset approvals, a new chat, a deleted chat.
 *  Written as an empty list rather than deleted, so the open-chat signature sees
 *  the change and the save cannot skip it. */
export function clearChatRules(conversation: ConversationRuntime): void {
  conversation.approval_rules = [];
}

/** Reset approvals for one chat: its rules AND the hosts it approved, because a
 *  `net:` host is a rule the owner was shown and clicked, and clearing half of it
 *  would leave the fetch gate answering a card the owner just took away. Clanker
 *  is NOT touched — turning the mode off revokes nothing (plan §4), and Reset is
 *  the only thing that clears rules. Used by `/approvals reset`, the sessions
 *  panel's `Reset approvals` and the remote command, so all three clear the same
 *  set. Does not save: the caller owns the write, as everywhere else.
 */
export function resetChatApprovals(conversation: ConversationRuntime): void {
  clearChatRules(conversation);
  clearConversationHostApprovals(conversation.id);
}

/** Every rule this chat holds, for `/approvals` (phase 3) and for the tests. */
export function chatRules(conversation: ConversationRuntime): readonly string[] {
  return conversation.approval_rules ?? [];
}

/** The rules visible to the owner for this chat, including host approvals held
 *  in the existing fetch-host store. */
export function approvalLinesForChat(
  conversationId: string,
  conversation: ConversationRuntime,
): string[] {
  const keys = new Set([
    ...chatRules(conversation),
    ...approvedHostsFor(conversationId).map((host) => `${NET_KEY}${host}`),
  ]);
  return [...keys]
    .sort((left, right) => left.localeCompare(right))
    .map((key) => `${describeApprovalKeys([key])}  (${key})`);
}
