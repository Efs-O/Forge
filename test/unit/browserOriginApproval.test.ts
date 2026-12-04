/**
 * Browser input-tool origin approval (plan §4.7): the gate checks the tab the
 * input targets (`tab_id`, else active), and marking happens against the
 * pre-action origin so a click that navigates cannot auto-approve the page it
 * lands on.
 */
import { describe, it, expect } from 'vitest';
import {
  buildBrowserToolContext,
  makeBrowserSessionTools,
} from '../../src/tools/browser/browserTools';
import type { BrowserSessionManager } from '../../src/tools/browser/BrowserSessionManager';
import type { ForgeConfig } from '../../src/config/types';

function fakeMgr(tabs: Record<string, string>, active: string) {
  const approved = new Set<string>();
  const mgr = {
    isLaunched: () => true,
    tabUrl: (id?: string) => tabs[id ?? active],
    isOriginApproved: (o: string) => approved.has(o),
    markOriginApproved: (o: string) => void approved.add(o),
  };
  return { mgr: mgr as unknown as BrowserSessionManager, approved };
}

const cfg = () => ({}) as ForgeConfig;

describe('browser input origin approval', () => {
  it('checks the tab named by tab_id, not the active tab', () => {
    const { mgr, approved } = fakeMgr({ t1: 'https://a.test/x', t2: 'https://b.test/y' }, 't1');
    approved.add('https://a.test');
    const approval = buildBrowserToolContext(cfg, mgr).inputApproval('browser_click');
    expect(approval({})).toBeUndefined();
    expect(approval({ tab_id: 't2' })?.detail).toMatch(/b\.test/);
  });

  it('marks the pre-action origin only, never where the action navigated', () => {
    const tabs: Record<string, string> = { t1: 'https://a.test/' };
    const { mgr, approved } = fakeMgr(tabs, 't1');
    const ctx = buildBrowserToolContext(cfg, mgr);
    ctx.markTargetOrigin({}); // the handlers call this BEFORE acting
    tabs.t1 = 'https://evil.test/'; // the click navigated
    expect([...approved]).toEqual(['https://a.test']);
    expect(ctx.inputApproval('browser_click')({})?.detail).toMatch(/evil\.test/);
  });

  // 2026-12-01 (AGENT_HANDOFF_SIMPLIFY_PLAN.md G acceptance): `browser_tabs` took
  // the three tab tools, and the origin card has to ride on exactly one of its
  // actions. `list` reads tabs that are already open, and `select`/`close` act on
  // a tab whose origin was approved when it opened, so a card on those would ask
  // the user about a page they had already seen. `new` without a `url` opens a
  // blank tab, which reaches no origin at all.
  it('raises the origin card for browser_tabs action "new" with a url, and nothing else', () => {
    const { mgr, approved } = fakeMgr({ t1: 'https://a.test/' }, 't1');
    approved.add('https://a.test');
    const tabs = makeBrowserSessionTools(buildBrowserToolContext(cfg, mgr)).find(
      (registered) => registered.definition.function.name === 'browser_tabs',
    );
    expect(tabs).toBeDefined();
    const approval = tabs!.approval!;
    const originApproval = approval({ action: 'new', url: 'https://b.test/x' });
    if (originApproval instanceof Promise) throw new Error('expected synchronous approval');
    expect(originApproval?.detail).toMatch(/b\.test/);
    for (const args of [
      { action: 'new' }, // a blank tab reaches no origin
      { action: 'list' },
      { action: 'select', tab_id: 't1' },
      { action: 'close', tab_id: 't1' },
      {}, // no action at all: the handler refuses it, the gate does not fire
    ]) {
      expect(approval(args), JSON.stringify(args)).toBeUndefined();
    }
  });
});
