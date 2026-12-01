/**
 * The leaf module under the browser tool family: the screenshot writer, the tab
 * label, the vision refusal, and the shared `BrowserToolContext` shape.
 *
 * Both `browserTools.ts` (the session/tab tools) and `browserActionTools.ts`
 * (screenshot, inspect, click, type, …) need these four. They used to live in
 * `browserTools.ts`, so `browserActionTools.ts` imported that file while
 * `browserTools.ts` imported `makeBrowserActionTools` back — the 2-file runtime
 * cycle of CODEBASE_CLEANUP_AND_STABILIZATION_PLAN.md Phase 2C-1. Nothing here
 * imports either of them, so the family points one way: both tool files import
 * this one, and this one imports neither. `buildBrowserToolContext` stays in
 * `browserTools.ts` with the tools it builds, so it is not part of this leaf.
 */
import * as fs from 'fs/promises';
import * as path from 'path';
import { writeFileAtomic } from '../../util/atomicWrite';
import type { ToolApprovalMetadata } from '../ToolRegistry';
import type { BrowserChannel, BrowserSessionManager, BrowserTab } from './BrowserSessionManager';
import { screenshotDirectory } from './screenshotPaths';

/**
 * Screenshots live under the user's home Forge dir, never the workspace's
 * `.forge/` (plan §4.3): desktop captures can hold secrets, and a repo's
 * `.forge/` is gitignored in Forge but not in other repos the agent works in.
 * The path itself, the `FORGE_SCREENSHOT_DIR` override that keeps the
 * integration tests out of it, and the delete that takes a chat's captures
 * with the chat are all in `screenshotPaths.ts` — the webview's image roots,
 * `send_file` and the chat purge read that file, not this one.
 *
 * Written atomically so a failed write never leaves a torn PNG (ledger row).
 */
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

export function tabLabel(tab: BrowserTab): string {
  return `${tab.id} ("${tab.title || tab.url || 'untitled'}")`;
}

/** The screenshot tools' refusal on a non-vision model (B8 single source). */
export function visionRefusal(modelName: string): string {
  return (
    `Error: this tool needs a vision model; the active model "${modelName}" is not configured ` +
    'for vision (llama.cpp: set mmproj_path; other providers: declare the vision capability). ' +
    'For webpage appearance, use render_html_to_image console output; ' +
    'to inspect screenshots, ask the user to switch to a vision-capable model.'
  );
}

/**
 * Shared state + closures for the browser tool family. Built once per
 * registration and passed to both the session tools and the action tools, so
 * the origin-approval bookkeeping has a single owner (plan §4.7).
 */
export interface BrowserToolContext {
  mgr: BrowserSessionManager;
  channel: () => BrowserChannel;
  headless: () => boolean;
  /** First navigation to a new origin asks once per session. */
  originApproval: (args: Record<string, unknown>) => ToolApprovalMetadata | undefined;
  /** Input tools: consequential hint, else first-action-on-new-origin gate. */
  inputApproval: (
    toolName: string,
  ) => (args: Record<string, unknown>) => ToolApprovalMetadata | undefined;
  /**
   * Mark the origin of the tab the input targets (`args.tab_id`, else active)
   * as approved. Call it BEFORE the action: an action that navigates must not
   * auto-approve the origin it lands on, which the user never saw.
   */
  markTargetOrigin: (args: Record<string, unknown>) => void;
  markUrlOrigin: (url: string) => void;
  str: (args: Record<string, unknown>, key: string) => string | undefined;
}
