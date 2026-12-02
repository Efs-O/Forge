import * as path from 'path';
import { currentWorkFolder } from '../util/workFolderScope';
import { defaultWorkspaceRoot, windowWorkspaceRoot } from '../util/WorkspacePaths';
import { isPathInside } from '../util/pathContainment';
import type { RegisteredTool } from './ToolRegistry';

/** Return the work-folder refusal when a supplied path targets the window's folder. */
export function workFolderPathRefusal(
  supplied: string,
  resolvedOverride?: string,
): string | undefined {
  const workFolder = currentWorkFolder();
  const windowRoot = windowWorkspaceRoot();
  const base = defaultWorkspaceRoot();
  if (!workFolder || !windowRoot || !base) return undefined;
  const requested = supplied.trim();
  if (!requested) return undefined;
  const resolved = resolvedOverride
    ? path.resolve(resolvedOverride)
    : path.resolve(base, requested);
  if (!isPathInside(windowRoot, resolved) || isPathInside(workFolder, resolved)) return undefined;
  return `This chat works in ${workFolder}; ${supplied} is in the window's folder, which belongs to another agent.`;
}

/** Refuse writes into the window's folder before a card or handler can run. */
export function applyWorkFolderWriteGuard(tool: RegisteredTool): RegisteredTool {
  const refusalFor = (args: Record<string, unknown>): string | undefined => {
    let paths: unknown;
    try {
      paths = tool.mutation?.paths(args);
    } catch {
      return undefined;
    }
    if (!Array.isArray(paths)) return undefined;
    for (const candidate of paths) {
      if (typeof candidate !== 'string') continue;
      const refusal = workFolderPathRefusal(candidate);
      if (refusal) return refusal;
    }
    return undefined;
  };
  return {
    ...tool,
    refuseBeforeApproval: (args, context) => {
      const refusal = refusalFor(args);
      return refusal ? `Error: ${refusal}` : tool.refuseBeforeApproval?.(args, context);
    },
    handler: async (args, context) => {
      const refusal = refusalFor(args);
      if (refusal) throw new Error(refusal);
      return tool.handler(args, context);
    },
  };
}
