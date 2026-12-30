/**
 * Anthropic-shaped desktop actions (plan phase 2, rev 2 §R7/R10): one tool per
 * computer-use member, registered only while `permissions.desktop.anthropic_actions`
 * is true at startup. Thin adapters over the same driver the `computer_use` tools
 * use; the tool bodies live in the pointer/keys/screen concern modules, each
 * importing only types from this file.
 */
import type { RegisteredTool } from '../ToolRegistry';
import type { CoordSpace } from './coordinateTransform';
import type { ApprovedWindow } from './targetWindowGate';
import { getDesktopDriver } from './PowerShellDesktopDriver';
import type { DesktopClickOptions, DesktopClickResult, DesktopPoint } from './DesktopDriver';
import {
  codeInputApproval,
  composeApprovals,
  consequentialApproval,
  textChordApproval,
} from './desktopApprovals';
import { makeDesktopAnthropicPointerTools } from './desktopAnthropicPointerTools';
import { makeDesktopAnthropicKeyTools } from './desktopAnthropicKeyTools';
import { makeDesktopAnthropicScreenTools } from './desktopAnthropicScreenTools';

// Lane 1 (rev 2 §R10) implements these on PowerShellDesktopDriver. These
// declarations let this lane type-check and run against main before it lands;
// after the rebase the real members take over and merge with them.
declare module './PowerShellDesktopDriver' {
  interface PowerShellDesktopDriver {
    press(keys: readonly string[], opts?: { repeat?: number }): Promise<void>;
    keyDown(keys: readonly string[]): Promise<void>;
    keyUp(keys: readonly string[]): Promise<void>;
    holdKey(keys: readonly string[], ms: number, signal?: AbortSignal): Promise<void>;
    mouseDown(): Promise<void>;
    mouseUp(): Promise<void>;
    releaseAll(): Promise<void>;
    clickAtCursor(opts: DesktopClickOptions): Promise<DesktopClickResult>;
    scrollAtCursor(delta: DesktopPoint, opts?: { modifiers?: readonly string[] }): Promise<void>;
    cursorPosition(capId?: string): Promise<DesktopPoint>;
    zoom(region: AnthropicZoomRegion, captureId: string): Promise<AnthropicZoomResult>;
  }
}

declare module './DesktopDriver' {
  interface DesktopClickOptions {
    /** Modifier keys held only for this click (lane 1, R7/R10). */
    modifiers?: readonly string[];
  }
}

/** Lane 1 exports this from DesktopDriver.ts as `DesktopZoomRegion` (R7); declared structurally here so this lane compiles before the rebase. */
type AnthropicZoomRegion = readonly [number, number, number, number];

/** Lane 1 exports this from DesktopDriver.ts as `DesktopZoomResult` (R7); identical after the rebase. */
interface AnthropicZoomResult {
  png: Buffer;
  /** The returned image's width (after any downscale). */
  width: number;
  /** The returned image's height (after any downscale). */
  height: number;
  /** The region's PHYSICAL size, before any downscale. */
  captureWidth: number;
  captureHeight: number;
  /** Physical-pixel origin of the region on the desktop. */
  origin: DesktopPoint;
  /** Informational only — never a term in the transform (B6). */
  dpiScale: number;
}

/** The approval predicate a tool acts on: `RegisteredTool.approval`, minus the "this tool has none" case. */
type AnthropicToolApproval = NonNullable<RegisteredTool['approval']>;

/**
 * The driver surface the new tools call: lane 1's input primitives (R10) plus
 * the two approval reads the target-window gate needs. `PowerShellDesktopDriver`
 * satisfies this — before lane 1 lands through the declarations above, after it
 * through its real members. A test fake supplies exactly these.
 */
