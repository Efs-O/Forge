// @vitest-environment jsdom
/**
 * The vendored Monitor page's fixes from the 2026-12-15 plan, rendered: F5's
 * "100% (all resident)" cell, F1's lane-line "—" fallback, F3's layout arriving from
 * the host's globalState and going back on every change, and F4's header and picker.
 *
 * The page is run as it ships — the vendored `monitor.js` verbatim against the
 * panel's own markup — with the host bridge it expects (the same harness the
 * webview suite uses).
 */
import { readFileSync } from 'fs';
import path from 'path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { MetricsDocument } from '../../src/monitor/monitorTypes';

const ROOT = path.resolve(__dirname, '..', '..');
const VENDOR = path.join(ROOT, 'webview-ui', 'vendor', 'strata-monitor');

function panelMarkup(): string {
  const html = readFileSync(path.join(ROOT, 'webview-ui', 'monitor.html'), 'utf8');
  return html
    .replace('${sprite}', () => readFileSync(path.join(VENDOR, 'sprite.svg'), 'utf8'))
    .replace(/\$\{(nonce|cssUri|jsUri|themeKind|cspSource)\}/g, () => 'x')
    .replace(/<script nonce="x" src="x"><\/script>/, '')
    .replace(/^[\s\S]*?<body>/, '')
    .replace(/<\/body>[\s\S]*$/, '');
}

/** Run the vendored page against the panel markup, with the host bridge it expects. */
function loadPage(): {
  sent: unknown[];
  run: (metrics: MetricsDocument) => void;
  message: (data: unknown) => void;
} {
  const sent: unknown[] = [];
  const state: Record<string, unknown> = {};
  vi.stubGlobal('acquireVsCodeApi', () => ({
    getState: () => state,
    setState: (next: Record<string, unknown>) => {
      for (const key of Object.keys(state)) delete state[key];
      Object.assign(state, next);
    },
    postMessage: (message: unknown) => {
      sent.push(message);
      return true;
    },
  }));
  document.documentElement.innerHTML = `<head></head><body>${panelMarkup()}</body>`;
  new Function(readFileSync(path.join(VENDOR, 'monitor.js'), 'utf8'))();
  return {
    sent,
    run: (metrics) => {
      window.dispatchEvent(
        new MessageEvent('message', { data: { type: 'monitorMetrics', metrics } }),
      );
    },
    message: (data) => {
      window.dispatchEvent(new MessageEvent('message', { data }));
    },
  };
}

const text = (id: string): string => document.getElementById(id)?.textContent ?? '';

/** A minimal reading the page renders without a crash, with the fields a test sets. */
function doc(overrides: Record<string, unknown>): MetricsDocument {
  return {
    engine: { model: 'demo', max_context: 8192 },
    live: { state: 'idle', queued: 0 },
    hardware: {},
    hardware_static: { os: 'linux' },
    history: {},
    ...overrides,
  } as MetricsDocument;
}

const hitCell = (): HTMLElement | undefined =>
  document.querySelector('#req-body tr td:nth-child(9)') as HTMLElement | undefined;

const laneLine = (): HTMLElement | undefined =>
  document.getElementById('lane-line') as HTMLElement | undefined;

const NOW_MS = 1_795_519_920_000;

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  document.documentElement.innerHTML = '';
});

