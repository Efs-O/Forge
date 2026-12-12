/** Shared tab-label, vision-refusal, and context helpers; both browser tool modules import this leaf, which imports neither. */
import type { ToolApprovalMetadata } from '../ToolRegistry';
import type { BrowserChannel, BrowserSessionManager, BrowserTab } from './BrowserSessionManager';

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
  /**
   * The viewport to launch with, in CSS px: `browser.viewport` from config, or
   * `DEFAULT_BROWSER_VIEWPORT` when the config says nothing. Read at launch, so
   * an owner edit applies to the next session.
   */
  viewport: () => { width: number; height: number };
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
