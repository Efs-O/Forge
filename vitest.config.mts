import { availableParallelism, constants as osConstants, setPriority } from 'os';
import * as path from 'path';
import { configDefaults, defineConfig } from 'vitest/config';

// Same rule as scripts/ci-lock.mjs: every vitest run, not only `npm run ci`, runs
// below normal priority. The config is evaluated in the main process before any
// worker forks, and the forks inherit the class, so parallel agent gates and
// `check:changed` cannot starve the desktop or the local model servers.
try {
  setPriority(0, osConstants.priority.PRIORITY_BELOW_NORMAL);
} catch (err) {
  console.log(
    `vitest.config: could not lower priority (${err instanceof Error ? err.message : String(err)}); running at normal priority.`,
  );
}

/**
 * Suites that fail when the machine is busy and pass alone.
 *
 * Every entry names what it really waits on, in one of two forms:
 * `spawns <real process>` or `measures real filesystem contention`.
 * None of them is a hang.
 * Measured 2026-11-19: six red full runs, 5 to 6 of 813 files each time, a different set every time, every file
 * green in isolation.
 *
 * Add a suite here with the run that showed it, and say which run.
 */
const SERIAL_SUITES = [
  // spawns real Git Bash, git and node: their startup exceeded 5 s in parallel
  // (2026-11-29 integrated run).
  'test/unit/AgentBridgeCli.test.ts',
  // spawns real git.
  'test/unit/AgentNoteGit.test.ts',
  'test/unit/CheckPushHygiene.test.ts',
  // spawns real node children for the CLI thread listing.
  'test/unit/CodexDiscovery.test.ts',
  // measures real filesystem contention: the durable FIFO exceeded its 1 s
  // assertion (2026-11-29 integrated run).
  'test/unit/RemoteCore.test.ts',
  // spawns real Chrome. `RenderHtmlPreviewLive` first, then the two real-Chrome
  // siblings that timed out at 30 s and 31 s under parallel load
  // (2026-12-01 windows-latest run 46597007143).
  'test/integration/RenderHtmlPreviewLive.test.ts',
  'test/integration/RenderHtmlLive.test.ts',
  'test/integration/RenderHtmlPreviewFramesLive.test.ts',
  // measures real filesystem contention: the unlock-backlog assertions timed
  // out under parallel disk contention, and a timed-out `vi.waitFor` left the
  // delivery loop rewriting state.json while `afterEach` removed the temp
  // folder (2026-12-01 windows-latest run 46597007143).
  'test/unit/RemoteOutboxDelivery.test.ts',
  // measures real filesystem contention: the cohort test whose member artifact
  // could not be persisted took 4.7 s against the 5 s default
  // (local Windows full CI run 2026-12-01).
  'test/unit/AgentReplyBatch.test.ts',
  // spawns a real shell through the tool under test. Timed out at 5 s under
  // parallel CPU load in two local Windows full CI runs 2026-12-01; passes in
  // ~50 ms standalone.
  'test/unit/ApprovalKeyWalls.test.ts',
  // measures real filesystem contention: a steering test leaves a Codex request
  // writing in the bus folder while the teardown removes it.
  'test/unit/AgentToAgentRelay.test.ts',
  // measures real filesystem contention: rename and lock on the real
  // filesystem, including a spawned child that holds the handle.
  'test/unit/AtomicWrite.test.ts',
  'test/unit/AtomicWriteAsync.test.ts',
  'test/unit/AtomicWriteContention.test.ts',
  'test/unit/AtomicWriteWindows.test.ts',
  // spawns a real shell through the tool under test.
  'test/unit/ChatRuleApprovalDispatch.test.ts',
  // spawns real node children running the fake CLI fixture.
  'test/unit/CliSessionRegistry.test.ts',
  // measures real filesystem contention: writes real .docx and .pdf files.
  'test/unit/ExportDocumentTool.test.ts',
  // measures real filesystem contention: config files in a temp folder.
  'test/unit/ExternalGpuOverlap.test.ts',
  // measures real filesystem contention: archives real session files.
  'test/unit/HistoryArchive.test.ts',
  // measures real filesystem contention: stats real gguf files.
  'test/unit/ModelManagerSnapshot.test.ts',
  // measures real filesystem contention: sd server owner records on disk.
  'test/unit/SdServerIdle.test.ts',
  // spawns real Git Bash children, and their grandchildren, for a job object
  // to kill; the tree walk is asked of the OS, so it cannot be faked.
  'test/unit/WindowsJobObjectKill.test.ts',
];

