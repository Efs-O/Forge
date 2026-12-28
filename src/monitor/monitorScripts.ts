/**
 * The Monitor page's vendored scripts, in load order. The page is split into classic
 * scripts that share one global scope, so a part can only call functions of the parts
 * before it while it loads (see the split note in `webview-ui/vendor/strata-monitor/README.md`).
 * `monitorHtml.ts` emits one `<script>` per entry, and `test/support/monitorPage.ts` joins
 * the same files for the DOM tests. Pure: no vscode import.
 */
export const MONITOR_SCRIPTS = [
  'monitor-core.js',
  'monitor-header.js',
  'monitor-lanes.js',
  'monitor-stats.js',
  'monitor.js',
] as const;
