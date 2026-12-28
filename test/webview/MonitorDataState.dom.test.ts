// @vitest-environment jsdom
/**
 * The vendored Monitor page's data state, rendered: the context gauge from the slots, the Clear
 * cutoff across a reload and across a stale document, the Speed card's prefill, the experts in
 * VRAM, the blank and transient-error states, the state notice, the GPU temperature under the
 * picker, and the run's prefill average. Each case feeds the page the document the host sends.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { emptyCloudBlock } from '../../src/monitor/cloudState';
import type { MetricsDocument } from '../../src/monitor/monitorTypes';
import { loadMonitorPage, type MonitorPage } from '../support/monitorPage';

const text = (id: string): string => document.getElementById(id)?.textContent ?? '';
const attr = (selector: string, name: string): string | null =>
  document.querySelector(selector)?.getAttribute(name) ?? null;
const rowCount = (): number =>
  document.querySelectorAll('#req-body tr:not(:has(.muted[colspan]))').length;
const n = (value: number): string => value.toLocaleString(undefined, { maximumFractionDigits: 0 });
const oneDecimal = (value: number): string =>
  value.toLocaleString(undefined, { maximumFractionDigits: 1, minimumFractionDigits: 1 });

/** One finished request, as the host's table rows carry it. */
const row = (time: number, extra: Record<string, unknown> = {}): Record<string, unknown> => ({
  time,
  finish: 'stop',
  prompt_tokens: 1000,
  reused: 0,
  output_tokens: 10,
  prompt_ms: 1000,
  decode_tok_s: 20,
  duration_s: 1,
  ...extra,
});

const pages: MonitorPage[] = [];
function loadPage(): MonitorPage {
  const page = loadMonitorPage();
  pages.push(page);
  return page;
}

afterEach(() => {
  for (const page of pages.splice(0)) page.dispose();
});

describe('context gauge from live.slots (F3)', () => {
  const slotsDocument = (slots: unknown[]): MetricsDocument => ({
    engine: { model: 'qwen4', max_context: 262144 },
    live: { state: 'generating', queued: 0, prompt_tokens: 0, generated: 0, slots },
  });

  it('fills from the fullest slot against its own context, not the sum of the slots', () => {
    const page = loadPage();
    page.run(
      slotsDocument([
        { id: 0, state: 'generating', n_ctx: 262144, prompt_tokens: 157282, generated: 5442 },
        { id: 1, state: 'generating', n_ctx: 262144, prompt_tokens: 147945, generated: 919 },
      ]),
    );
    expect(text('ctx-pct')).toBe('62%');
    expect(text('ctx-sub')).toBe(`${n(162.724)}k / 256K`);
  });

  it('a llama-shaped document with two slots behaves the same way', () => {
    const page = loadPage();
    page.run({
      engine: { model: 'llama', max_context: 262144 },
      live: {
        state: 'generating',
        queued: 0,
        prompt_tokens: 0,
        generated: 0,
        slots: [
          { slot: 0, state: 'generating', n_ctx: 262144, prompt_tokens: 157282, generated: 5442 },
          { slot: 1, state: 'generating', n_ctx: 262144, prompt_tokens: 147945, generated: 919 },
        ],
      },
    });
    expect(text('ctx-pct')).toBe('62%');
  });

  it('a document without slots keeps the single-engine fill', () => {
    const page = loadPage();
    page.run({
      engine: { model: 'strata', max_context: 262144 },
      live: {
        state: 'generating',
        queued: 0,
        prompt_tokens: 100000,
        generated: 500,
        max_tokens: 4096,
      },
    });
    expect(text('ctx-pct')).toBe('38%');
    expect(text('ctx-sub')).toBe(`${n(100.5)}k / 256K`);
  });
});

