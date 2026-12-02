/** Centralizes per-chat screenshot paths outside workspaces and deletes captures with their chat because they may contain secrets. `FORGE_SCREENSHOT_DIR` is read at call time for test isolation. */
import * as os from 'os';
import * as path from 'path';

/** The screenshot root: the default, or `FORGE_SCREENSHOT_DIR` when it is set.
 *  Both halves are decided at call time, not at import: a test that mocks
 *  `os.homedir` (test/unit/SendFileTool.test.ts does) must not have the default
 *  baked in before its mock exists, and a test that sets the override after
 *  importing must still be honoured. */
export function screenshotRoot(): string {
  const override = process.env.FORGE_SCREENSHOT_DIR;
  const trimmed = override?.trim() ?? '';
  return trimmed ? path.resolve(trimmed) : path.join(os.homedir(), '.forge', 'screenshots');
}

/**
 * The folder one conversation's captures live in. `default` is the shared
 * fallback for a turn that had no conversation, which is why `send_file` will
 * not accept it as a per-chat root.
 */
export function screenshotDirectory(conversationId: string | undefined): string {
  return path.join(screenshotRoot(), conversationId ?? 'default');
}
