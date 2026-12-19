import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import * as vscode from 'vscode';
import { workspace as mockWorkspace } from '../support/vscode';
import { foregroundSpawnEnv, runShellInForeground } from '../../src/tools/execHelpers';
import { ShellOutputCollector } from '../../src/tools/shellOutput';
import { makeShellTool } from '../../src/tools/shellTool';
import {
  keeperIsReady,
  shutdownJobKeeper,
  warmWindowsJobKeeper,
} from '../../src/util/windowsJobKeeper';
import { TEST_BASH } from '../support/bash';
import { removeTreeWhenFree } from '../support/removeTempTree';

/**
 * F9, measured (docs/plans/TOOL_BUGS_FIX_PLAN.md): a live window answered
 * `ls test/unit | grep -i -e ssrf -e webfetch -e fetch` with `exit 134` and no
 * listing, and the leading suspect was the Windows job object Forge puts every
 * stoppable child into (`protectProcessTree`) — the same mechanism that makes a
 * timed-out tree die (lab BUG-27), so it could not simply be dropped.
 *
 * Measured 2026-12-10, both arms through the shell tool's own foreground spawn
 * path, the difference being the injected dependency (the off arm passes a
 * no-op protection — not a config key, not an environment variable): the two
 * arms agree, and so does a plain `spawn` of Git Bash with no Forge code in the
 * process at all. The abort follows the command, not the job object: Git Bash
 * aborts `grep` when it is a pipeline stage given two or more `-e` patterns
 * (one pattern is fine, `sed -e … -e …` and `wc -l -c` are fine), and it prints
 * its own `Done … / Aborted …` job-control lines when it does.
 *
 * Measured again 2026-12-18 on GitHub's windows-latest runner (CI run
 * 50396229424): that Git Bash build runs the same pipeline clean — exit 0
 * with the full listing in both arms. The abort belongs to the local build,
 * not to every Git Bash, so pinning 134 would certify only this machine.
 *
 * So the assertion here is the one that matters: the exit code Forge answers
 * with is the code the command produced on its own. A bare `spawn` of the
 * same command runs first as that baseline (no Forge code in the process at
 * all): 134 where the build aborts, 0 where it does not — either way both
 * arms must answer the baseline, and a Forge-side abort would move an arm
 * off it.
 *
 * Windows only: the job object is Windows-only, and Git Bash is the shell the
 * report used.
 */

const runsHere = process.platform === 'win32' && TEST_BASH !== undefined;
const maybe = runsHere ? describe : describe.skip;

/** The reported command, verbatim. */
const PIPE_COMMAND = 'ls test/unit | grep -i -e ssrf -e webfetch -e fetch';
/** The same listing through a one-pattern grep, which Git Bash runs cleanly. */
const SINGLE_PATTERN = 'ls test/unit | grep -i fetch';
const roots: string[] = [];
/** What this Git Bash build answers for the raw pipeline with no Forge code in
 *  the process at all — the baseline both arms are measured against. Set in
 *  `beforeAll`: 134 on a build that aborts the multi-pattern grep, 0 on one
 *  that runs it clean. */
let rawExit: number | null = null;

async function runThroughForeground(
  command: string,
  keeperOn: boolean,
): Promise<{ code: number | null; text: string }> {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-f9-pipe-'));
  roots.push(root);
  const collector = new ShellOutputCollector(
    'f9-pipe',
    keeperOn ? 'keeper-on' : 'keeper-off',
    4_000,
    path.join(root, 'spill'),
  );
  // The on arm waits for the keeper's `ready` line, so the job really exists
  // before Git Bash forks the pipeline stages — otherwise the arm would measure
  // the no-job case and agree with the off arm for the wrong reason.
  if (keeperOn) {
    await warmWindowsJobKeeper();
    await vi.waitFor(() => expect(keeperIsReady()).toBe(true), { timeout: 20_000 });
  }
  const finished = await runShellInForeground(
    TEST_BASH!,
    ['--noprofile', '--norc', '-c', command],
    {
      cwd: process.cwd(),
      timeoutMs: 30_000,
      env: {},
      ...(keeperOn
        ? {}
        : { protectProcessTree: () => undefined, warmJobKeeper: async () => undefined }),
    },
    collector,
  );
  const capped = await collector.finish();
  return { code: finished.code, text: capped.text };
}