describe('the Clear cutoff survives a reload and stale documents (F4)', () => {
  const strataDocument = (rows: Record<string, unknown>[], since?: number): MetricsDocument => ({
    engine: { model: 'strata-demo', max_context: 262144 },
    live: { state: 'idle', queued: 0 },
    requests: rows,
    ...(since == null
      ? {}
      : {
          monitor_totals_reset: true,
          monitor_totals: { since, requests: 0, prompt_tokens: 0, reused: 0, output_tokens: 0 },
        }),
  });

  it('a fresh page instance with the same document keeps the cleared rows hidden', () => {
    const first = loadPage();
    const T = 1795519000;
    const rows = [row(T - 50), row(T), row(T + 50)];
    first.run(strataDocument(rows, T));
    expect(rowCount()).toBe(1);
    first.dispose();

    // The panel is hidden and shown again: no page state carries over, only the document.
    const second = loadPage();
    second.run(strataDocument(rows, T));
    expect(rowCount()).toBe(1);
    second.run(strataDocument([...rows, row(T + 100)], T));
    expect(rowCount()).toBe(2);
  });

  it('a cloud document keeps the cleared rows hidden the same way', () => {
    const cloudDocument = (rows: Record<string, unknown>[], since: number): MetricsDocument => ({
      cloud: emptyCloudBlock('openrouter', 0),
      live: { state: 'idle', queued: 0 },
      requests: rows,
      totals: { since, requests: 0, prompt_tokens: 0, reused: 0, output_tokens: 0 },
      monitor_totals_reset: true,
    });
    const T = 1795519000;
    const first = loadPage();
    first.run(cloudDocument([row(T - 50), row(T + 50)], T));
    expect(rowCount()).toBe(1);
    first.dispose();
    const second = loadPage();
    second.run(cloudDocument([row(T - 50), row(T + 50)], T));
    expect(rowCount()).toBe(1);
  });

  it('a llama-shaped document keeps the cleared rows hidden across a reload (totals.since, no monitor_totals)', () => {
    const llamaDocument = (rows: Record<string, unknown>[], since: number): MetricsDocument => ({
      engine: { model: 'llama', max_context: 262144 },
      live: { state: 'idle', queued: 0 },
      requests: rows,
      totals: { since, requests: 0, prompt_tokens: 0, reused: 0, output_tokens: 0 },
      monitor_totals_reset: true,
    });
    const T = 1795519000;
    const rows = [row(T - 50), row(T), row(T + 50)];
    const first = loadPage();
    first.run(llamaDocument(rows, T));
    expect(rowCount()).toBe(1);
    first.dispose();
    const second = loadPage();
    second.run(llamaDocument(rows, T));
    expect(rowCount()).toBe(1);
    second.run(llamaDocument([...rows, row(T + 100)], T));
    expect(rowCount()).toBe(2);
  });

  describe('a repaint after the Clear keeps the cleared rows hidden (F4, finding 3)', () => {
    const twoGpus = {
      hardware: {
        gpu_temp: 49,
        gpus: [
          {
            index: 0,
            util: 10,
            mem_used: 1000,
            mem_total: 16311,
            temp: 49,
            power: 65,
            power_limit: 153,
          },
          {
            index: 1,
            util: 20,
            mem_used: 2000,
            mem_total: 16311,
            temp: 70,
            power: 90,
            power_limit: 153,
          },
        ],
      },
    };
    /** A refused Clear: the document carries clear_error, so a page that re-synced it would drop the Clear. */
    const refusedDocument = (rows: Record<string, unknown>[]): MetricsDocument => ({
      ...strataDocument(rows),
      ...twoGpus,
      clear_error: 'the engine did not reset its totals',
    });

    it('the GPU picker keeps the Clear the page asked for', () => {
      const page = loadPage();
      page.run(refusedDocument([row(1000), row(1001)]));
      expect(rowCount()).toBe(2);
      (document.getElementById('req-clear') as HTMLElement).click();
      expect(rowCount()).toBe(0);
      (document.querySelector('#gpu-seg [role="radio"]') as HTMLElement).click();
      expect(rowCount()).toBe(0);
    });

    it('a monitorLayout message (the host restoring the layout) keeps the Clear the page asked for', () => {
      const page = loadPage();
      page.run(refusedDocument([row(1000), row(1001)]));
      (document.getElementById('req-clear') as HTMLElement).click();
      page.message({ type: 'monitorLayout', layout: { gpu: 'all' } });
      expect(rowCount()).toBe(0);
    });

    it('Reset layout keeps the Clear the page asked for', () => {
      const page = loadPage();
      page.run(refusedDocument([row(1000), row(1001)]));
      (document.getElementById('req-clear') as HTMLElement).click();
      (document.getElementById('reset-card-order') as HTMLElement).click();
      expect(rowCount()).toBe(0);
    });
  });

  it('the rows vanish on the Clear click, before any new document', () => {
    const page = loadPage();
    page.run(strataDocument([row(1000), row(1001)]));
    expect(rowCount()).toBe(2);
    (document.getElementById('req-clear') as HTMLElement).click();
    expect(rowCount()).toBe(0);
    expect(text('req-body')).toContain('Cleared');
    expect(page.sent.at(-1)).toEqual({ type: 'monitorClear' });
  });

  it('a stale in-flight document after the click keeps the rows hidden', () => {
    const page = loadPage();
    page.run(strataDocument([row(1000), row(1001)]));
    (document.getElementById('req-clear') as HTMLElement).click();
    // A poll that was already on its way: it has no reset, so the page must not bring the rows back.
    page.run(strataDocument([row(1000), row(1001)]));
    expect(rowCount()).toBe(0);
    // The host's reset confirms the Clear, and a newer row shows.
    page.run(strataDocument([row(1000), row(1001), row(1002)], 1001));
    expect(rowCount()).toBe(1);
  });

  it('a stale document with an older since does not undo the Clear either', () => {
    const page = loadPage();
    page.run(strataDocument([row(1000)], 990));
    (document.getElementById('req-clear') as HTMLElement).click();
    page.run(strataDocument([row(1000)], 990));
    expect(rowCount()).toBe(0);
  });

  it('the Speed card uses only the rows after the cutoff', () => {
    const page = loadPage();
    const T = 1795519000;
    page.run({
      ...strataDocument(
        [
          row(T - 50, { prompt_tokens: 120000, reused: 119000, prompt_ms: 500 }),
          row(T + 50, { output_tokens: 10, decode_tok_s: 20 }),
        ],
        T,
      ),
      live: { state: 'idle', queued: 0 },
    });
    // The newer row is 1,000 tokens in 1 s; the older, cleared one would have read as 2,000.
    expect(text('mv-prefill')).toBe(`${n(1000)}t/s`);
    expect(text('state-detail')).toBe(`last: 10 tokens at ${oneDecimal(20)} tok/s`);
  });
});