describe('F5: the VRAM hit rate cell when every expert is resident', () => {
  it('shows 100% (all resident) for a null hit rate with expert_slots >= experts', () => {
    const page = loadPage();
    page.run(
      doc({
        engine: { model: 'qwen4', max_context: 262144, expert_slots: 10240, experts: 10240 },
        requests: [
          {
            time: 1795519920,
            finish: 'stop',
            prompt_tokens: 10,
            reused: 0,
            output_tokens: 5,
            decode_tok_s: 30,
            duration_s: 1,
            hit_rate: null,
          },
        ],
      }),
    );
    expect(hitCell()?.textContent).toBe('100% (all resident)');
    expect(hitCell()?.getAttribute('title')).toBe(
      'Every expert is in VRAM, so no expert-cache lookups happen',
    );
  });

  it('keeps the dash for a null hit rate when experts are not all resident', () => {
    const page = loadPage();
    page.run(
      doc({
        engine: { model: 'flash', max_context: 8192, expert_slots: 512, experts: 1024 },
        requests: [
          {
            time: 1795519920,
            finish: 'stop',
            prompt_tokens: 10,
            reused: 0,
            output_tokens: 5,
            decode_tok_s: 30,
            duration_s: 1,
            hit_rate: null,
          },
        ],
      }),
    );
    expect(hitCell()?.textContent).toBe('–');
    expect(hitCell()?.getAttribute('title')).toBe(null);
  });

  it('keeps today’s text for a measured hit rate, PCIe part included', () => {
    const page = loadPage();
    page.run(
      doc({
        engine: { model: 'flash', max_context: 8192, expert_slots: 512, experts: 1024 },
        requests: [
          {
            time: 1795519920,
            finish: 'stop',
            prompt_tokens: 10,
            reused: 0,
            output_tokens: 5,
            decode_tok_s: 30,
            duration_s: 1,
            hit_rate: 0.8,
            pcie_share: 0.05,
          },
        ],
      }),
    );
    expect(hitCell()?.textContent).toContain('80.0%');
    expect(hitCell()?.textContent).toContain('+5.0% PCIe');
    expect(hitCell()?.getAttribute('title')).toBe(null);
  });

  it('keeps the dash when the engine block answers an explicit null expert count', () => {
    const page = loadPage();
    page.run(
      doc({
        engine: { model: 'qwen4', max_context: 262144, expert_slots: null, experts: null },
        requests: [
          {
            time: 1795519920,
            finish: 'stop',
            prompt_tokens: 10,
            reused: 0,
            output_tokens: 5,
            decode_tok_s: 30,
            duration_s: 1,
            hit_rate: null,
          },
        ],
      }),
    );
    // Number(null) is 0: without the non-null test 0 >= 0 would read "all resident".
    expect(hitCell()?.textContent).toBe('–');
    expect(hitCell()?.getAttribute('title')).toBe(null);
  });

  it('keeps the dash for a dense model whose engine reports 0/0', () => {
    const page = loadPage();
    page.run(
      doc({
        engine: { model: 'dense', max_context: 8192, expert_slots: 0, experts: 0 },
        requests: [
          {
            time: 1795519920,
            finish: 'stop',
            prompt_tokens: 10,
            reused: 0,
            output_tokens: 5,
            decode_tok_s: 30,
            duration_s: 1,
            hit_rate: null,
          },
        ],
      }),
    );
    expect(hitCell()?.textContent).toBe('–');
    expect(hitCell()?.getAttribute('title')).toBe(null);
  });
});

describe('F1: the lane line falls back to letters with a dash', () => {
  /** Two current chats that offered no drafts at all. */
  const NO_DRAFT_LANES: MetricsDocument = doc({
    requests: [
      {
        time: 1795519920,
        finish: 'stop',
        prompt_tokens: 10,
        reused: 0,
        output_tokens: 5,
        decode_tok_s: 30,
        duration_s: 1,
        lane: 'chat-a',
      },
      {
        time: 1795519918,
        finish: 'stop',
        prompt_tokens: 10,
        reused: 0,
        output_tokens: 5,
        decode_tok_s: 30,
        duration_s: 1,
        lane: 'chat-b',
      },
    ],
    lanes: [
      {
        lane: 'chat-a',
        requests: 1,
        drafts_offered: 0,
        drafts_accepted: 0,
        last: NOW_MS / 1000,
        state: 'idle',
        tok_s: null,
      },
      {
        lane: 'chat-b',
        requests: 1,
        drafts_offered: 0,
        drafts_accepted: 0,
        last: NOW_MS / 1000,
        state: 'idle',
        tok_s: null,
      },
    ],
  });

  it('shows both letters with — instead of hiding the line', () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(NOW_MS);
    const page = loadPage();
    page.run(NO_DRAFT_LANES);
    expect(laneLine()?.hidden).toBe(false);
    expect(laneLine()?.textContent).toBe('A — · B —');
    expect(document.querySelectorAll('#lane-line .lane-entry')).toHaveLength(2);
    // The table keeps its own cell figures; the line is the fallback, not a replacement.
    expect(document.querySelectorAll('#req-body tr')).toHaveLength(2);
  });

  it('keeps the percentage line when at least one chat offered drafts', () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(NOW_MS);
    const page = loadPage();
    page.run({
      ...NO_DRAFT_LANES,
      lanes: [
        {
          lane: 'chat-a',
          requests: 1,
          drafts_offered: 20,
          drafts_accepted: 5,
          last: NOW_MS / 1000,
          state: 'idle',
          tok_s: null,
        },
        {
          lane: 'chat-b',
          requests: 1,
          drafts_offered: 0,
          drafts_accepted: 0,
          last: NOW_MS / 1000,
          state: 'idle',
          tok_s: null,
        },
      ],
    });
    expect(laneLine()?.hidden).toBe(false);
    // Locale-independent: this machine formats 25.0 as "25,0".
    expect(laneLine()?.textContent).toMatch(/^A 25[.,]0%$/);
  });
});