async function runThroughShellTool(
  command: string,
): Promise<{ code: number | null; text: string }> {
  const folders = mockWorkspace.workspaceFolders;
  const previous = folders ? [...folders] : undefined;
  // The tool resolves its cwd against the workspace; the report was run at the
  // repo root, so give it that.
  folders?.splice(0, Infinity, { uri: vscode.Uri.file(process.cwd()) });
  try {
    const text = String(
      await makeShellTool().handler(
        { command, cwd: process.cwd(), ...(process.platform === 'win32' ? { shell: 'bash' } : {}) },
        { beforeMutate: () => {} },
      ),
    );
    const matched = /^exit (\d+)/u.exec(text);
    return { code: matched ? Number(matched[1]) : null, text };
  } finally {
    folders?.splice(0, Infinity, ...(previous ?? []));
  }
}

afterAll(async () => {
  shutdownJobKeeper();
  for (const root of roots) await removeTreeWhenFree(root);
});

maybe('a Git Bash pipeline: the job object is not what changes its exit code', () => {
  // The baseline: the same command through a plain spawn, with the arm's own
  // spawn shape — the env `runShellInForeground` builds with its own
  // `foregroundSpawnEnv`, from the same empty input the arms hand it, stdin
  // ignored, and the same 30 s bound the arms run under — so the only
  // difference left is the job object. A hung probe kills at the bound and
  // answers null, which fails both arms loudly instead of hanging.
  beforeAll(() => {
    const probe = spawnSync(TEST_BASH!, ['--noprofile', '--norc', '-c', PIPE_COMMAND], {
      cwd: process.cwd(),
      env: foregroundSpawnEnv({}),
      stdio: ['ignore', 'pipe', 'pipe'],
      encoding: 'utf8',
      windowsHide: true,
      timeout: 30_000,
    });
    rawExit = probe.status;
    // Longer than the probe's own bound, so a hung bash times out inside
    // spawnSync and the arms fail on `null` with the measured line, not here.
  }, 60_000);

  it('the raw two-pattern pipeline exits the same with the keeper on and off as the bare run answers', async () => {
    const on = await runThroughForeground(PIPE_COMMAND, true);
    const off = await runThroughForeground(PIPE_COMMAND, false);
    const measured =
      `bare ${String(rawExit)} | keeper ON ${String(on.code)} | keeper OFF ${String(off.code)} | ` +
      `stderr ${JSON.stringify(off.text.slice(0, 200))}`;
    expect(on.code, `${measured}\nkeeper ON: ${on.text}`).toBe(rawExit);
    expect(off.code, `${measured}\nkeeper OFF: ${off.text}`).toBe(rawExit);
  }, 90_000);

  it('the shell tool answers exit 0 and the listing — the merged-grep retry recovers where this build aborts', async () => {
    const throughTool = await runThroughShellTool(PIPE_COMMAND);
    const measured =
      `bare ${String(rawExit)} | retry exercised: ` +
      (rawExit === 134
        ? 'yes — the tool saw the abort and re-ran with merged patterns'
        : 'no — this build runs the raw pipeline clean, so there is nothing to recover');
    expect(
      throughTool.code,
      `${measured} | shell tool exit ${String(throughTool.code)}: ${throughTool.text}`,
    ).toBe(0);
    expect(throughTool.text).toContain('WebFetchSsrf.test.ts');
    // Where the build aborts, the retry consumed the SIGABRT hint; where it
    // does not, the tool must not invent one.
    expect(throughTool.text).not.toContain('exit 134 is SIGABRT');
  }, 90_000);

  it('the same listing through a one-pattern grep runs clean, so the arms are not vacuous', async () => {
    const on = await runThroughForeground(SINGLE_PATTERN, true);
    const off = await runThroughForeground(SINGLE_PATTERN, false);
    expect(on.code, `keeper ON exit ${String(on.code)}: ${on.text}`).toBe(0);
    expect(off.code, `keeper OFF exit ${String(off.code)}: ${off.text}`).toBe(0);
    expect(on.text).toContain('.test.ts');
  }, 90_000);
});
