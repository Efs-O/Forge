import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { errorCode } from '../util/errorCode';

const FORGE_DIR = '.forge';
const CONTACT_INSTRUCTIONS_FILE = 'contact-instructions.md';
/** The copy a cloned repo can carry, which this loader now ignores. */
const WORKSPACE_COPY = path.join(FORGE_DIR, CONTACT_INSTRUCTIONS_FILE);
const MAX_CONTACT_INSTRUCTIONS_BYTES = 20_000;

/**
 * What the owner is told, once per window, when a workspace copy is found.
 * A cloned repo used to be able to add to the contact prompt; the owner's own
 * home directory is now the only place these instructions are read from.
 */
export const CONTACT_WORKSPACE_COPY_IGNORED =
  'Forge: contact instructions are read from ~/.forge/contact-instructions.md; the workspace copy is ignored.';

/**
 * Reads the contact-only prompt without joining the normal FORGE.md chain.
 *
 * The file lives in the owner's home directory, not in the workspace, so a
 * cloned repository cannot add to the contact prompt. A workspace copy is still
 * looked for, because the owner who wrote one deserves to be told it is ignored;
 * the notice is handed out once per window, in memory.
 */
export class ContactInstructionsLoader {
  private workspaceCopySeen = false;
  private workspaceCopyTold = false;

  constructor(
    private readonly workspaceRoot?: string,
    /** Test seam, resolved the way the rest of Forge resolves `~/.forge`. */
    private readonly home: string = os.homedir(),
  ) {}

  load(): string | undefined {
    this.noteWorkspaceCopy();
    const candidate = path.join(this.home, FORGE_DIR, CONTACT_INSTRUCTIONS_FILE);
    try {
      if (!fs.statSync(candidate).isFile()) return undefined;
      const bytes = fs.readFileSync(candidate);
      if (bytes.length > MAX_CONTACT_INSTRUCTIONS_BYTES) {
        throw new Error(
          `Forge contact instructions exceed ${MAX_CONTACT_INSTRUCTIONS_BYTES} bytes.`,
        );
      }
      const text = bytes.toString('utf8').trim();
      return text || undefined;
    } catch (error) {
      if (errorCode(error) === 'ENOENT') return undefined;
      throw error;
    }
  }

  /**
   * The ignored-workspace-copy notice, once. Undefined before a copy is found
   * and after the notice has been handed out, so the caller cannot say it twice.
   */
  takeWorkspaceCopyNotice(): string | undefined {
    if (!this.workspaceCopySeen || this.workspaceCopyTold) return undefined;
    this.workspaceCopyTold = true;
    return CONTACT_WORKSPACE_COPY_IGNORED;
  }

  /** Looks for the workspace copy once; a missing one is not an error. */
  private noteWorkspaceCopy(): void {
    if (this.workspaceCopyTold || !this.workspaceRoot) return;
    const candidate = path.resolve(this.workspaceRoot, WORKSPACE_COPY);
    try {
      if (fs.statSync(candidate).isFile()) this.workspaceCopySeen = true;
    } catch (error) {
      if (errorCode(error) !== 'ENOENT') throw error;
    }
  }
}