describe('F3: the layout comes from the host and goes back on every change', () => {
  it('applies the stored card order, hidden cards and GPU pick sent on ready', () => {
    const page = loadPage();
    page.message({
      type: 'monitorLayout',
      layout: { cardOrder: ['gpu', 'speed'], hiddenCards: ['pcie'], gpu: '2' },
    });
    const keys = [...(document.getElementById('metric-cards')?.children ?? [])].map(
      (child) => (child as HTMLElement).dataset.cardKey,
    );
    expect(keys.slice(0, 2)).toEqual(['gpu', 'speed']);
    // `pcie` is a metric card the markup does not hide: the host's layout hides it.
    expect((document.querySelector('[data-card-key="pcie"]') as HTMLElement).hidden).toBe(true);
    // The webview state keeps the copy too (vscode.setState as today).
    expect(page.sent).toEqual([{ type: 'ready' }]);
  });

  it('posts the layout back when a card is hidden, and clears all three keys on Reset', () => {
    const page = loadPage();
    (document.querySelector('[data-hide-card="temp"]') as HTMLElement).click();
    expect(page.sent.at(-1)).toEqual({
      type: 'monitorLayout',
      layout: { cardOrder: null, hiddenCards: ['temp'], gpu: null },
    });
    // Reset layout is the same path with all three keys cleared.
    (document.getElementById('reset-card-order') as HTMLElement).click();
    expect(page.sent.at(-1)).toEqual({
      type: 'monitorLayout',
      layout: { cardOrder: null, hiddenCards: null, gpu: null },
    });
    expect((document.querySelector('[data-card-key="temp"]') as HTMLElement).hidden).toBe(false);
  });
});

