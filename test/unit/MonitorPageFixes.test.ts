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
function loadPage(): { sent: unknown[]; run: (metrics: MetricsDocument) => void } {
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
  };
}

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
});