/**
 * The history panel's side inset is written twice: once in `sessions-panel.css`
 * (`left`/`right` and the `max-width` subtraction on `#history-panel`) and once
 * in `useResizablePanel.ts`, where the resize room is measured from the block
 * minus that inset. Nothing else ties them together, so this pins them.
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it, vi } from 'vitest';

// The hook module reads VS Code's bridge at import time; a Node test stubs it.
vi.hoisted(() => {
  Object.assign(globalThis, { acquireVsCodeApi: () => ({ postMessage: () => undefined }) });
});

import { HISTORY_PANEL_SIDE_INSET_PX } from '../../webview-ui/src/useResizablePanel';

/** The first `#history-panel { ... }` rule: the panel itself, not its `[hidden]` rule. */
function historyPanelRule(): string {
  const css = readFileSync(resolve(process.cwd(), 'webview-ui/styles/sessions-panel.css'), 'utf8');
  const match = /#history-panel \{([^}]*)\}/u.exec(css);
  if (!match) throw new Error('#history-panel rule not found in sessions-panel.css');
  return match[1] ?? '';
}

/** The px value of one declaration, or undefined when the rule does not set it. */
function pxOf(rule: string, property: string): number | undefined {
  const match = new RegExp(`(?:^|[\\s;{])${property}:\\s*(\\d+)px`, 'u').exec(rule);
  return match ? Number(match[1]) : undefined;
}

describe('history panel inset pinned to sessions-panel.css', () => {
  it('the constant is the 6px inset the panel draws', () => {
    expect(HISTORY_PANEL_SIDE_INSET_PX).toBe(6);
  });

  it('left and right in the CSS equal the constant', () => {
    const rule = historyPanelRule();
    expect(pxOf(rule, 'left')).toBe(HISTORY_PANEL_SIDE_INSET_PX);
    expect(pxOf(rule, 'right')).toBe(HISTORY_PANEL_SIDE_INSET_PX);
  });

  it('max-width subtracts twice the constant (both sides)', () => {
    const match = /max-width:\s*calc\(100%\s*-\s*(\d+)px\)/u.exec(historyPanelRule());
    expect(match).not.toBeNull();
    expect(Number(match?.[1])).toBe(HISTORY_PANEL_SIDE_INSET_PX * 2);
  });
});