describe('F4: the header names the shown model and a picker switches ports', () => {
  const MODELS = {
    type: 'monitorModels',
    models: [
      { name: 'strata-a', displayName: 'Qwen4 lane', port: 8093, ready: true },
      { name: 'strata-b', displayName: 'Qwen4 3060', port: 8094, ready: false },
    ],
    picked: 'strata-b',
    shown: { name: 'strata-b', displayName: 'Qwen4 3060', port: 8094, ready: false },
  };

  const SINGLE_MODEL = {
    type: 'monitorModels',
    models: [{ name: 'strata-b', displayName: 'Qwen4 3060', port: 8094, ready: false }],
    picked: null,
    shown: { name: 'strata-b', displayName: 'Qwen4 3060', port: 8094, ready: false },
  };

  const radio = (value: string): HTMLElement | null =>
    document.querySelector<HTMLElement>(`#model-picker [role="radio"][data-value="${value}"]`);

  it('with one model shows it as a picker button, not as the grey #model-shown line', () => {
    const page = loadPage();
    page.message(SINGLE_MODEL);
    const wrap = document.querySelector('.st-header .model-picker-wrap') as HTMLElement;
    expect(wrap.hidden).toBe(false);
    expect((document.getElementById('model-shown') as HTMLElement).hidden).toBe(true);
    expect(
      [...document.querySelectorAll('#model-picker [role="radio"]')].map((b) => b.textContent),
    ).toEqual(['Follow active', 'Qwen4 3060 :8094']);
    expect(radio('')?.getAttribute('aria-checked')).toBe('true');
    expect(radio('strata-b')?.dataset.shown).toBe('not-ready');
    expect(radio('strata-b')?.title).toBe('not ready');
  });

  it('with no listed model shows #model-shown with yellow dot and "not ready" title', () => {
    const page = loadPage();
    page.message({ ...SINGLE_MODEL, models: [] });
    const shown = document.getElementById('model-shown') as HTMLElement;
    const wrap = document.querySelector('.st-header .model-picker-wrap') as HTMLElement;
    expect(wrap.hidden).toBe(true);
    expect(shown.textContent).toBe('Qwen4 3060 :8094');
    expect(shown.hidden).toBe(false);
    expect(shown.dataset.tone).toBe('warn');
    expect(shown.title).toBe('not ready');
  });

  it('marks a ready shown model with the green dot and no title when no model is listed', () => {
    const page = loadPage();
    page.message({
      ...SINGLE_MODEL,
      models: [],
      shown: { name: 'strata-a', displayName: 'Qwen4 lane', port: 8093, ready: true },
    });
    const shown = document.getElementById('model-shown') as HTMLElement;
    expect(shown.textContent).toBe('Qwen4 lane :8093');
    expect(shown.dataset.tone).toBe('ok');
    expect(shown.title).toBe('');
  });

  it('appends the port only when the displayName does not already end with it', () => {
    const page = loadPage();
    page.message({
      ...SINGLE_MODEL,
      models: [],
      shown: { name: 'strata-a', displayName: 'Qwen4 :8093', port: 8093, ready: true },
    });
    expect(text('model-shown')).toBe('Qwen4 :8093');
  });

  it('with >= 2 models hides #model-shown, renders button-only picker, and updates data-shown/title', () => {
    const page = loadPage();
    page.message(MODELS);
    const shown = document.getElementById('model-shown') as HTMLElement;
    const wrap = document.querySelector('.st-header .model-picker-wrap') as HTMLElement;
    const picker = document.getElementById('model-picker') as HTMLElement;
    expect(shown.hidden).toBe(true);
    expect(wrap.hidden).toBe(false);
    expect(picker.hidden).toBe(false);
    expect(document.querySelector('.st-header select')).toBeNull();
    expect(
      [...picker.querySelectorAll('[role="radio"]')].map((button) => button.textContent),
    ).toEqual(['Follow active', 'Qwen4 lane :8093', 'Qwen4 3060 :8094']);
    // The picked model is marked like the selected GPU button, and carries data-shown="not-ready".
    expect(radio('strata-b')?.getAttribute('aria-checked')).toBe('true');
    expect(radio('strata-b')?.dataset.shown).toBe('not-ready');
    expect(radio('strata-b')?.title).toBe('not ready');
    expect(radio('strata-a')?.getAttribute('aria-checked')).toBe('false');
    expect(radio('strata-a')?.dataset.shown).toBeUndefined();
    expect(radio('')?.dataset.shown).toBeUndefined();
    expect(radio('')?.title).toBe('');

    // Under Follow active, data-shown moves between model buttons without rebuilding the DOM.
    const followBtn = radio('');
    page.message({
      ...MODELS,
      picked: null,
      shown: { name: 'strata-a', displayName: 'Qwen4 lane', port: 8093, ready: true },
    });
    expect(radio('')).toBe(followBtn);
    expect(radio('')?.getAttribute('aria-checked')).toBe('true');
    expect(radio('')?.dataset.shown).toBeUndefined();
    expect(radio('')?.title).toBe('');
    expect(radio('strata-a')?.dataset.shown).toBe('ok');
    expect(radio('strata-a')?.title).toBe('');
    expect(radio('strata-b')?.dataset.shown).toBeUndefined();
    expect(radio('strata-b')?.title).toBe('not ready');

    radio('strata-a')?.click();
    expect(page.sent.at(-1)).toEqual({ type: 'pick', model: 'strata-a' });
    radio('')?.click();
    expect(page.sent.at(-1)).toEqual({ type: 'pick', model: null });
  });

  it('with >= 4 models still renders button-only segmented control (no select)', () => {
    const page = loadPage();
    const models = [1, 2, 3, 4].map((i) => ({
      name: `strata-${i}`,
      displayName: `Qwen${i}`,
      port: 8090 + i,
      ready: true,
    }));
    page.message({ ...MODELS, models, picked: 'strata-2', shown: models[1] });
    const picker = document.getElementById('model-picker') as HTMLElement;
    expect(picker.tagName).toBe('DIV');
    expect(picker.getAttribute('role')).toBe('radiogroup');
    expect(document.querySelector('.st-header select')).toBeNull();
    expect(
      [...picker.querySelectorAll('[role="radio"]')].map((button) => button.textContent),
    ).toEqual(['Follow active', 'Qwen1 :8091', 'Qwen2 :8092', 'Qwen3 :8093', 'Qwen4 :8094']);
    expect(radio('strata-2')?.getAttribute('aria-checked')).toBe('true');
    expect(radio('strata-2')?.dataset.shown).toBe('ok');
    radio('strata-3')?.click();
    expect(page.sent.at(-1)).toEqual({ type: 'pick', model: 'strata-3' });
    radio('')?.click();
    expect(page.sent.at(-1)).toEqual({ type: 'pick', model: null });
  });

  it('resets reqClearedAfter and lane letters when shown.name changes (including A -> null -> B with at most one model)', () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(NOW_MS);
    const page = loadPage();
    page.message({
      type: 'monitorModels',
      models: [{ name: 'model-a', displayName: 'Model A', port: 8093, ready: true }],
      picked: null,
      shown: { name: 'model-a', displayName: 'Model A', port: 8093, ready: true },
    });
    page.run(
      doc({
        requests: [
          {
            time: 1795519920,
            finish: 'stop',
            prompt_tokens: 10,
            reused: 0,
            output_tokens: 5,
            decode_tok_s: 30,
            duration_s: 1,
            lane: 'chat-a',
          },
        ],
        lanes: [
          {
            lane: 'chat-a',
            requests: 1,
            drafts_offered: 0,
            drafts_accepted: 0,
            last: NOW_MS / 1000,
            state: 'idle',
            tok_s: null,
          },
        ],
      }),
    );
    (document.getElementById('req-clear') as HTMLElement).click();
    expect(document.querySelectorAll('#req-body tr td')).toHaveLength(1);
    expect(document.querySelector('#req-body tr td')?.textContent).toContain('Cleared.');

    // Unload model-a -> null, then load model-b (the null step takes the early return path).
    page.message({ type: 'monitorModels', models: [], picked: null, shown: null });
    page.message({
      type: 'monitorModels',
      models: [{ name: 'model-b', displayName: 'Model B', port: 8094, ready: true }],
      picked: null,
      shown: { name: 'model-b', displayName: 'Model B', port: 8094, ready: true },
    });
    page.run(
      doc({
        requests: [
          {
            time: 1795519910,
            finish: 'stop',
            prompt_tokens: 10,
            reused: 0,
            output_tokens: 5,
            decode_tok_s: 30,
            duration_s: 1,
            lane: 'chat-b',
          },
        ],
        lanes: [
          {
            lane: 'chat-b',
            requests: 1,
            drafts_offered: 0,
            drafts_accepted: 0,
            last: NOW_MS / 1000,
            state: 'idle',
            tok_s: null,
          },
        ],
      }),
    );
    // Earlier timestamp request on model-b is NOT hidden by model-a's Clear, and chat-b gets 'A'.
    expect(document.querySelectorAll('#req-body tr')).toHaveLength(1);
    expect(document.querySelector('#req-body tr .lane-tag')?.textContent).toBe('A');
  });

  it('stays hidden when there are no models', () => {
    const page = loadPage();
    page.message({ type: 'monitorModels', models: [], shown: null, picked: '' });
    expect((document.getElementById('model-shown') as HTMLElement).hidden).toBe(true);
    const wrap = document.querySelector('.st-header .model-picker-wrap') as HTMLElement;
    expect(wrap.hidden).toBe(true);
  });
});

