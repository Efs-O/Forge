/** Shared screenshot storage used by browser, desktop, sidebar, and file-delivery tools. */
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { writeFileAtomic } from '../util/atomicWrite';

/** The screenshot root: the default, or `FORGE_SCREENSHOT_DIR` when it is set. */
export function screenshotRoot(): string {
  const override = process.env.FORGE_SCREENSHOT_DIR;
  const trimmed = override?.trim() ?? '';
  return trimmed ? path.resolve(trimmed) : path.join(os.homedir(), '.forge', 'screenshots');
}

/** The folder one conversation's captures live in; no-conversation captures use `default`. */
export function screenshotDirectory(conversationId: string | undefined): string {
  return path.join(screenshotRoot(), conversationId ?? 'default');
}

/** Writes captures outside workspaces with private permissions because screenshots may contain secrets. */
export async function saveScreenshot(
  conversationId: string | undefined,
  png: Buffer,
): Promise<string> {
  const dir = screenshotDirectory(conversationId);
  await fs.mkdir(dir, { recursive: true });
  const stamp = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const finalPath = path.join(dir, `${stamp}.png`);
  await writeFileAtomic(finalPath, png, { mode: 0o600 });
  return finalPath;
}
