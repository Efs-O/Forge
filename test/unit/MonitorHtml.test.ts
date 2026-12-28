/**
 * `buildMonitorHtml`: the Monitor panel's document. Both paths (the built template and the
 * fallback) must load the same five scripts, in `MONITOR_SCRIPTS` order, each under the
 * panel's nonce, and must not leave the template's script placeholder in the page.
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as vscode from 'vscode';
import { buildMonitorHtml } from '../../src/monitor/monitorHtml';
import { MONITOR_SCRIPTS } from '../../src/monitor/monitorScripts';

const REAL_TEMPLATE = path.resolve(import.meta.dirname, '..', '..', 'webview-ui', 'monitor.html');
const SCRIPT_TAG = /<script nonce="[^"]+" src="https:\/\/webview\.test\/([^"]+)"><\/script>/g;

// The shim has no ColorThemeKind, and monitorHtml reads it on every build; the enum's
// values are the real ones, and the shim's window has no active theme, so the page is dark.
vi.mock('vscode', async (importOriginal) => ({
  ...(await importOriginal<typeof import('vscode')>()),
  ColorThemeKind: { Light: 1, Dark: 2, HighContrast: 3, HighContrastLight: 4 },
}));

let extensionDir: string;

/** A webview whose resource URIs are readable: each one ends in its file name. */
const webview = {
  cspSource: 'https://webview.test',
  asWebviewUri: (uri: vscode.Uri) =>
    vscode.Uri.parse(`https://webview.test/${path.basename(uri.fsPath)}`),
} as vscode.Webview;

function extensionUri(): vscode.Uri {
  return vscode.Uri.file(extensionDir);
}

/** The file names of every `<script nonce=…>` tag, in the order the page loads them. */
function loadedScripts(html: string): string[] {
  return [...html.matchAll(SCRIPT_TAG)].map((match) => match[1] ?? '');
}

beforeEach(() => {
  extensionDir = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-monitor-html-'));
});

afterEach(() => {
  fs.rmSync(extensionDir, { recursive: true, force: true });
});

describe('buildMonitorHtml: the script tags', () => {
  it('with the built template, loads the five scripts in MONITOR_SCRIPTS order', () => {
    // The template sits beside the vendored folder: dist/webview/monitor.html.
    const templateDir = path.join(extensionDir, 'dist', 'webview');
    fs.mkdirSync(templateDir, { recursive: true });
    fs.copyFileSync(REAL_TEMPLATE, path.join(templateDir, 'monitor.html'));

    const html = buildMonitorHtml(extensionUri(), webview);

    expect(html.match(/<script nonce=/g)).toHaveLength(5);
    expect(loadedScripts(html)).toEqual([...MONITOR_SCRIPTS]);
    expect(html).not.toContain('<!--MONITOR_SCRIPTS-->');
  });

  it('without the template, the fallback page loads the same five scripts in the same order', () => {
    const html = buildMonitorHtml(extensionUri(), webview);

    expect(html.match(/<script nonce=/g)).toHaveLength(5);
    expect(loadedScripts(html)).toEqual([...MONITOR_SCRIPTS]);
    expect(html).not.toContain('<!--MONITOR_SCRIPTS-->');
  });
});