/**
 * Workers for the group-0 pool. Ten leaves the desktop and the local model
 * servers room on this 16-thread PC; the clamp keeps a 4-vCPU runner or the
 * laptop on vitest's own default (threads - 1) instead of over-committing it.
 */
export const POOL_WORKERS = Math.min(10, Math.max(availableParallelism() - 1, 1));

// Mirrors esbuild's text loaders: scripts and shipped Markdown imports are
// their source text rather than parsed modules.
const scriptAsText = {
  name: 'script-as-text',
  transform(code: string, id: string) {
    if (
      id.replace(/\\/gu, '/').endsWith('/.forge/tmp/forge-mesh-mcp.mjs.txt') ||
      id.endsWith('.sh') ||
      id.endsWith('.ps1') ||
      id.endsWith('.md')
    ) {
      return `export default ${JSON.stringify(code)};`;
    }
    return undefined;
  },
};

/** The `vscode` module every unit test imports, stubbed for the run. */
const resolve = {
  alias: {
    vscode: path.resolve(import.meta.dirname, 'test', 'support', 'vscode.ts'),
  },
};

/**
 * What every project has to carry itself, because an inline project does NOT
 * inherit the root `test` block.
 *
 * Three things live here (the first two used to sit at the root only):
 * • the temp guard's per-file half, which narrows `os.tmpdir()` to the file's
 *   own folder and stubs `defaultPolicyPath`; without it a suite writing a temp
 *   `config.yaml` reads the owner's real `~/.forge/policy.yaml`.
 *   Measured 2026-11-20: 122 failures across 22 files.
 * • the timeout allowance, for every run. `testTimeout` and `hookTimeout` are
 *   project options - neither is in Vitest's `NonProjectOptions` list - so a
 *   root-only copy would leave both projects on the 5 s default and bring back
 *   the three Windows runs of 0.17.199-0.17.200 that failed on five separate
 *   timeouts, none of them a hang. The allowance is no longer CI-only (BL-068):
 *   three red local full runs at one green tree, every failure a
 *   `Test timed out in 5000ms` on a rotating file the change never touched.
 * • one CI retry. A runner hiccup - a child spawn or a browser render that
 *   misses its own 30 s cap under load - is not a defect, and the suite passes
 *   on the second try. `retry` is only set under `CI`: locally a failure is
 *   real and must stop. Measured 2026-12-11: the Publish workflow ran the full
 *   suite and went red on a different rotating pair every run (AgentToAgentRelay,
 *   then DesktopTransport "echo" 30 s, then SessionLayout.browser Edge 30 s) on
 *   a tree the 3-OS `ci.yml` matrix passed green.
 *
 * Exported so `test/unit/VitestProjects.test.ts` can check the `CI` half, which
 * a local run never exercises. `globalSetup` is deliberately NOT here: it runs
 * once for the whole run, and a per-project copy would create the run folder
 * twice.
 */
export function projectTestOptions(env: Record<string, string | undefined> = process.env): {
  setupFiles: string[];
  testTimeout?: number;
  hookTimeout?: number;
  retry?: number;
} {
  return {
    setupFiles: ['test/support/tempGuard.setup.ts'],
    testTimeout: 20_000,
    hookTimeout: 20_000,
    ...(env['CI'] ? { retry: 1 } : {}),
  };
}

