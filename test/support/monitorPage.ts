/**
 * Loads the vendored Monitor page the way the panel does: the panel markup, then the
 * page's scripts in `MONITOR_SCRIPTS` order, against a stubbed host bridge. Shared by the
 * DOM suites; the caller picks the jsdom environment with its own `@vitest-environment`.
 */
import { readFileSync } from 'fs';
import path from 'path';
import { vi } from 'vitest';
import { MONITOR_SCRIPTS } from '../../src/monitor/monitorScripts';
import type { MetricsDocument } from '../../src/monitor/monitorTypes';

export const ROOT = path.resolve(__dirname, '..', '..');
export const VENDOR = path.join(ROOT, 'webview-ui', 'vendor', 'strata-monitor');

/** The panel's markup as the host installs it: sprite inlined, template slots blanked,
 *  and the script placeholder removed (the scripts come from `monitorSource`). */
export function panelMarkup(): string {
  const html = readFileSync(path.join(ROOT, 'webview-ui', 'monitor.html'), 'utf8');
  return html
    .replace('${sprite}', () => readFileSync(path.join(VENDOR, 'sprite.svg'), 'utf8'))
    .replace(/\$\{(nonce|cssUri|themeKind|cspSource)\}/g, () => 'x')
    .replace('<!--MONITOR_SCRIPTS-->', '')
    .replace(/^[\s\S]*?<body>/, '')
    .replace(/<\/body>[\s\S]*$/, '');
}

/** The page's source: the given parts (all of them by default) in load order, joined the
 *  way one `new Function` body can run them. */
export function monitorSource(files: readonly string[] = MONITOR_SCRIPTS): string {
  return files.map((file) => readFileSync(path.join(VENDOR, file), 'utf8')).join('\n;\n');
}

export interface MonitorPage {
  /** Every message the page posted to the host. */
  sent: unknown[];
  /** Sends the host's `monitorMetrics` message to the page. */
  run: (metrics: MetricsDocument) => void;
  /** Sends any message to the page, as the host would. */
  message: (data: unknown) => void;
  /** Removes the window `message` listeners this page instance added, so a test can
   *  drop one page without touching another. */
  dispose: () => void;
}

/** Runs the full page against the panel markup, with the host bridge it expects. */
export function loadMonitorPage(): MonitorPage {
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
  const addListener = vi.spyOn(window, 'addEventListener');
  try {
    new Function(monitorSource())();
  } finally {
    addListener.mockRestore();
  }
  const listeners = addListener.mock.calls
    .filter(([type]) => type === 'message')
    .map(([, listener]) => listener);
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
    dispose: () => {
      for (const listener of listeners) window.removeEventListener('message', listener);
    },
  };
}
