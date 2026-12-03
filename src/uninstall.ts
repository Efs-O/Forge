/**
 * VS Code runs this entry point after removing the extension, without an
 * extension host; keep its bundle free of `vscode` imports. It is the sole
 * cleanup owner for registry-listed workspace and user agent-note copies,
 * because a workspace shutdown cannot know whether another workspace still
 * needs the shared note.
 */

import * as os from 'os';
import {
  noteFilesRegistryPath,
  removeRecordedAgentNotes,
  type NoteRemovalResult,
} from './agentMesh/bus/agentNoteRemoval';

/** Remove the note from every file the registry under `home` names. Exported so
 *  a test can point it at a temporary home instead of the operator's own. */
export function runUninstall(home: string): NoteRemovalResult[] {
  return removeRecordedAgentNotes(noteFilesRegistryPath(home));
}

if (require.main === module) {
  // An uninstall runs with nobody watching: whatever happens, the removals that
  // did happen are reported and the process still says it finished.
  try {
    for (const result of runUninstall(os.homedir())) {
      // eslint-disable-next-line no-console -- A CLI's stdout is its only output.
      console.log(`${result.status} ${result.path}${result.reason ? `: ${result.reason}` : ''}`);
    }
  } catch (error) {
    // eslint-disable-next-line no-console -- A CLI's stdout is its only output.
    console.error(`agent note uninstall cleanup failed: ${(error as Error).message}`);
  }
  process.exitCode = 0;
}
