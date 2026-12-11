/**
 * Whether a recursive shell delete can be answered by `delete_file` instead of an
 * owner card: only when every target sits inside a folder `delete_file` accepts.
 *
 * This is the gate layer's half of the `clankerRedirect` contract. The deny-list
 * rule cannot see where its targets are — it reads tokens — so it marks the
 * redirect as a candidate and this file decides. A target outside both the
 * workspace and `extra_file_roots` keeps the owner card: redirecting it would
 * dead-end on `delete_file`'s own refusal, which trades a card the owner could
 * answer for a round the model cannot.
 *
 * `pathIsInWorkspace` is not this question: it ignores `extra_file_roots`, and a
 * folder the owner put in that list is exactly as safe for `delete_file` as one
 * inside the workspace. The comparison goes through the shared approval-key
 * matcher, so the boundary is the same one `approvalKeysFor` answers with.
 */
import { pathInsideFolder, type ApprovalKeyContext } from '../approval/approvalKeyGrammar';

export interface DeleteContainmentContext {
  workspaceRoot: string | undefined;
  /** config.yaml `extra_file_roots`, absolute. */
  extraFileRoots: readonly string[];
  platform: NodeJS.Platform;
  home: string;
}

/** The folders `delete_file` will accept a path inside: the window's workspace
 *  root plus every root the owner sanctioned. An unset workspace contributes
 *  nothing, so with no folder open nothing is ever considered contained. */
export function containmentContextFor(context: DeleteContainmentContext): string[] {
  return [context.workspaceRoot, ...context.extraFileRoots].filter(
    (root): root is string => typeof root === 'string' && root.trim().length > 0,
  );
}

/** True when every target sits inside one of the folders `delete_file` accepts.
 *  An empty target list is not containment: a delete that names nothing cannot be
 *  checked, so it keeps its card. */
export function allTargetsContained(targets: readonly string[], context: DeleteContainmentContext) {
  const roots = containmentContextFor(context);
  if (targets.length === 0 || roots.length === 0) return false;
  const keyContext: ApprovalKeyContext = {
    platform: context.platform,
    home: context.home,
    workspaceRoot: context.workspaceRoot,
    ownerOnly: [],
    extraFileRoots: context.extraFileRoots,
  };
  return targets.every((target) =>
    roots.some((root) => pathInsideFolder(target, root, keyContext)),
  );
}