/** The CSS inside the first `@media (<query>)` block of a section. */
function mediaBlock(css: string, query: string): string {
  const start = css.indexOf(`@media (${query})`);
  if (start < 0) throw new Error(`no @media (${query}) block found`);
  const open = css.indexOf('{', start);
  const close = css.indexOf('\n}', open);
  if (close < 0) throw new Error(`unterminated @media (${query}) block`);
  return css.slice(open + 1, close);
}

describe('The compact 0.6x section overrides the Strata 1000px/560px breakpoints', () => {
  const css = readFileSync(path.join(VENDOR, 'monitor.css'), 'utf8');
  // Only the compact 0.6x section counts: the restated rules must be Forge's
  // override, not a Strata rule from the unscaled part of the file.
  const compactStart = css.indexOf('/* Forge: a compact page');
  expect(compactStart).toBeGreaterThanOrEqual(0);
  const compact = css.slice(compactStart);

  it('keeps .metric-grid at 4 columns, .monitor-row side-by-side and .cc-bars at 2 columns from 621px up', () => {
    const wide = mediaBlock(compact, 'min-width: 621px');
    expect(wide).toContain('.metric-grid { grid-template-columns: repeat(4, minmax(0, 1fr)); }');
    expect(wide).toContain(
      '.monitor-row { grid-template-columns: minmax(min(156px, 100%), 1fr) minmax(0, 2.4fr); }',
    );
    expect(wide).toContain('.cc-bars { grid-template-columns: 1fr 1fr; }');
  });

  it('restates 2 columns for 341..620px and stacks .monitor-row and .cc-bars at 620px', () => {
    const mid = mediaBlock(compact, 'max-width: 620px');
    expect(mid).toContain('.metric-grid { grid-template-columns: repeat(2, minmax(0, 1fr)); }');
    expect(mid).toContain('.monitor-row { grid-template-columns: minmax(0, 1fr); }');
    expect(mid).toContain('.cc-bars { grid-template-columns: 1fr; }');
  });

  it('restates 1 column for the metric grid at <=340px', () => {
    expect(mediaBlock(compact, 'max-width: 340px')).toContain(
      '.metric-grid { grid-template-columns: minmax(0, 1fr); }',
    );
  });

  it('drops the unscaled min-width:1001px .monitor-row rule and keeps the 640px compact buttons', () => {
    expect(compact).not.toContain('@media (min-width: 1001px)');
    const buttons = mediaBlock(compact, 'max-width: 640px');
    expect(buttons).toContain('.st-btn, .st-input, .seg button { min-height: 0; }');
    expect(buttons).toContain('.st-btn--icon { width: 24px; height: 24px; }');
  });
});