describe('the Speed card prefill is the last request, not the engine mean (F21, AC18)', () => {
  const idle = (rows: Record<string, unknown>[]): MetricsDocument => ({
    engine: { model: 'strata', max_context: 262144 },
    live: { state: 'idle', queued: 0, prefill_tok_s_mean: 1218701 },
    requests: rows,
  });

  it('shows the newest row’s tokens read over its prompt time, labelled "Prefill last request"', () => {
    const page = loadPage();
    page.run(idle([row(1000, { prompt_tokens: 120000, reused: 119000, prompt_ms: 500 })]));
    expect(text('mv-prefill')).toBe(`${n(2000)}t/s`);
    expect(text('ms-prefill')).toBe('Prefill last request');
  });

  it('never reads live.prefill_tok_s_mean', () => {
    const page = loadPage();
    page.run(idle([row(1000, { prompt_tokens: 120000, reused: 119000, prompt_ms: 500 })]));
    expect(text('mv-prefill')).not.toContain('1,218,701');
  });

  it('shows live prefill_tok_s_mean labelled "Prefill now" while reading (even with no prior requests)', () => {
    const page = loadPage();
    page.run({
      engine: { model: 'strata', max_context: 262144 },
      live: {
        state: 'reading',
        queued: 0,
        prompt_read: 22154,
        prompt_total: 192084,
        prefill_tok_s_mean: 1559.3,
      },
      requests: [],
    });
    expect(text('mv-prefill')).toBe(`${n(1559)}t/s`);
    expect(text('ms-prefill')).toBe('Prefill now');
  });

  it('shows a dash labelled "Prefill last request" while reading when live prefill is 0 or absent', () => {
    const page = loadPage();
    page.run({
      engine: { model: 'strata', max_context: 262144 },
      live: {
        state: 'reading',
        queued: 0,
        prompt_read: 0,
        prompt_total: 192084,
        prefill_tok_s_mean: 0,
      },
      requests: [],
    });
    expect(text('mv-prefill')).toBe('–');
    expect(text('ms-prefill')).toBe('Prefill last request');
  });

  it('shows a dash when the newest row has no prompt time or a zero one', () => {
    const page = loadPage();
    page.run(idle([row(1000, { prompt_ms: undefined })]));
    expect(text('mv-prefill')).toBe('–');
    page.run(idle([row(1001, { prompt_ms: 0 })]));
    expect(text('mv-prefill')).toBe('–');
  });

  it('the sparkline is the same formula over the shown rows, with a gap where a row has no prompt time', () => {
    const page = loadPage();
    page.run(
      idle([
        row(1002, { prompt_ms: 1000 }),
        row(1001, { prompt_ms: undefined }),
        row(1000, { prompt_ms: 1000 }),
      ]),
    );
    // Oldest first: a point, a gap, a point. Two single-point runs: two moves, no line segment between them.
    const d = attr('#sp-prefill .line', 'd') ?? '';
    expect(d.match(/M/g)).toHaveLength(2);
    expect(d).not.toContain('L');
  });
});

