import React from 'react';

export interface WorkspaceInfo {
  name: string;
  path: string;
  extraRoots: number;
  stale: boolean;
  rootUri?: string;
  forgeIconUri?: string;
}

interface Props {
  workspace?: WorkspaceInfo | undefined;
  /** The chat controls (links strip, history, new chat), rendered last in the bar. */
  controls?: React.ReactNode;
}

function WorkspaceRoot({
  workspace,
}: {
  workspace: WorkspaceInfo | undefined;
}): React.ReactElement {
  return (
    <div
      id="workspace-root"
      className={workspace?.stale ? 'stale' : undefined}
      title={
        workspace
          ? [
              workspace.path || 'No folder is open - relative paths will not resolve.',
              workspace.extraRoots > 0
                ? `+${workspace.extraRoots} more folder(s); tools only use this first one.`
                : '',
              workspace.stale
                ? 'The folder list changed since Forge started. Reload the window so tools follow it.'
                : '',
            ]
              .filter(Boolean)
              .join('\n')
          : undefined
      }
    >
      <span id="workspace-root-name">
        {workspace?.name?.toLowerCase() === 'forge' ? '' : workspace?.name || 'no folder'}
      </span>
      {workspace && workspace.extraRoots > 0 && (
        <span id="workspace-root-extra">+{workspace.extraRoots}</span>
      )}
      {workspace?.stale && <span id="workspace-root-stale">reload needed</span>}
    </div>
  );
}

/**
 * Top bar: the Forge brand, the workspace root, and the slot where the chat
 * controls land (ChatHeaderControls: links strip, history, new chat).
 *
 * The context budget used to sit here beside the root; it moved to the
 * composer's lane (TokenBudget.tsx), next to the model it qualifies. The bar
 * wraps: two or more chips take a full-width second row so the history and
 * new buttons never move (chat-header.css).
 */
export function Header({ workspace, controls }: Props): React.ReactElement {
  return (
    <div id="forge-header">
      <div id="forge-brand" aria-label="Forge">
        {workspace?.forgeIconUri ? (
          <span
            id="forge-mark"
            aria-hidden="true"
            style={{
              maskImage: `url("${workspace.forgeIconUri}")`,
              WebkitMaskImage: `url("${workspace.forgeIconUri}")`,
            }}
          />
        ) : null}
        <span id="forge-wordmark">Forge</span>
      </div>
      <WorkspaceRoot workspace={workspace} />
      {controls}
    </div>
  );
}
