// @vitest-environment jsdom
/**
 * The Monitor page's script split. The page is five classic scripts that share one global
 * scope, so a part can only call functions of the parts before it while it loads. The
 * page runs as one joined body in the DOM suites, which hides that order; this loads each
 * prefix on its own, the way the panel does, and fails if a part needs a later one.
 */
import { readdirSync } from 'fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MONITOR_SCRIPTS } from '../../src/monitor/monitorScripts';
import { VENDOR, monitorSource, panelMarkup } from '../support/monitorPage';

function stubHostBridge(): void {
  vi.stubGlobal('acquireVsCodeApi', () => ({
    getState: () => ({}),
    setState: () => undefined,
    postMessage: () => true,
  }));
}

describe('Monitor page script split', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('lists exactly the vendored .js files, in MONITOR_SCRIPTS', () => {
    const onDisk = readdirSync(VENDOR)
      .filter((file) => file.endsWith('.js'))
      .sort();
    expect([...MONITOR_SCRIPTS].sort()).toEqual(onDisk);
  });

  // Part k loads after parts 1..k-1 only, so a load-time call into a later part throws here.
  for (let k = 1; k < MONITOR_SCRIPTS.length; k++) {
    it(`parts 1-${k} load on the panel markup without a load-time error`, () => {
      stubHostBridge();
      document.documentElement.innerHTML = `<head></head><body>${panelMarkup()}</body>`;
      expect(() => new Function(monitorSource(MONITOR_SCRIPTS.slice(0, k)))()).not.toThrow();
    });
  }
});