export interface AnthropicDesktopDriver {
  press(keys: readonly string[], opts?: { repeat?: number }): Promise<void>;
  keyDown(keys: readonly string[]): Promise<void>;
  keyUp(keys: readonly string[]): Promise<void>;
  holdKey(keys: readonly string[], ms: number, signal?: AbortSignal): Promise<void>;
  click(
    x: number,
    y: number,
    opts: DesktopClickOptions,
    captureId: string,
    coordSpace?: CoordSpace,
  ): Promise<DesktopClickResult>;
  drag(
    from: DesktopPoint,
    to: DesktopPoint,
    captureId: string,
    coordSpace?: CoordSpace,
    opts?: { modifiers?: readonly string[] },
  ): Promise<void>;
  scroll(
    x: number,
    y: number,
    delta: DesktopPoint,
    captureId: string,
    coordSpace?: CoordSpace,
    opts?: { modifiers?: readonly string[] },
  ): Promise<void>;
  clickAtCursor(opts: DesktopClickOptions): Promise<DesktopClickResult>;
  scrollAtCursor(delta: DesktopPoint, opts?: { modifiers?: readonly string[] }): Promise<void>;
  mouseDown(): Promise<void>;
  mouseUp(): Promise<void>;
  cursorPosition(capId?: string): Promise<DesktopPoint>;
  zoom(region: AnthropicZoomRegion, captureId: string): Promise<AnthropicZoomResult>;
  releaseAll(): Promise<void>;
  approvedTarget(): ApprovedWindow | undefined;
  captureTarget(captureId: string): ApprovedWindow | undefined;
}

/** The per-tool approval entries the concern modules act on, built once by the factory. */
export interface AnthropicToolApprovals {
  clicks: Readonly<
    Record<
      | 'desktop_left_click'
      | 'desktop_right_click'
      | 'desktop_middle_click'
      | 'desktop_double_click'
      | 'desktop_triple_click',
      AnthropicToolApproval
    >
  >;
  drag: AnthropicToolApproval;
  mouseDown: AnthropicToolApproval;
  mouseUp: AnthropicToolApproval;
  scrollWheel: AnthropicToolApproval;
  key: AnthropicToolApproval;
  holdKey: AnthropicToolApproval;
}

/**
 * Assembles the thirteen Anthropic-shaped tools around one shared driver, the
 * same singleton the `computer_use` tools use. Approvals are built once here and
 * each tool takes only the entry it acts on; a read-only tool (zoom, cursor
 * position) gets none. The key gate lives in `registerAllTools.ts` (rev 2 §R1):
 * these tools are registered only while `permissions.desktop.anthropic_actions`
 * is true at startup.
 */
export function makeDesktopAnthropicActionTools(
  deps: { driver?: AnthropicDesktopDriver } = {},
): RegisteredTool[] {
  const driver = deps.driver ?? getDesktopDriver();
  const approvals: AnthropicToolApprovals = {
    clicks: {
      desktop_left_click: composeApprovals(
        consequentialApproval('desktop_left_click'),
        codeInputApproval(driver, 'Click'),
      ),
      desktop_right_click: composeApprovals(
        consequentialApproval('desktop_right_click'),
        codeInputApproval(driver, 'Right-click'),
      ),
      desktop_middle_click: composeApprovals(
        consequentialApproval('desktop_middle_click'),
        codeInputApproval(driver, 'Middle-click'),
      ),
      desktop_double_click: composeApprovals(
        consequentialApproval('desktop_double_click'),
        codeInputApproval(driver, 'Double-click'),
      ),
      desktop_triple_click: composeApprovals(
        consequentialApproval('desktop_triple_click'),
        codeInputApproval(driver, 'Triple-click'),
      ),
    },
    drag: codeInputApproval(driver, 'Drag'),
    mouseDown: codeInputApproval(driver, 'Press the left mouse button'),
    mouseUp: codeInputApproval(driver, 'Release the left mouse button'),
    scrollWheel: codeInputApproval(driver, 'Scroll'),
    key: composeApprovals(textChordApproval('pressing'), codeInputApproval(driver, 'Press keys')),
    holdKey: composeApprovals(textChordApproval('holding'), codeInputApproval(driver, 'Hold keys')),
  };
  return [
    ...makeDesktopAnthropicPointerTools({ driver, approvals }),
    ...makeDesktopAnthropicKeyTools({ driver, approvals }),
    ...makeDesktopAnthropicScreenTools({ driver }),
  ];
}
