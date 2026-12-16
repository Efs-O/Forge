import * as os from 'os';
import type { ToolCall } from '../../llm/types';
import type { RegisteredTool, ToolApprovalMetadata, ToolRegistry } from '../../tools/ToolRegistry';
import type { ExfilTaintStore } from '../../tools/exfilTaint';
import { isDangerousDelete } from './deletePreview';
import { resolveWorkspacePath, pathIsInWorkspace } from '../../util/WorkspacePaths';
import type { OwnerOnlySet } from '../../tools/ownerPaths';
import {
  isOpenForgeWriteTarget,
  isForgeSkillsWriteTarget,
  isPolicyEditTarget,
  SKILL_WRITE_REASON,
  POLICY_WRITE_REASON,
  POLICY_EDIT_RULE,
} from '../../tools/ownerPathsOpen';
import { normalizePathForMatch } from '../../tools/secretPaths';
import { decideUntrustedExit, type UntrustedExitInput } from './untrustedExitPolicy';
import { unattendedConversations } from '../../chat/unattendedConversations';
import type { ToolDispatchRoundContext } from '../toolDispatch/toolDispatchTypes';

export type CachedToolApproval =
  | { kind: 'value'; metadata: ToolApprovalMetadata | undefined }
  | { kind: 'error'; error: unknown };

export interface ToolApprovalEvaluation {
  approvalMetadata: ToolApprovalMetadata | undefined;
  isDangerous: boolean;
  mutationPaths: string[];
  outsideMutationPaths: string[];
  exitInput: UntrustedExitInput;
  exitVerdict: ReturnType<typeof decideUntrustedExit>;
  /** The rule the model gets when the owner rejects THIS card, or undefined when
   *  the card carries no one-off rule. Only the policy edit has one today. */
  declineAlternative?: string | undefined;
}

/** Paths in the explicitly open Forge memory/skill areas, and the policy file
 *  itself, do not need an outside-workspace card. */
export function isMutationPathOutsideWorkspace(filePath: string, ownerSet: OwnerOnlySet): boolean {
  const normalized = normalizePathForMatch(filePath, ownerSet.platform);
  return (
    !pathIsInWorkspace(filePath) &&
    !isOpenForgeWriteTarget(normalized, ownerSet) &&
    // The policy file is sanctioned exactly like the open areas: its own card
    // carries the answer, so it must not also raise the outside-workspace flag.
    !isPolicyEditTarget(normalized, ownerSet)
  );
}

/** The environment these two questions are asked with: the owner's own home, on
 *  this OS, with no roots — the open areas are built in, not configured. */
function forgeOwnerSet(): OwnerOnlySet {
  return { roots: [], home: os.homedir(), platform: process.platform };
}

function outsideWorkspaceMutationPaths(paths: readonly string[]): string[] {
  const ownerSet = forgeOwnerSet();
  return paths.filter((filePath) => isMutationPathOutsideWorkspace(filePath, ownerSet));
}

/** A write that lands in `~/.forge/skills`, whatever else the call touches. */
function writesForgeSkill(paths: readonly string[]): boolean {
  const ownerSet = forgeOwnerSet();
  return paths.some((filePath) =>
    isForgeSkillsWriteTarget(normalizePathForMatch(filePath, ownerSet.platform), ownerSet),
  );
}

/** The card a skill write owes the owner, layered on whatever the tool's own gate
 *  said, so a tool that already raised a card keeps its detail and gate kind.
 *
 * `approvalKey` and `approvalTargets` go, because the call no longer asks the
 * thing that key describes: with no key and `dangerous` set, `approvalKeysFor`
 * fails closed, so the card carries no offer and Clanker and an unattended run
 * both leave it to the owner. `cardTextOnly` goes for the same reason in reverse:
 * it means "no gate", and this is one. */
function skillWriteGate(
  metadata: ToolApprovalMetadata | undefined,
  mutationPaths: readonly string[],
): ToolApprovalMetadata | undefined {
  if (!writesForgeSkill(mutationPaths)) return metadata;
  const base: ToolApprovalMetadata = { ...(metadata ?? {}) };
  delete base.approvalKey;
  delete base.approvalTargets;
  delete base.cardTextOnly;
  return { ...base, dangerous: true, clankerStop: true, cardReason: SKILL_WRITE_REASON };
}

