import * as esbuild from 'esbuild';
import path from 'path';
import { argv } from 'process';
import { fileURLToPath } from 'url';
import { copyFileSync, cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { buildAgentMeshMcp } from './scripts/buildAgentMeshMcp.mjs';

const watchMode = argv.includes('--watch');
const buildAll = argv.includes('--all');
const webviewOnly = argv.includes('--webview');
const release = argv.includes('--release');
const mcpOnly = argv.includes('--mcp-only');

const extensionConfig = {
  entryPoints: ['src/extension.ts'],
  bundle: true,
  outfile: 'dist/extension.js',
  // `vscode` is provided by the host. `playwright-core` is external (NOT
  // inlined) and shipped intact next to the bundle (dist/node_modules/): its
  // launcher does runtime file lookups (browsers.json, the optional
  // chromium-bidi require) relative to its package location, which break when
  // esbuild inlines the package. See docs/plans/BROWSER_DESKTOP_USE_TOOLS_PLAN.md §9.
  external: ['vscode', 'playwright-core'],
  // The agent-bus client script is a real file bundled as text (MESH_RUN_1_FINDINGS F1).
  // The Windows desktop driver is the same: a .ps1 bundled as text, written to a
  // temp file at driver start and spawned with `pwsh -File` (no script-text interpolation).
  loader: { '.sh': 'text', '.ps1': 'text', '.md': 'text', '.mjs.txt': 'text' },
  format: 'cjs',
  platform: 'node',
  target: 'node20',
  sourcemap: !release,
  minify: release,
};

// The `vscode:uninstall` script (src/uninstall.ts): runs after the extension
// folder is gone, so it gets no `vscode` module. `external: []` overrides the
// extension's externals on purpose — an accidental `import * as vscode` in that
// dependency tree then fails the build here instead of failing the uninstall on
// the owner's machine, where nothing is left to report an error to.
const uninstallConfig = {
  ...extensionConfig,
  entryPoints: ['src/uninstall.ts'],
  outfile: 'dist/uninstall.js',
  external: [],
};

const webviewConfig = {
  entryPoints: ['webview-ui/src/index.tsx'],
  bundle: true,
  outfile: 'dist/webview/main.js',
  format: 'iife',
  platform: 'browser',
  target: 'es2022',
  sourcemap: !release,
  minify: release,
  jsx: 'automatic',
  jsxImportSource: 'react',
};

// Second webview entry point — the Model Manager editor-area panel
// (F7/§2.3). Separate bundle/CSS/HTML so it shares no state with the
// sidebar chat webview; see src/sidebar/modelManager/panelHtml.ts.
const modelManagerConfig = {
  entryPoints: ['webview-ui/src/modelManager/index.tsx'],
  bundle: true,
  outfile: 'dist/webview/modelManager.js',
  format: 'iife',
  platform: 'browser',
  target: 'es2022',
  sourcemap: !release,
  minify: release,
  jsx: 'automatic',
  jsxImportSource: 'react',
};

const agentBoardConfig = {
  entryPoints: ['webview-ui/src/agentBoard/index.tsx'],
  bundle: true,
  outfile: 'dist/webview/agentBoard.js',
  format: 'iife',
  platform: 'browser',
  target: 'es2022',
  sourcemap: !release,
  minify: release,
  jsx: 'automatic',
  jsxImportSource: 'react',
};



const CSS_PARTIALS = [
  'webview-ui/styles/base.css',
  'webview-ui/styles/animations.css',
  'webview-ui/styles/layout.css',
  'webview-ui/styles/chat-header.css',
  'webview-ui/styles/sessions-panel.css',
  'webview-ui/styles/history-rows.css',
  'webview-ui/styles/messages.css',
  'webview-ui/styles/tool-rows.css',
  'webview-ui/styles/diff.css',
  'webview-ui/styles/activity-row.css',
  'webview-ui/styles/activity-group.css',
  'webview-ui/styles/highlight.css',
  'webview-ui/styles/input.css',
  'webview-ui/styles/attachments.css',
  'webview-ui/styles/dialogs.css',
  'webview-ui/styles/question-card.css',
  'webview-ui/styles/model-selector.css',
  'webview-ui/styles/empty-state.css',
];

const MODEL_MANAGER_CSS_PARTIALS = [
  'webview-ui/styles/base.css',
  'webview-ui/styles/model-manager.css',
  'webview-ui/styles/model-manager-detail.css',
];
// The Monitor panel is vendored Strata JavaScript, not a bundle: its files are copied
// as they are and only the three stylesheets are joined into the one the HTML links.
const STRATA_MONITOR_DIR = 'webview-ui/vendor/strata-monitor';
const STRATA_MONITOR_CSS_PARTIALS = ['tokens.css', 'components.css', 'monitor.css'];

function copyWebviewAssets() {
  mkdirSync('dist/webview', { recursive: true });
  const css = CSS_PARTIALS.map((f) => readFileSync(f, 'utf8')).join('\n');
  writeFileSync('dist/webview/styles.css', css);
  copyFileSync('webview-ui/index.html', 'dist/webview/index.html');

  const modelManagerCss = MODEL_MANAGER_CSS_PARTIALS.map((f) => readFileSync(f, 'utf8')).join('\n');
  writeFileSync('dist/webview/modelManager.css', modelManagerCss);
  copyFileSync('webview-ui/modelManager.html', 'dist/webview/modelManager.html');
  copyStrataMonitorAssets();
  copyFileSync('webview-ui/monitor.html', 'dist/webview/monitor.html');
}

// `webview-ui/vendor/strata-monitor/` ships as-is (license files and fonts included);
// the only build step is the single stylesheet the panel's HTML links.
function copyStrataMonitorAssets() {
  const dest = 'dist/webview/strata-monitor';
  mkdirSync(dest, { recursive: true });
  cpSync(STRATA_MONITOR_DIR, dest, { recursive: true });
  const css = STRATA_MONITOR_CSS_PARTIALS
    .map((f) => readFileSync(`${STRATA_MONITOR_DIR}/${f}`, 'utf8'))
    .join('\n');
  writeFileSync(`${dest}/monitor.css`, css);
  // The React Monitor bundle this replaced is not built any more; leaving it in
  // dist/ would ship a dead file in every VSIX (dist/webview/** is allowed there).
  for (const stale of ['dist/webview/monitor.js', 'dist/webview/monitor.js.map', 'dist/webview/monitor.css']) {
    rmSync(stale, { force: true });
  }
}

// B4: playwright-core is external and shipped intact next to the bundle, where
// the bundle's require('playwright-core') resolves it. Its launcher does runtime
// file lookups (browsers.json, the optional chromium-bidi require) relative to
// its package location, which break when inlined. Delete the old copy first so a
// stale/changed package never lingers in dist/. Its LICENSE/NOTICE ship with it.
function copyPlaywrightCore() {
  const src = 'node_modules/playwright-core';
  const dest = 'dist/node_modules/playwright-core';
  rmSync(dest, { recursive: true, force: true });
  mkdirSync('dist/node_modules', { recursive: true });
  cpSync(src, dest, { recursive: true });
}

// PDF pages are rendered from self-contained pdf.js modules loaded from blob
// URLs in the isolated browser. Keep both beside the extension bundle because
// node_modules is excluded from the VSIX.
//
// The third file is not for the browser. `await import('pdfjs-dist/legacy/build/pdf.mjs')`
// in src/documents/pdf.ts is inlined into dist/extension.js (that specifier is
// not an esbuild external), and in Node that build defaults
// `GlobalWorkerOptions.workerSrc` to "./pdf.worker.mjs", resolved against the
// bundle — so the legacy worker has to sit next to extension.js or every PDF
// read fails with "Setting up fake worker failed" (F-01, found by
// scripts/documents-bundle-smoke.mjs). Exported so that gate lays out the same
// folder the build does: the gate cannot drift from what actually ships.
export function copyPdfJs(dest = 'dist') {
  const browser = 'node_modules/pdfjs-dist/build';
  const legacy = 'node_modules/pdfjs-dist/legacy/build';
  mkdirSync(`${dest}/pdfjs`, { recursive: true });
  copyFileSync(`${browser}/pdf.mjs`, `${dest}/pdfjs/pdf.mjs`);
  copyFileSync(`${browser}/pdf.worker.mjs`, `${dest}/pdfjs/pdf.worker.mjs`);
  copyFileSync(`${legacy}/pdf.worker.mjs`, `${dest}/pdf.worker.mjs`);
}

async function build() {
  if (mcpOnly) {
    await buildAgentMeshMcp();
    console.log('Agent mesh MCP server built.');
    return;
  }
  if (watchMode) {
    await buildAgentMeshMcp();
    const extCtx = await esbuild.context(extensionConfig);
    const webCtx = await esbuild.context(webviewConfig);
    const mmCtx = await esbuild.context(modelManagerConfig);
    const boardCtx = await esbuild.context(agentBoardConfig);
    await Promise.all([extCtx.watch(), webCtx.watch(), mmCtx.watch(), boardCtx.watch()]);
    copyWebviewAssets();
    console.log('Watching for changes…');
    return;
  }

  if (webviewOnly) {
    await esbuild.build(webviewConfig);
    await esbuild.build(modelManagerConfig);
    await esbuild.build(agentBoardConfig);
    copyWebviewAssets();
    console.log('Webview built.');
    return;
  }

  await buildAgentMeshMcp();
  await esbuild.build(extensionConfig);
  console.log('Extension built.');
  await esbuild.build(uninstallConfig);
  console.log('Uninstall script built.');
  copyPlaywrightCore();
  copyPdfJs();

  if (buildAll) {
    await esbuild.build(webviewConfig);
    await esbuild.build(modelManagerConfig);
    await esbuild.build(agentBoardConfig);
    copyWebviewAssets();
    console.log('Webview built.');
  }
}

// Exported so `scripts/documents-bundle-smoke.mjs` can bundle a document-only
// entry point with these exact options (F-10: a gate that restated the externals,
// format and platform would drift from the build it is meant to reproduce).
// The build itself still runs only when this file is invoked as the build, so
// importing the config does not start a second one.
export { extensionConfig };

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  build().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
