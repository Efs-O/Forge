/** Windows-only, deny-by-default desktop tools; coordinate actions require a capture id, and cloud monitor captures require approval. */
import type { ForgeConfig } from '../../config/types';
import type { RegisteredTool } from '../ToolRegistry';
import { getDesktopDriver } from './PowerShellDesktopDriver';
import {
  captureApproval,
  cloudMonitorApproval,
  codeInputApproval,
  composeApprovals,
  consequentialApproval,
  focusApproval,
  systemChordApproval,
} from './desktopApprovals';
import {
  makeDesktopCaptureTool,
  makeDesktopFocusTool,
  makeDesktopWindowsTool,
} from './desktopScreenTools';
import {
  makeDesktopClickTool,
  makeDesktopDragTool,
  makeDesktopMoveMouseTool,
  makeDesktopScrollTool,
} from './desktopPointerTools';
import { makeDesktopPressTool, makeDesktopTypeTool } from './desktopKeyboardTools';
import { makeDesktopAnthropicActionTools } from './desktopAnthropicTools';

type GetConfig = () => ForgeConfig;

/**
 * Assembles the desktop tool family around one shared driver; its live config
 * getter applies `allow_vscode` changes on the next input. Each tool is one
 * function in the file for what it acts on — `desktopScreenTools.ts` reads the
 * screen and binds the target, `desktopPointerTools.ts` moves the mouse inside
 * a capture, `desktopKeyboardTools.ts` sends text to the approved window.
 *
 * The approval predicates are built once, in `approvals`, and each tool takes
 * only the entry it acts on: a tool that never writes needs no approval at
 * all, and no part receives a bag of the others' predicates.
 */
export function makeDesktopTools(getConfig: GetConfig): RegisteredTool[] {
  const driver = getDesktopDriver(() => ({
    allowVsCode: getConfig().permissions?.desktop?.allow_vscode ?? false,
  }));
  // Every input tool asks again, per call, when its target is a VS Code window
  // (plan Phase 3 item 4) — including the auto-approved move/scroll and the
  // never-write-permission-caught drag. Composed, so a consequential click or a
  // system chord keeps its own stronger warning alongside the Code one.
  const approvals = {
    capture: captureApproval(driver, cloudMonitorApproval(getConfig)),
    focus: focusApproval(driver),
    move: codeInputApproval(driver, 'Move the mouse'),
    click: composeApprovals(
      consequentialApproval('desktop_click'),
      codeInputApproval(driver, 'Click'),
    ),
    drag: codeInputApproval(driver, 'Drag'),
    scroll: codeInputApproval(driver, 'Scroll'),
    type: composeApprovals(
      consequentialApproval('desktop_type'),
      codeInputApproval(driver, 'Type text'),
    ),
    press: composeApprovals(systemChordApproval(), codeInputApproval(driver, 'Press keys')),
  };
  return [
    makeDesktopCaptureTool({ driver, approval: approvals.capture }),
    makeDesktopWindowsTool({ driver }),
    makeDesktopFocusTool({ driver, focus: approvals.focus }),
    makeDesktopMoveMouseTool({ driver, approval: approvals.move }),
    makeDesktopClickTool({ driver, approval: approvals.click }),
    makeDesktopDragTool({ driver, approval: approvals.drag }),
    makeDesktopScrollTool({ driver, approval: approvals.scroll }),
    makeDesktopTypeTool({ driver, approval: approvals.type }),
    makeDesktopPressTool({ driver, approval: approvals.press }),
  ];
}

/**
 * The opt-in Anthropic-shaped family (plan phase 2, rev 2 §R1): one tool per
 * computer-use action, over the SAME driver singleton the family above uses, so
 * a capture taken by `desktop_capture` is readable by these tools and a target
 * focused here is the target they press into. Registered only while
 * `permissions.desktop.anthropic_actions` is true at startup — the gate lives in
 * `registerAllTools.ts`, not here, because with the key off these tools must not
 * exist at all rather than exist and be filtered.
 */
export function makeDesktopAnthropicTools(getConfig: GetConfig): RegisteredTool[] {
  const driver = getDesktopDriver(() => ({
    allowVsCode: getConfig().permissions?.desktop?.allow_vscode ?? false,
  }));
  return makeDesktopAnthropicActionTools({ driver });
}