describe('Hideable Context fill card (Lane M2)', () => {
  const css = readFileSync(path.join(VENDOR, 'monitor.css'), 'utf8');
  const compact = css.slice(css.indexOf('/* Forge: a compact page'));

  const ctxCard = (): HTMLElement => document.querySelector('.ctx-card') as HTMLElement;
  const gridKeys = (): (string | undefined)[] =>
    [...(document.getElementById('metric-cards')?.children ?? [])].map(
      (child) => (child as HTMLElement).dataset.cardKey,
    );

  it('injects the × button, hides the card on click, updates Reset layout and posts hiddenCards', () => {
    const page = loadPage();
    const card = ctxCard();
    expect(card.id).toBe('ctx-card');
    const button = card.querySelector('[data-hide-card="ctx-card"]') as HTMLElement;
    expect(button).not.toBeNull();
    expect(button.getAttribute('aria-label')).toBe('Hide Context fill');
    expect(button.getAttribute('title')).toBe('Hide Context fill');
    expect(button.className).toContain('metric-card__hide');

    button.click();
    expect(card.hidden).toBe(true);
    expect(text('reset-card-order')).toBe('Reset layout · 1 icon hidden');
    expect(page.sent.at(-1)).toEqual({
      type: 'monitorLayout',
      layout: { cardOrder: null, hiddenCards: ['ctx-card'], gpu: null },
    });
    expect(gridKeys()).not.toContain('ctx-card');
  });

  it('applyLayout restores ctx-card hidden on ready without putting it in #metric-cards', () => {
    const page = loadPage();
    page.message({ type: 'monitorLayout', layout: { hiddenCards: ['ctx-card'] } });
    expect(ctxCard().hidden).toBe(true);
    expect(text('reset-card-order')).toBe('Reset layout · 1 icon hidden');
    const keys = gridKeys();
    expect(keys).not.toContain('ctx-card');
    expect(keys).toHaveLength(19);
    expect(keys).toContain('speed');
  });

  it('Reset layout unhides ctx-card and clears hiddenCards', () => {
    const page = loadPage();
    page.message({ type: 'monitorLayout', layout: { hiddenCards: ['ctx-card', 'pcie'] } });
    expect(ctxCard().hidden).toBe(true);
    expect(text('reset-card-order')).toBe('Reset layout · 2 icons hidden');
    (document.getElementById('reset-card-order') as HTMLElement).click();
    expect(ctxCard().hidden).toBe(false);
    expect(page.sent.at(-1)).toEqual({
      type: 'monitorLayout',
      layout: { cardOrder: null, hiddenCards: null, gpu: null },
    });
    expect(text('reset-card-order')).toBe('Reset layout');
  });

  it('monitor.css carries the ctx-card hide rules and the single-column :has override', () => {
    expect(compact.length).toBeGreaterThan(0);
    expect(compact).toContain('.ctx-card { position: relative; }');
    expect(compact).toContain('.ctx-card[hidden] { display: none; }');
    expect(compact).toContain(
      '.ctx-card:hover .metric-card__hide, .ctx-card:focus-within .metric-card__hide { opacity: 1; }',
    );
    expect(compact).toContain(
      '.monitor-row:has(> .ctx-card[hidden]) { grid-template-columns: minmax(0, 1fr); }',
    );
  });
});
