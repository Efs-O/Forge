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
