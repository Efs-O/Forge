/**
 * VS Code runs this entry point after removing the extension, without an
 * extension host; keep its bundle free of `vscode` imports. It is the sole
 * cleanup owner for registry-listed workspace and user agent-note copies,
 * because a workspace shutdown cannot know whether another workspace still
 * needs the shared note.
 */

import * as os from 'os';
import * as fs from 'fs';
import * as path from 'path';
import {
  noteFilesRegistryPath,
  removeRecordedAgentNotes,
  type NoteRemovalResult,
} from './agentMesh/bus/agentNoteRemoval';
import {
  reconcileAgentMcpRegistrations,
  type AgentMcpRegistrationDeps,
} from './agentMesh/bus/agentMcpRegistration';
import { errorMessage } from './util/describeError';

/** Remove the note from every file the registry under `home` names. Exported so
 *  a test can point it at a temporary home instead of the operator's own. */
export function runUninstall(
  home: string,
  registrationDeps: AgentMcpRegistrationDeps = {},
): Promise<NoteRemovalResult[]> {
  const removed = removeRecordedAgentNotes(noteFilesRegistryPath(home));
  const busDir = path.join(home, '.forge', 'agent-bus');
  return reconcileAgentMcpRegistrations(
    home,
    path.join(busDir, 'forge-mesh-mcp.mjs'),
    false,
    registrationDeps,
  ).then(() => {
    fs.rmSync(path.join(busDir, 'mcp-registrations.json'), { force: true });
    fs.rmSync(path.join(busDir, 'forge-mesh-mcp.mjs'), { force: true });
    fs.rmSync(path.join(busDir, 'forge.sh'), { force: true });
    return removed;
  });
}

if (require.main === module) {
  // An uninstall runs with nobody watching: whatever happens, the removals that
  // did happen are reported and the process still says it finished.
  void runUninstall(os.homedir())
    .then((results) => {
      for (const result of results) {
        // eslint-disable-next-line no-console -- A CLI's stdout is its only output.
        console.log(`${result.status} ${result.path}${result.reason ? `: ${result.reason}` : ''}`);
      }
    })
    .catch((error: unknown) => {
      // eslint-disable-next-line no-console -- A CLI's stdout is its only output.
      console.error(`agent note uninstall cleanup failed: ${errorMessage(error)}`);
      process.exitCode = 1;
    });
}