/** A write that lands on the policy file itself, whatever else the call touches. */
function writesForgePolicy(paths: readonly string[]): boolean {
  const ownerSet = forgeOwnerSet();
  return paths.some((filePath) =>
    isPolicyEditTarget(normalizePathForMatch(filePath, ownerSet.platform), ownerSet),
  );
}

/** The card a policy write owes the owner, layered on whatever the tool's own
 *  gate and the skills gate said, for the same reasons `skillWriteGate` gives:
 *  no key, no targets, no `cardTextOnly`, `dangerous` and `clankerStop` set, so
 *  "Allow for this chat", "Always in this project" and Clanker all leave it to
 *  the owner, and an unattended run refuses it. */
function policyWriteGate(
  metadata: ToolApprovalMetadata | undefined,
  mutationPaths: readonly string[],
): ToolApprovalMetadata | undefined {
  if (!writesForgePolicy(mutationPaths)) return metadata;
  const base: ToolApprovalMetadata = { ...(metadata ?? {}) };
  delete base.approvalKey;
  delete base.approvalTargets;
  delete base.cardTextOnly;
  return { ...base, dangerous: true, clankerStop: true, cardReason: POLICY_WRITE_REASON };
}

export async function readToolApprovalMetadata(
  reg: RegisteredTool,
  args: Record<string, unknown>,
  convId: string | undefined,
  exfilTaint?: ExfilTaintStore,
): Promise<CachedToolApproval> {
  try {
    const metadata = await reg.approval?.(
      args,
      convId
        ? {
            conversationId: convId,
            ...(exfilTaint ? { exfilTaint } : {}),
          }
        : undefined,
    );
    return { kind: 'value', metadata };
  } catch (error) {
    return { kind: 'error', error };
  }
}

function resolveApprovalMetadata(
  reg: RegisteredTool,
  context: ToolDispatchRoundContext,
  cached: Extract<CachedToolApproval, { kind: 'value' }>,
  mutationPaths: readonly string[],
) {
  const unattendedGate =
    reg.unattendedGate !== undefined &&
    context.convId !== undefined &&
    unattendedConversations.has(context.convId)
      ? reg.unattendedGate
      : undefined;
  return policyWriteGate(
    skillWriteGate(cached.metadata ?? unattendedGate, mutationPaths),
    mutationPaths,
  );
}

/** Shared by the serial path and parallel-read preflight so the gate cannot drift. */
export function evaluateToolApproval(
  tc: ToolCall,
  reg: RegisteredTool,
  args: Record<string, unknown>,
  context: ToolDispatchRoundContext,
  cached: CachedToolApproval,
  toolRegistry: ToolRegistry,
): ToolApprovalEvaluation {
  if (cached.kind === 'error') throw cached.error;
  const rawMutationPaths = reg.mutation?.paths(args) ?? [];
  const mutationPaths = rawMutationPaths.map((filePath) => resolveWorkspacePath(filePath));
  const approvalMetadata = resolveApprovalMetadata(reg, context, cached, mutationPaths);
  const isDangerous =
    approvalMetadata?.dangerous ?? (tc.function.name === 'delete_file' && isDangerousDelete(args));
  const outsideMutationPaths = outsideWorkspaceMutationPaths(mutationPaths);
  const exitInput: UntrustedExitInput = {
    toolName: tc.function.name,
    dangerous: isDangerous,
    toolGate: approvalMetadata !== undefined && approvalMetadata.cardTextOnly !== true,
    outsideWorkspace: outsideMutationPaths.length > 0,
    declaredSafe: reg.autoApprove === true || reg.autoApproveIf?.(args) === true,
    reachesOut: approvalMetadata?.reachesOut ?? reg.reachesOut ?? 'none',
    untrustedContent:
      toolRegistry.exfilTaint?.carriesUntrustedContent(
        context.convId,
        context.modelContext?.conversation,
        toolRegistry,
      ) ?? false,
    readSecret: toolRegistry.exfilTaint?.hasConversationReadSecret(context.convId) ?? false,
  };
  return {
    approvalMetadata,
    isDangerous,
    mutationPaths,
    outsideMutationPaths,
    exitInput,
    exitVerdict: decideUntrustedExit(exitInput),
    declineAlternative: writesForgePolicy(mutationPaths) ? POLICY_EDIT_RULE : undefined,
  };
}
