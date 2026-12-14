// The build's esbuild options and its file-copy steps, in a module with NO side
// effects, so `scripts/documents-bundle-smoke.mjs` can bundle a documents-only
// entry point with the exact options the extension ships (F-10: a gate that
// restated the externals, format and platform would drift from the build it is
// meant to reproduce).
//
// These used to live in `esbuild.config.mjs`, which also runs the build. That
// meant any importer had to guard against starting a second build, and the guard
// was wrong: node realpaths the main module, so when the repo is reached through
// a junction or a POSIX symlink `import.meta.url` names the target while
// `argv[1]` keeps the link path, the guard says false, and `npm run build` exits
// 0 having built nothing. A side-effect-free module removes that failure mode
// instead of narrowing it.

import { copyFileSync } from 'fs';
import { mkdirSync } from 'fs';

/**
 * The extension bundle. `vscode` is provided by the host. `playwright-core` is
 * external (NOT inlined) and shipped intact next to the bundle
 * (dist/node_modules/): its launcher does runtime file lookups
 * (browsers.json, the optional chromium-bidi require) relative to its package
 * location, which break when esbuild inlines the package. See
 * docs/plans/BROWSER_DESKTOP_USE_TOOLS_PLAN.md §9.
 */
export function extensionConfig({ release = false } = {}) {
  return {
    entryPoints: ['src/extension.ts'],
    bundle: true,
    outfile: 'dist/extension.js',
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
}

/**
 * PDF pages are rendered from self-contained pdf.js modules loaded from blob
 * URLs in the isolated browser. Keep both beside the extension bundle because
 * node_modules is excluded from the VSIX.
 *
 * The third file is not for the browser. `await import('pdfjs-dist/legacy/build/pdf.mjs')`
 * in src/documents/pdf.ts is inlined into dist/extension.js (that specifier is
 * not an esbuild external), and in Node that build defaults
 * `GlobalWorkerOptions.workerSrc` to "./pdf.worker.mjs", resolved against the
 * bundle — so the legacy worker has to sit next to extension.js or every PDF
 * read fails with "Setting up fake worker failed" (F-01, found by
 * scripts/documents-bundle-smoke.mjs). Exported so that gate lays out the same
 * folder the build does: the gate cannot drift from what actually ships.
 */
export function copyPdfJs(dest = 'dist') {
  const browser = 'node_modules/pdfjs-dist/build';
  const legacy = 'node_modules/pdfjs-dist/legacy/build';
  mkdirSync(`${dest}/pdfjs`, { recursive: true });
  copyFileSync(`${browser}/pdf.mjs`, `${dest}/pdfjs/pdf.mjs`);
  copyFileSync(`${browser}/pdf.worker.mjs`, `${dest}/pdfjs/pdf.worker.mjs`);
  copyFileSync(`${legacy}/pdf.worker.mjs`, `${dest}/pdf.worker.mjs`);
}
