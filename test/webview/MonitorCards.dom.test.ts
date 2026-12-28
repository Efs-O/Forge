// @vitest-environment jsdom
/**
 * The vendored Monitor page's stat cards, rendered: the UPS card when the read failed or the
 * reading is stale, the sparkline's gaps at a missing sample, the CPU-temperature hint, and the
 * Forge card's run model against the model the Monitor shows. The page runs as it ships, against
 * the panel markup (see `test/support/monitorPage.ts`).
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { MetricsDocument } from '../../src/monitor/monitorTypes';
import { loadMonitorPage, type MonitorPage } from '../support/monitorPage';

const pages: MonitorPage[] = [];
const loadPage = (): MonitorPage => {
  const page = loadMonitorPage();
  pages.push(page);
  return page;
};

afterEach(() => {
  for (const page of pages.splice(0)) page.dispose();
  vi.unstubAllGlobals();
});

const text = (id: string): string => document.getElementById(id)?.textContent ?? '';
const card = (key: string): HTMLElement =>
  document.querySelector(`[data-card-key="${key}"]`) as HTMLElement;
/** The `d` of one sparkline layer ("line" or "area") of a card, '' when it has none. */
const sparkPath = (key: string, layer: 'line' | 'area'): string =>
  document.querySelector<SVGPathElement>(`#sp-${key} .${layer}`)?.getAttribute('d') ?? '';

/** Tells the page which model the Monitor shows, as the host's `monitorModels` message does. */
const showModel = (page: MonitorPage, name: string): void => {
  page.message({
    type: 'monitorModels',
    models: [],
    picked: name,
    shown: { name, displayName: name, port: null, ready: true },
  });
};

const SESSION_LAST = { model: 'run-model', input_tokens: 100, context_limit: 1000, at: 1 };

describe('the UPS card', () => {
  it('shows Error with the read failure as its hint when the UPS could not be read', () => {
    const page = loadPage();
    page.run({
      hardware_static: { os: 'linux' },
      ups: { error: 'NUT upsd refused the connection' },
    });
    expect(text('sv-ups')).toBe('Error');
    expect(text('ss-ups')).toBe('NUT upsd refused the connection');
    expect(card('ups').hidden).toBe(false);
  });

  it('shows the error message as text, not as markup', () => {
    const page = loadPage();
    page.run({ hardware_static: { os: 'linux' }, ups: { error: '<b>upsd down</b>' } });
    expect(text('ss-ups')).toBe('<b>upsd down</b>');
    expect(document.querySelector('#ss-ups b')).toBeNull();
  });

  it('still shows a stale reading and says it is stale on the card', () => {
    const page = loadPage();
    page.run({
      hardware_static: { os: 'linux' },
      ups: { 'ups.status': 'OB DISCHARGING', 'battery.runtime': '600', stale: true },
    });
    expect(text('sv-ups')).toBe('On battery');
    expect(card('ups').title).toContain('stale');
  });
});

describe('the sparkline gaps', () => {
  it('breaks the line at a null sample into two segments, with no point at the gap', () => {
    const page = loadPage();
    page.run({
      hardware: { cpu_temp: 43 },
      hardware_static: { os: 'windows' },
      history: { cpu_temp: [40, 41, null, 42, 43] },
    });
    const line = sparkPath('cpu-temp', 'line');
    // Five samples sit at x = 0, 25, 50, 75, 100; the null at index 2 is x = 50 and must not be drawn.
    expect(line.match(/M/g)).toHaveLength(2);
    expect(line).not.toContain('50.00,');
    expect(sparkPath('cpu-temp', 'area').match(/M/g)).toHaveLength(2);
    expect(sparkPath('cpu-temp', 'area')).not.toContain('50.00,');
  });

  it('draws nothing when every sample is null', () => {
    const page = loadPage();
    page.run({
      hardware: {},
      hardware_static: { os: 'windows' },
      history: { cpu_temp: [null, null, null] },
    });
    expect(sparkPath('cpu-temp', 'line')).toBe('');
    expect(sparkPath('cpu-temp', 'area')).toBe('');
  });
});

describe('the CPU temperature hint', () => {
  it('names monitor.cpu in .forge/config.yaml and no longer the environment variable', () => {
    const page = loadPage();
    page.run({ hardware: {}, hardware_static: { os: 'windows' }, history: {} });
    expect(card('cpu-temp').title).toContain('set monitor.cpu in .forge/config.yaml');
    expect(card('cpu-temp').title).not.toContain('STRATA_LHM_URL');
  });
});

describe('the Forge card model', () => {
  const forgeDoc = (session: Record<string, unknown>): MetricsDocument => ({
    forge: { today: { turns: 1 }, session },
  });

  it('names the run model and says "(other model)" when it differs from the shown model', () => {
    const page = loadPage();
    showModel(page, 'shown-model');
    page.run(forgeDoc({ turns: 1, last_request: { ...SESSION_LAST, model: 'run-model' } }));
    expect(card('forge').title).toContain('run-model (other model) · last request');
    expect(text('ss-forge')).toMatch(/^run-model \(other model\) · /);
  });

  it('names the run model without "(other model)" when it is the shown model', () => {
    const page = loadPage();
    showModel(page, 'run-model');
    page.run(forgeDoc({ turns: 1, last_request: { ...SESSION_LAST, model: 'run-model' } }));
    expect(card('forge').title).toContain('run-model · last request');
    expect(card('forge').title).not.toContain('other model');
    expect(text('ss-forge')).toMatch(/^run-model · /);
    expect(text('ss-forge')).not.toContain('other model');
  });

  it('takes the run model from last_request only, not from a session.model field', () => {
    const page = loadPage();
    showModel(page, 'run-model');
    page.run(
      forgeDoc({
        model: 'session-model',
        turns: 1,
        last_request: { ...SESSION_LAST, model: 'run-model' },
      }),
    );
    expect(card('forge').title).toContain('run-model · last request');
    expect(text('ss-forge')).toMatch(/^run-model · /);
    expect(text('ss-forge')).not.toContain('session-model');
  });

  it('adds no run label to the visible sub-text when the session has no last request', () => {
    const page = loadPage();
    showModel(page, 'shown-model');
    page.run(forgeDoc({ model: 'session-model', turns: 1 }));
    expect(text('ss-forge')).not.toContain('session-model');
    expect(text('ss-forge')).not.toContain('other model');
  });

  it("keeps today's label for a Forge without a session block", () => {
    const page = loadPage();
    showModel(page, 'shown-model');
    page.run({
      forge: { today: { turns: 1 }, last_request: { ...SESSION_LAST, model: 'legacy-model' } },
    });
    expect(card('forge').title).toContain('legacy-model · last request');
    expect(card('forge').title).not.toContain('other model');
    expect(text('ss-forge')).not.toContain('legacy-model'); // the sub-text keeps its own figures, no run label
  });
});
