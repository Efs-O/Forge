import * as esbuild from 'esbuild';
import { argv } from 'process';
import { copyFileSync, cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { buildAgentMeshMcp } from './scripts/buildAgentMeshMcp.mjs';
import { copyPdfJs, extensionConfig } from './scripts/esbuild-options.mjs';

const watchMode = argv.includes('--watch');
const buildAll = argv.includes('--all');
const webviewOnly = argv.includes('--webview');
const release = argv.includes('--release');
const mcpOnly = argv.includes('--mcp-only');

// The extension bundle's options and the file-copy steps now live in
// `scripts/esbuild-options.mjs`, a module with no side effects:
// `scripts/documents-bundle-smoke.mjs` needs the exact same options, and an
// importer of a module that also runs a build has to guard against starting a
// second one — a guard node itself can defeat (see that file's header).
//
// The `vscode:uninstall` script (src/uninstall.ts): runs after the extension
// folder is gone, so it gets no `vscode` module. `external: []` overrides the
// extension's externals on purpose — an accidental `import * as vscode` in that
// dependency tree then fails the build here instead of failing the uninstall on
// the owner's machine, where nothing is left to report an error to.
const uninstallConfig = {
  ...extensionConfig({ release }),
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



// Shared by every bundled page. The agent board imports it from its own stylesheet.
const SCROLLBAR_CSS = 'webview-ui/styles/scrollbar.css';

const CSS_PARTIALS = [
  'webview-ui/styles/base.css',
  SCROLLBAR_CSS,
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
  SCROLLBAR_CSS,
  'webview-ui/styles/model-manager.css',
  'webview-ui/styles/model-manager-detail.css',
];
// The Monitor panel is vendored Strata JavaScript, not a bundle: its files are copied
// as they are and its three stylesheets are joined, with the shared scrollbar, into
// the one the HTML links.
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
  const css = [...STRATA_MONITOR_CSS_PARTIALS.map((f) => `${STRATA_MONITOR_DIR}/${f}`), SCROLLBAR_CSS]
    .map((f) => readFileSync(f, 'utf8'))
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

async function build() {
  if (mcpOnly) {
    await buildAgentMeshMcp();
    console.log('Agent mesh MCP server built.');
    return;
  }
  if (watchMode) {
    await buildAgentMeshMcp();
    const extCtx = await esbuild.context(extensionConfig({ release }));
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
  await esbuild.build(extensionConfig({ release }));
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

// This file is the build entry point and nothing else, so it runs the build
// outright rather than guarding "am I the main module". That guard was a real
// defect: node realpaths the main module, so when the repo is reached through a
// junction or a POSIX symlink `import.meta.url` names the target while `argv[1]`
// keeps the link path, the guard answers false, and `npm run build` exits 0
// having built nothing and left the old `dist/` in place. The options and copy
// steps a gate needs are in `scripts/esbuild-options.mjs` for the same reason:
// a side-effect-free module needs no guard at all.
build().catch((err) => {
  console.error(err);
  process.exit(1);
});