describe('experts in VRAM (F22, AC19)', () => {
  it('a model with every expert resident fills the bar and names both counts', () => {
    const page = loadPage();
    page.run({
      engine: { model: 'qwen4', max_context: 262144, expert_slots: 10240, experts: 10240 },
      live: { state: 'idle', queued: 0 },
      hardware: { gpu_mem_total: 16311 },
    });
    expect(text('slots-text')).toBe(`${n(10240)} / ${n(10240)} experts`);
    expect((document.getElementById('slots-bar') as HTMLElement).style.width).toBe('100%');
  });

  it('adds the cache size only when expert_cache_mib is sent', () => {
    const page = loadPage();
    page.run({
      engine: {
        model: 'qwen4',
        max_context: 262144,
        expert_slots: 512,
        experts: 1024,
        expert_cache_mib: 4096,
      },
      live: { state: 'idle', queued: 0 },
      hardware: { gpu_mem_total: 16311 },
    });
    expect(text('slots-text')).toBe(`${n(512)} / ${n(1024)} experts · ${oneDecimal(4)} GB`);
    expect((document.getElementById('slots-bar') as HTMLElement).style.width).toBe('50%');
  });

  it('a dense model with no experts shows a dash and an empty bar', () => {
    const page = loadPage();
    page.run({
      engine: { model: 'dense', max_context: 8192 },
      live: { state: 'idle', queued: 0 },
      hardware: { gpu_mem_total: 16311 },
    });
    expect(text('slots-text')).toBe('–');
    expect((document.getElementById('slots-bar') as HTMLElement).style.width).toBe('0%');
  });
});