export default defineConfig({
  plugins: [scriptAsText],
  resolve,
  test: {
    // What stays at the root is what Vitest treats as global: the run folder
    // (created once, by the global setup) and coverage (merged across projects,
    // thresholds unchanged). Everything a suite needs per file is in
    // `projectTestOptions`, because a project does not inherit this block.
    globalSetup: ['test/support/tempGuard.global.ts'],
    coverage: {
      provider: 'v8',
      // `src/**/*.ts` plus the webview source: webview code IS counted, and it
      // said so only by accident before 2026-12-02. @vitest/coverage-v8 4.1.11
      // filters the finished map by file existence alone (`excludeAfterRemap`
      // defaults to false, provider.js:58-64), so every file a test executes
      // lands in the report whatever `include` says; `include` only decides
      // which NEVER-executed files are added at 0% (provider.js:52-55, and only
      // when the whole suite runs). The 42 `test/webview/*.dom.test.ts` suites
      // import `webview-ui/src/**`, so those files were in the totals with
      // nothing in this config to say they should be. Naming the glob here also
      // puts the never-executed webview files in the denominator, the way `src`
      // files already are — measured 2026-12-02, that is 27 statements, 17
      // branches, 7 functions and 23 lines, because 91 of the 95 files there
      // are executed.
      include: ['src/**/*.ts', 'webview-ui/src/**/*.{ts,tsx}'],
      exclude: ['src/extension.ts'],
      // Thresholds are computed from the coverage map, not from a reporter.
      // Nothing reads `coverage/`, so the default html, clover and json files
      // and the 1,400-line table are not written.
      reporter: ['text-summary'],
      // Measured on this Windows PC on 2026-12-02 by
      // `node scripts/ci-lock.mjs npm run test:coverage` (909 files, 10969
      // tests): statements 82.94, branches 76.85, functions 81.19, lines 85.14.
      // (Before the webview glob was named: 82.97, 76.87, 81.23, 85.16.) Each
      // floor is that value rounded down to a whole percent, minus 2 for the
      // Linux and macOS runs, where the Windows and Git Bash tests skip.
      // `npm run ci` now runs `test:coverage` (package.json `ci:steps`), so
      // these floors are enforced rather than decorative.
      thresholds: {
        statements: 80,
        lines: 83,
        functions: 79,
        branches: 74,
      },
    },
    // Vitest does not run this file as a project of its own, so both halves of
    // the suite are declared here - each with its own copy of the plugin, the
    // `vscode` alias and `projectTestOptions`, none of which an inline project
    // inherits. `maxWorkers`, `fileParallelism` and `sequence.groupOrder` are
    // not in Vitest's NonProjectOptions list either, so they can be set for one
    // project instead of for the whole run, which is the point: the 797 suites
    // that pass side by side keep their workers, and the 18 that do not get a
    // machine to themselves - after the rest have finished, not beside them.
    projects: [
      {
        plugins: [scriptAsText],
        resolve,
        test: {
          ...projectTestOptions(),
          name: 'parallel',
          include: ['test/**/*.test.ts'],
          exclude: [...configDefaults.exclude, ...SERIAL_SUITES],
          // Groups run lowest-first, so the serial project starts when this
          // pool has drained. Same-numbered groups share a machine, and every
          // other suite is in group 0.
          sequence: { groupOrder: 0 },
          maxWorkers: POOL_WORKERS,
        },
      },
      {
        plugins: [scriptAsText],
        resolve,
        test: {
          ...projectTestOptions(),
          name: 'serial',
          include: SERIAL_SUITES,
          exclude: [...configDefaults.exclude],
          sequence: { groupOrder: 1 },
          // Two files at a time, and still only after the parallel pool has
          // drained, so the pair shares the machine with each other and with
          // nothing else. One at a time was the wrong trade: the 40 s Chrome
          // suite held up the 17 files behind it while 16 cores sat idle.
          // Measured 2026-11-26: docs/reports/ci-speed-2026-11-26.md.
          maxWorkers: 2,
        },
      },
    ],
  },
});