describe('blank and transient states (F7)', () => {
  const reading: MetricsDocument = {
    engine: { model: 'strata', max_context: 262144 },
    live: {
      state: 'generating',
      queued: 0,
      prompt_tokens: 100000,
      generated: 500,
      max_tokens: 4096,
      tok_s: 42.5,
    },
    requests: [row(1000)],
    history: { tok_s: [1, 2, 3] },
  };

  it('a transient error keeps the cards and says the reading is the last one', () => {
    const page = loadPage();
    page.run(reading);
    expect(text('ctx-pct')).toBe('38%');
    page.message({ type: 'monitorMetrics', metrics: { error: 'Strata did not answer' } });
    expect(text('state-label')).toBe('showing last reading — Strata did not answer');
    expect(text('ctx-pct')).toBe('38%');
    expect(rowCount()).toBe(1);
  });

  it('a transient error after a blank reading says only the error, not "showing last reading"', () => {
    const page = loadPage();
    page.run({ blank: true });
    page.message({ type: 'monitorMetrics', metrics: { error: 'x' } });
    expect(text('state-label')).toBe('x');
  });

  it('a blank reading empties the cards, the sparklines and the table', () => {
    const page = loadPage();
    page.run(reading);
    page.run({ blank: true, error: 'No stats' });
    expect(text('state-label')).toBe('No stats');
    expect(text('mv-speed')).toBe('–');
    expect(text('ctx-pct')).toBe('0%');
    expect(attr('#sp-speed .line', 'd')).toBe('');
    expect(text('req-body')).toContain('No requests yet');
  });
});

describe('the state notice (F8, AC7)', () => {
  it('renders the notice in the state detail, and the next reading without one replaces it', () => {
    const page = loadPage();
    const notice = 'No live engine stats for ollama-x — machine and Forge request data only';
    page.run({ engine: {}, live: { state: 'idle', queued: 0 }, notice });
    expect(text('state-detail')).toBe(notice);
    page.run({ engine: {}, live: { state: 'idle', queued: 0 } });
    expect(text('state-detail')).toBe('');
  });
});

describe('the Forge-tool calls finish word (F6)', () => {
  it('shows a tool calls badge toned like a finished request', () => {
    const page = loadPage();
    page.run({
      engine: { model: 'llama', max_context: 262144 },
      live: { state: 'idle', queued: 0 },
      requests: [row(1000, { finish: 'tool_calls' })],
    });
    const badge = document.querySelector('#req-body .st-badge');
    expect(badge?.textContent).toBe('tool calls');
    expect(badge?.className).toBe('st-badge ');
  });
});

describe('the context card temperature follows the GPU picker (F17)', () => {
  it('shows the picked GPU’s temperature, and the whole host’s when no GPU is picked', () => {
    const page = loadPage();
    const doc: MetricsDocument = {
      engine: { model: 'strata', max_context: 262144 },
      live: { state: 'idle', queued: 0 },
      hardware: {
        gpu_temp: 49,
        gpus: [
          {
            index: 0,
            util: 10,
            mem_used: 1000,
            mem_total: 16311,
            temp: 49,
            power: 65,
            power_limit: 153,
          },
          {
            index: 1,
            util: 20,
            mem_used: 2000,
            mem_total: 16311,
            temp: 70,
            power: 90,
            power_limit: 153,
          },
        ],
      },
    };
    page.run(doc);
    expect(text('temp-text')).toBe('49 °C');
    (document.querySelector('#gpu-seg [data-value="1"]') as HTMLElement).click();
    expect(text('temp-text')).toBe('70 °C');
  });
});

describe('the run’s prefill average in the totals line (F15)', () => {
  it('divides the prefill tokens by the prefill time of the rows that carry prompt_ms', () => {
    const page = loadPage();
    page.run({
      engine: { model: 'strata', max_context: 262144 },
      live: { state: 'idle', queued: 0 },
      requests: [row(1000)],
      totals: {
        since: 1795519000,
        requests: 2,
        prompt_tokens: 1000,
        reused: 0,
        output_tokens: 10,
        prompt_ms: 100,
        prefill_tokens: 500,
        prefill_ms: 250,
        decode_ms: 1000,
      },
      monitor_totals_reset: true,
    });
    expect(text('req-totals')).toContain(`at ${n(2000)} tok/s`);
    expect(text('req-totals')).not.toContain(`at ${n(10000)} tok/s`);
  });
});
