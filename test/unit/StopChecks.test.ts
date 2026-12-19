import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ChatMessage, ToolCall } from '../../src/llm/types';

const { streamModelChatCompletion } = vi.hoisted(() => ({
  streamModelChatCompletion: vi.fn(),
}));
vi.mock('../../src/llm/ChatClient', () => ({ streamModelChatCompletion }));

import { runToolCallingLoop } from '../../src/agent/ToolCallingLoop';
import { TurnEvidence } from '../../src/agent/turnEvidence';
import {
  applyStopChecks,
  countStopCheckBlocks,
  MAX_STOP_CHECK_BLOCKS,
  s1Failures,
  s2Failures,
  STOP_CHECK_MARKER,
  type GateDeclaration,
  type StopChecksWiring,
} from '../../src/agent/stopChecks';

/** The shape this repo declares in `.forge/config.yaml`: each gate lists the
 *  commands that may satisfy it, matched as programs, not as substrings. */
const DECLARATION: GateDeclaration = {
  tests: ['vitest', 'npm run check:changed', 'npm run ci'],
  typecheck: ['npm run type-check', 'npm run check:changed', 'npm run ci', 'tsc'],
  source_roots: ['src'],
  test_roots: ['test'],
};

function evidenceWith(mutations: string[], commands: string[]): TurnEvidence {
  const evidence = new TurnEvidence();
  evidence.recordMutation(mutations);
  for (const command of commands) evidence.recordCommand(command, 0);
  return evidence;
}

interface Handlers {
  onToken: (t: string) => void;
  onReasoning: (t: string) => void;
  onDone: (finishReason: string | null) => void;
  onToolCalls: (calls: ToolCall[]) => void;
}

function runOptions(messages: ChatMessage[], overrides: Record<string, unknown> = {}) {
  return {
    resolveBaseUrl: async () => 'http://localhost:0',
    model: { name: 'test-model' } as never,
    messages,
    getToolDefinitions: () => [{ type: 'function', function: { name: 'read_file' } }] as never,
    dispatchToolCalls: async (calls: ToolCall[], msgs: ChatMessage[]) => {
      for (const c of calls) {
        msgs.push({
          role: 'tool',
          content: 'file contents',
          tool_call_id: c.id,
          name: 'read_file',
        });
      }
    },
    signal: new AbortController().signal,
    maxRounds: 5,
    nativeTools: true,
    ...overrides,
  };
}

/** Answers with the given texts in order, then stops. */
function scriptRounds(...answers: string[]) {
  let round = 0;
  streamModelChatCompletion.mockImplementation(
    async (_url: string, _request: unknown, _model: unknown, h: Handlers) => {
      round += 1;
      const answer = answers[round - 1] ?? 'final answer';
      h.onToken(answer);
      h.onDone('stop');
    },
  );
}

describe('s1Failures — a gate ran if code changed', () => {
  it('asks for the test gate when any declared-root path changed', () => {
    const failures = s1Failures(DECLARATION, evidenceWith(['src/a.ts'], []));
    expect(failures).toHaveLength(2);
    expect(failures[0]).toContain('no test gate ran');
  });

  it('does not demand the type-check for a test-only change', () => {
    const failures = s1Failures(DECLARATION, evidenceWith(['test/unit/x.test.ts'], []));
    expect(failures).toHaveLength(1);
    expect(failures[0]).toContain('no test gate ran');
  });

  it('counts only in-root paths in the S1 file count', () => {
    const evidence = evidenceWith(['src/a.ts', '.forge/tmp/scratch.md', 'docs/note.md'], []);
    const failures = s1Failures(DECLARATION, evidence);
    expect(failures).toHaveLength(2);
    expect(failures[0]).toContain('S1: 1 file(s) changed');
  });

  it('passes when both gates ran', () => {
    const evidence = evidenceWith(
      ['src/a.ts', 'test/b.test.ts'],
      ['npx vitest run test/unit/x.test.ts', 'npm run type-check'],
    );
    expect(s1Failures(DECLARATION, evidence)).toEqual([]);
  });

  it('ignores changes outside the declared roots', () => {
    expect(s1Failures(DECLARATION, evidenceWith(['docs/x.md'], []))).toEqual([]);
  });

  it('a red gate is not evidence', () => {
    const evidence = new TurnEvidence();
    evidence.recordMutation(['src/a.ts', 'test/b.test.ts']);
    evidence.recordCommand('npx vitest run test/unit/x.test.ts', 1);
    evidence.recordCommand('npm run type-check', 1);
    // Both gates ran, both failed: the change is not proven good.
    expect(s1Failures(DECLARATION, evidence)).toHaveLength(2);
  });

  it('a gate whose exit code is masked by a later segment is not evidence (BL-098)', () => {
    const evidence = new TurnEvidence();
    evidence.recordMutation(['src/a.ts', 'test/b.test.ts']);
    // Both lines exit 0, and neither exit code belongs to the gate: a pipeline
    // answers with its last stage, a `;` chain with its last command. The suite
    // can be red and the stop check still sees a passing gate.
    evidence.recordCommand('npx vitest run test/unit/x.test.ts 2>&1 | tail -20', 0);
    evidence.recordCommand('npm run type-check > .forge/tmp/tc.log; echo done', 0);
    expect(s1Failures(DECLARATION, evidence)).toHaveLength(2);
  });

  it('a gate backgrounded before another command is not evidence either (BL-098)', () => {
    const evidence = new TurnEvidence();
    evidence.recordMutation(['src/a.ts']);
    evidence.recordCommand('npm run ci & echo started', 0);
    expect(s1Failures(DECLARATION, evidence)).toHaveLength(2);
  });

  it.each([
    // A trailing `&` backgrounds the gate: the shell exits 0 on starting it.
    'npm run ci &',
    // The gate may never have run: the left side succeeded, so 0 proves nothing.
    'true || npx vitest run',
    // `FOO=1` runs no program, but it still ends the chain and its status wins.
    'npx vitest run; FOO=1',
    'npx vitest run; FOO=1 && echo done',
  ])(
    'a gate whose status is dropped by &, ||, or a wordless command after it is not evidence: %s',
    (command) => {
      const evidence = new TurnEvidence();
      evidence.recordMutation(['src/a.ts']);
      evidence.recordCommand(command, 0);
      // Exactly 2: the test gate AND the type-check are both unproven. Asserting
      // only "some failure" would pass even if the masked test gate were accepted,
      // because these commands never satisfy the type-check gate either.
      expect(s1Failures(DECLARATION, evidence)).toHaveLength(2);
    },
  );

  it('counts the unmasked run when a command runs the gate twice (BL-098)', () => {
    const evidence = evidenceWith(
      ['test/unit/x.test.ts'],
      ['npx vitest run | tail -20; npx vitest run'],
    );
    expect(s1Failures(DECLARATION, evidence)).toEqual([]);
  });

  it('a gate joined by && keeps its exit code visible (BL-098)', () => {
    // `&&` short-circuits, so a 0 for the whole line can only mean every
    // joined command, the gate included, returned 0. Rejecting this shape would
    // block the form lanes actually type.
    const evidence = evidenceWith(
      ['src/a.ts', 'test/b.test.ts'],
      ['npx vitest run test/unit/x.test.ts && echo done', 'npm run type-check && git status'],
    );
    expect(s1Failures(DECLARATION, evidence)).toEqual([]);
  });

  it('a background run with no exit code yet is not evidence either', () => {
    const evidence = new TurnEvidence();
    evidence.recordMutation(['src/a.ts']);
    evidence.recordCommand('npm run ci', null);
    expect(s1Failures(DECLARATION, evidence)).toHaveLength(2);
  });

  it('accepts any of the declared gates, including npm run check:changed and bare tsc', () => {
    const evidence = evidenceWith(['src/a.ts'], ['npm run check:changed', 'npx tsc --noEmit']);
    expect(s1Failures(DECLARATION, evidence)).toEqual([]);
  });

  it('one command that runs both gates satisfies both: npm run ci', () => {
    // The defect this pins: the type-check list once named only `npm run
    // type-check` and `tsc`, so a lane that ran the sanctioned full CI and
    // nothing else was blocked for "no type-check ran".
    const evidence = evidenceWith(['src/a.ts'], ['npm run ci']);
    expect(s1Failures(DECLARATION, evidence)).toEqual([]);
  });

  it('does not count a command that only names the gate: a search, an echo, a commit message', () => {
    const evidence = evidenceWith(
      ['src/a.ts'],
      ['rg -n vitest src', 'echo vitest', 'git commit -m "run vitest first"'],
    );
    expect(s1Failures(DECLARATION, evidence)).toHaveLength(2);
  });

  it('reads a declared root against the workspace, not any folder named src', () => {
    const evidence = evidenceWith(['/home/user/src/work/other.ts'], []);
    // Without a workspace root the loose reading still matches.
    expect(s1Failures(DECLARATION, evidence)).toHaveLength(2);
    // With one, a path outside the workspace is not this workspace's src.
    expect(s1Failures(DECLARATION, evidence, '/home/user/work')).toEqual([]);
    const inside = evidenceWith(['/home/user/work/src/a.ts'], []);
    expect(s1Failures(DECLARATION, inside, '/home/user/work')).toHaveLength(2);
  });
});

describe('s1Failures — the printed-status shape (the S1 defect, 2026-12-15)', () => {
  // The three lines the push chat ran, verbatim: the shell reports tee's code,
  // but the gate's own status is printed in the output.
  const ciLine = 'npm run ci > log 2>&1; echo "ci exit: $?" | tee -a log';
  const tcLine = 'npm run type-check > log 2>&1; echo "tc exit: $?" | tee -a log';
  const testLine = 'npm test > log 2>&1; echo "test exit: $?" | tee -a log';
  const PRINTED_DECLARATION: GateDeclaration = {
    tests: ['npm test', 'npm run ci'],
    typecheck: ['npm run type-check'],
  };

  function evidenceWithRuns(
    mutations: string[],
    runs: Array<[string, number | null, string?]>,
  ): TurnEvidence {
    const evidence = new TurnEvidence();
    evidence.recordMutation(mutations);
    for (const [command, exitCode, output] of runs)
      evidence.recordCommand(command, exitCode, output);
    return evidence;
  }

  it('counts all three defect lines when the printed status is 0', () => {
    const evidence = evidenceWithRuns(
      ['src/a.ts', 'test/b.test.ts'],
      [
        [ciLine, 0, 'ci exit: 0'],
        [tcLine, 0, 'tc exit: 0'],
        [testLine, 0, 'test exit: 0'],
      ],
    );
    expect(s1Failures(PRINTED_DECLARATION, evidence)).toEqual([]);
  });

  it('does not count a red printed status, and the cause names it', () => {
    const evidence = evidenceWithRuns(
      ['src/a.ts', 'test/b.test.ts'],
      [
        [ciLine, 0, 'ci exit: 1'],
        [tcLine, 0, 'tc exit: 0'],
      ],
    );
    const failures = s1Failures(PRINTED_DECLARATION, evidence);
    expect(failures).toHaveLength(1);
    expect(failures[0]).toContain('printed exit 1');
    expect(failures[0]).not.toContain('foreground');
  });

  it('does not count an echo redirected to a file, and the cause names the echo', () => {
    const evidence = evidenceWithRuns(
      ['src/a.ts'],
      [
        ['npm run ci > log 2>&1; echo "exit: $?" >> log', 0, undefined],
        ['npm run type-check', 0, undefined],
      ],
    );
    const failures = s1Failures(PRINTED_DECLARATION, evidence);
    expect(failures).toHaveLength(1);
    expect(failures[0]).toContain('writes to a file');
  });

  it('keeps the foreground message for a background run', () => {
    // A test-only change: the type-check gate has no run at all, so the only
    // failure is the test gate's, and it carries the foreground hint.
    const evidence = evidenceWithRuns(['test/a.test.ts'], [['npm run ci', null, undefined]]);
    const failures = s1Failures(PRINTED_DECLARATION, evidence);
    expect(failures).toHaveLength(1);
    expect(failures[0]).toContain('Run it in the foreground');
  });

  it('BL-098 stays: a pipe to tail is still not evidence, and names tail', () => {
    const evidence = evidenceWithRuns(
      ['src/a.ts'],
      [
        ['npm test 2>&1 | tail -20', 0, 'some output'],
        ['npm run type-check', 0, undefined],
      ],
    );
    const failures = s1Failures(PRINTED_DECLARATION, evidence);
    expect(failures).toHaveLength(1);
    expect(failures[0]).toContain('`tail`');
  });
});

describe('s1Failures — the ci-lock wrapper and the saved exit status (S1, 2026-12-17)', () => {
  // The failing lane command in shape: two gates wrapped in the CI lock, each
  // saving its own exit status, one combined echo at the end. S1 used to miss
  // both shapes, silently re-nudge, and make the lane re-run the gates.
  const LANE =
    'node scripts/ci-lock.mjs npm run type-check > .forge/laneA-typecheck-5.log 2>&1; ' +
    'tc=$?; tail -n 2 .forge/laneA-typecheck-5.log; ' +
    'node scripts/ci-lock.mjs npx vitest run test/unit/x.test.ts > .forge/laneA-vitest-3.log 2>&1; ' +
    'vt=$?; tail -n 8 .forge/laneA-vitest-3.log; ' +
    'echo "type-check exit: $tc, vitest exit: $vt"';

  function evidenceWithRuns(
    mutations: string[],
    runs: Array<[string, number | null, string?]>,
  ): TurnEvidence {
    const evidence = new TurnEvidence();
    evidence.recordMutation(mutations);
    for (const [command, exitCode, output] of runs) {
      evidence.recordCommand(command, exitCode, output);
    }
    return evidence;
  }

  it('passes on the green chained lane command', () => {
    const evidence = evidenceWithRuns(
      ['src/a.ts', 'test/b.test.ts'],
      [[LANE, 0, 'type-check exit: 0, vitest exit: 0']],
    );
    expect(s1Failures(DECLARATION, evidence)).toEqual([]);
  });

  it('names the failing gate when one of them prints 1', () => {
    const redTc = evidenceWithRuns(
      ['src/a.ts', 'test/b.test.ts'],
      [[LANE, 0, 'type-check exit: 1, vitest exit: 0']],
    );
    const failures = s1Failures(DECLARATION, redTc);
    expect(failures).toHaveLength(1);
    expect(failures[0]).toContain('printed exit 1');
    const redVt = evidenceWithRuns(
      ['src/a.ts', 'test/b.test.ts'],
      [[LANE, 0, 'type-check exit: 0, vitest exit: 1']],
    );
    const symmetric = s1Failures(DECLARATION, redVt);
    expect(symmetric).toHaveLength(1);
    expect(symmetric[0]).toContain('printed exit 1');
  });

  it('counts a lone wrapped gate whose exit the shell reports', () => {
    const evidence = evidenceWithRuns(
      ['src/a.ts'],
      [
        ['node scripts/ci-lock.mjs npm run type-check', 0],
        ['npx vitest run', 0],
      ],
    );
    expect(s1Failures(DECLARATION, evidence)).toEqual([]);
  });
});

describe('s2Failures — no leftovers list', () => {
  it('blocks a final answer that ends with a leftovers list', () => {
    const text = 'Done. The fix landed.\n\nLeftovers:\n- push the tag\n- update CHANGES.md';
    expect(s2Failures(text)).toHaveLength(1);
    expect(s2Failures(text)[0]).toContain('leftovers list');
  });

  it('ignores a mention mid-answer or a list followed by prose', () => {
    expect(s2Failures('Leftovers matter here; this run has none.')).toEqual([]);
    expect(
      s2Failures('Leftovers:\n- one item\n\nBut everything else is finished and pushed.'),
    ).toEqual([]);
  });
});

describe('applyStopChecks — the seam itself', () => {
  function input(overrides: Partial<Parameters<typeof applyStopChecks>[0]>) {
    const messages: ChatMessage[] = [{ role: 'user', content: 'go' }];
    return {
      wiring: {
        evidence: evidenceWith([], []),
        declaration: DECLARATION,
      } satisfies StopChecksWiring,
      messages,
      signal: new AbortController().signal,
      finishReason: 'stop',
      assistantContent: 'done',
      assistantReasoning: '',
      completeAnswer: vi.fn(),
      ...overrides,
    };
  }

  it('is inert without a declaration', async () => {
    const wiring = { evidence: evidenceWith(['src/a.ts'], []) };
    expect((await applyStopChecks(input({ wiring }))).action).toBe('none');
  });

  it('skips a cancelled turn and an empty turn', async () => {
    const controller = new AbortController();
    controller.abort();
    const wiring = { evidence: evidenceWith(['src/a.ts'], []), declaration: DECLARATION };
    expect((await applyStopChecks(input({ wiring, signal: controller.signal }))).action).toBe(
      'none',
    );
    expect((await applyStopChecks(input({ wiring: undefined }))).action).toBe('none');
  });

  it('continues with an internal mid-turn reason when S1 fails', async () => {
    const wiring = {
      evidence: evidenceWith(['src/a.ts'], []),
      declaration: DECLARATION,
    };
    const params = input({ wiring });
    const result = await applyStopChecks(params);
    expect(result.action).toBe('continue');
    const message = params.messages.at(-1);
    expect(message).toMatchObject({ role: 'user', internal: true, midTurn: true });
    expect(String(message?.content)).toContain(STOP_CHECK_MARKER);
    expect(params.completeAnswer).toHaveBeenCalledWith('done', '');
  });
});

describe('applyStopChecks — net-change filtering via git status', () => {
  const tempDirs: string[] = [];

  function makeTempRepo(): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-s1-git-'));
    tempDirs.push(dir);
    execFileSync('git', ['init'], { cwd: dir, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], {
      cwd: dir,
      stdio: 'ignore',
    });
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: dir, stdio: 'ignore' });
    fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
    fs.writeFileSync(path.join(dir, '.gitignore'), '.forge/tmp/\n');
    fs.writeFileSync(path.join(dir, 'src/a.ts'), 'export const a = 1;\n');
    fs.writeFileSync(path.join(dir, 'src/b.ts'), 'export const b = 1;\n');
    execFileSync('git', ['add', '.gitignore', 'src/a.ts', 'src/b.ts'], {
      cwd: dir,
      stdio: 'ignore',
    });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: dir, stdio: 'ignore' });
    return dir;
  }

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  function seamInput(
    workspaceRoot: string,
    mutatedPaths: string[],
    readChangedPaths?: Parameters<typeof applyStopChecks>[0]['readChangedPaths'],
    turnStartHead?: string,
  ) {
    return {
      wiring: {
        evidence: evidenceWith(mutatedPaths, []),
        declaration: DECLARATION,
        workspaceRoot,
        ...(turnStartHead ? { turnStartHead } : {}),
      } satisfies StopChecksWiring,
      messages: [{ role: 'user', content: 'go' }] as ChatMessage[],
      signal: new AbortController().signal,
      finishReason: 'stop',
      assistantContent: 'done',
      assistantReasoning: '',
      completeAnswer: vi.fn(),
      readChangedPaths,
    };
  }

  it('skips S1 when a mutated src file was restored to HEAD', async () => {
    const repo = makeTempRepo();
    const result = await applyStopChecks(seamInput(repo, [path.join(repo, 'src/a.ts')]));
    expect(result.action).toBe('none');
  });

  it('skips S1 when only gitignored scratch files were written', async () => {
    const repo = makeTempRepo();
    fs.mkdirSync(path.join(repo, '.forge/tmp'), { recursive: true });
    fs.writeFileSync(path.join(repo, '.forge/tmp/note.md'), 'scratch\n');
    const result = await applyStopChecks(seamInput(repo, ['.forge/tmp/note.md']));
    expect(result.action).toBe('none');
  });

  it('counts only the surviving in-root change when scratch and restored files were also touched', async () => {
    const repo = makeTempRepo();
    fs.mkdirSync(path.join(repo, '.forge/tmp'), { recursive: true });
    fs.writeFileSync(path.join(repo, '.forge/tmp/note.md'), 'scratch\n');
    fs.writeFileSync(path.join(repo, 'src/a.ts'), 'export const a = 2;\n');
    const params = seamInput(repo, [
      '.forge/tmp/note.md',
      path.join(repo, 'src/a.ts'),
      path.join(repo, 'src/b.ts'),
    ]);
    const result = await applyStopChecks(params);
    expect(result.action).toBe('continue');
    const message = String(params.messages.at(-1)?.content ?? '');
    expect(message).toContain('S1: 1 file(s) changed');
  });

  it('fires S1 when the turn committed its own edit before stopping', async () => {
    const repo = makeTempRepo();
    const turnStartHead = execFileSync('git', ['rev-parse', 'HEAD'], {
      cwd: repo,
      encoding: 'utf8',
    }).trim();
    fs.writeFileSync(path.join(repo, 'src/a.ts'), 'export const a = 2;\n');
    execFileSync('git', ['add', 'src/a.ts'], { cwd: repo, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'turn edit', '--quiet'], { cwd: repo, stdio: 'ignore' });
    // The edit is committed, so `git status` is clean for it; only the
    // turn-start HEAD says the turn changed code (BL-109).
    const params = seamInput(repo, [path.join(repo, 'src/a.ts')], undefined, turnStartHead);
    const result = await applyStopChecks(params);
    expect(result.action).toBe('continue');
    expect(String(params.messages.at(-1)?.content ?? '')).toContain('S1: 1 file(s) changed');
  });

  it('still skips S1 when the turn restored the file to its start content', async () => {
    const repo = makeTempRepo();
    const turnStartHead = execFileSync('git', ['rev-parse', 'HEAD'], {
      cwd: repo,
      encoding: 'utf8',
    }).trim();
    fs.writeFileSync(path.join(repo, 'src/a.ts'), 'export const a = 2;\n');
    fs.writeFileSync(path.join(repo, 'src/a.ts'), 'export const a = 1;\n');
    const params = seamInput(repo, [path.join(repo, 'src/a.ts')], undefined, turnStartHead);
    expect((await applyStopChecks(params)).action).toBe('none');
  });

  it('keeps all touched paths when the turn-start HEAD is gone (rebuilt history)', async () => {
    const repo = makeTempRepo();
    const params = seamInput(
      repo,
      [path.join(repo, 'src/a.ts')],
      undefined,
      '0123456789012345678901234567890123456789',
    );
    expect((await applyStopChecks(params)).action).toBe('continue');
    expect(String(params.messages.at(-1)?.content ?? '')).toContain('S1: 1 file(s) changed');
  });

  it('keeps all touched paths when git is unavailable or the folder is not a repo', async () => {
    const nonRepo = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-s1-norepo-'));
    tempDirs.push(nonRepo);
    const params = seamInput(nonRepo, ['src/a.ts']);
    const result = await applyStopChecks(params);
    expect(result.action).toBe('continue');
    expect(String(params.messages.at(-1)?.content ?? '')).toContain('S1: 1 file(s) changed');

    const rejected = seamInput(nonRepo, ['src/a.ts', 'src/b.ts'], async () => {
      throw new Error('git not found');
    });
    expect((await applyStopChecks(rejected)).action).toBe('continue');
    expect(String(rejected.messages.at(-1)?.content ?? '')).toContain('S1: 2 file(s) changed');
  });

  it('matches changed and restored files when workspaceRoot is a subfolder of the git repo', async () => {
    const repo = makeTempRepo();
    const pkgRoot = path.join(repo, 'pkg');
    fs.mkdirSync(path.join(pkgRoot, 'src'), { recursive: true });
    fs.writeFileSync(path.join(pkgRoot, 'src/a.ts'), 'export const a = 1;\n');
    fs.writeFileSync(path.join(pkgRoot, 'src/b.ts'), 'export const b = 1;\n');
    execFileSync('git', ['add', 'pkg/src/a.ts', 'pkg/src/b.ts'], { cwd: repo });
    execFileSync('git', ['commit', '-m', 'add pkg', '--quiet'], { cwd: repo });

    // Restored / unchanged file in subfolder -> S1 does not fire.
    const clean = await applyStopChecks(seamInput(pkgRoot, [path.join(pkgRoot, 'src/b.ts')]));
    expect(clean.action).toBe('none');

    // Real change in subfolder -> S1 fires with 1 file(s).
    fs.writeFileSync(path.join(pkgRoot, 'src/a.ts'), 'export const a = 2;\n');
    const dirtyParams = seamInput(pkgRoot, [
      path.join(pkgRoot, 'src/a.ts'),
      path.join(pkgRoot, 'src/b.ts'),
    ]);
    const dirty = await applyStopChecks(dirtyParams);
    expect(dirty.action).toBe('continue');
    expect(String(dirtyParams.messages.at(-1)?.content ?? '')).toContain('S1: 1 file(s) changed');
  });
});

const CALL: ToolCall = {
  id: 'call_1',
  type: 'function',
  function: { name: 'read_file', arguments: '{}' },
};

describe('runToolCallingLoop stop-check seam', () => {
  beforeEach(() => {
    streamModelChatCompletion.mockReset();
  });

  it('blocks once, asks again, and publishes when the gates then ran', async () => {
    // Round 1: text with no gate run → S1 blocks. Round 2: a tool call whose
    // dispatch records both gates. Round 3: text → S1 passes → published.
    let round = 0;
    streamModelChatCompletion.mockImplementation(
      async (_url: string, _request: unknown, _model: unknown, h: Handlers) => {
        round += 1;
        if (round === 2) {
          h.onToolCalls([CALL]);
          h.onDone('tool_calls');
          return;
        }
        h.onToken(round === 1 ? 'I changed src/a.ts but ran no gate.' : 'Now both gates ran.');
        h.onDone('stop');
      },
    );
    const messages: ChatMessage[] = [{ role: 'user', content: 'go' }];
    const evidence = evidenceWith(['src/a.ts'], []);
    // What the acceptance line asks for: when the check blocks, the round's
    // answer must NOT have been published. `onDone` is the loop's last act
    // before the `{type:'done'}` bridge message, so counting it proves
    // `finalizeAssistantRound` did not run for the blocked round — exactly one
    // call, for the round that finally passed.
    const done: (string | null)[] = [];

    const result = await runToolCallingLoop(
      runOptions(messages, {
        stopChecks: { evidence, declaration: DECLARATION },
        onDone: (finishReason: string | null) => done.push(finishReason),
        dispatchToolCalls: async (calls: ToolCall[], msgs: ChatMessage[]) => {
          evidence.recordCommand('npx vitest run', 0);
          evidence.recordCommand('npm run type-check', 0);
          for (const c of calls) {
            msgs.push({
              role: 'tool',
              content: 'file contents',
              tool_call_id: c.id,
              name: 'read_file',
            });
          }
        },
      }) as never,
    );

    // The reason message went in as internal + midTurn, exactly as the nudge does.
    const reason = messages.find(
      (m) =>
        m.role === 'user' &&
        typeof m.content === 'string' &&
        m.content.startsWith(STOP_CHECK_MARKER),
    );
    expect(reason).toBeDefined();
    expect(reason).toMatchObject({ internal: true, midTurn: true });
    expect(streamModelChatCompletion).toHaveBeenCalledTimes(3);
    expect(done).toEqual(['stop']);
    expect(result.finalText).toBe('Now both gates ran.');
  });

  it('publishes with a dated note on the third attempt, one total cap per run', async () => {
    scriptRounds('answer one', 'answer two', 'answer three');
    const messages: ChatMessage[] = [{ role: 'user', content: 'go' }];
    const evidence = evidenceWith(['src/a.ts'], []);

    const result = await runToolCallingLoop(
      runOptions(messages, {
        stopChecks: { evidence, declaration: DECLARATION },
        today: () => '2026-12-14',
      }) as never,
    );

    // Two blocks were spent (one per check attempt), the third publishes.
    const blocks = messages.filter(
      (m) =>
        m.role === 'user' &&
        typeof m.content === 'string' &&
        m.content.startsWith(STOP_CHECK_MARKER),
    );
    expect(blocks).toHaveLength(MAX_STOP_CHECK_BLOCKS);
    const note = messages.find(
      (m) =>
        m.role === 'assistant' &&
        typeof m.content === 'string' &&
        m.content.includes(STOP_CHECK_MARKER),
    );
    expect(note).toBeDefined();
    expect(String((note as { content: string }).content)).toContain('2026-12-14');
    expect(streamModelChatCompletion).toHaveBeenCalledTimes(3);
    expect(result.finalText).toBe('answer three');
  });

  it('keeps the budget across a rebuilt message list — it is read off the transcript', async () => {
    scriptRounds('answer one', 'answer two', 'answer three');
    const messages: ChatMessage[] = [{ role: 'user', content: 'go' }];
    const evidence = evidenceWith(['src/a.ts'], []);

    // Simulated mid-turn compaction: the list is rebuilt from a serialized copy.
    let compacted = false;
    let round = 0;
    streamModelChatCompletion.mockImplementation(
      async (_url: string, _request: unknown, _model: unknown, h: Handlers) => {
        round += 1;
        h.onToken(`answer ${round}`);
        h.onDone('stop');
        if (round === 1 && !compacted) {
          compacted = true;
          const rebuilt = JSON.parse(JSON.stringify(messages)) as ChatMessage[];
          messages.length = 0;
          messages.push(...rebuilt);
        }
      },
    );

    const result = await runToolCallingLoop(
      runOptions(messages, {
        stopChecks: { evidence, declaration: DECLARATION },
        today: () => '2026-12-14',
      }) as never,
    );

    const blocks = messages.filter(
      (m) =>
        m.role === 'user' &&
        typeof m.content === 'string' &&
        m.content.startsWith(STOP_CHECK_MARKER),
    );
    expect(blocks).toHaveLength(MAX_STOP_CHECK_BLOCKS);
    expect(result.finalText).toBe('answer 3');
  });

  it('runs no check when the turn cancelled, errored, changed nothing or declared no gates', async () => {
    // Cancelled: the loop never reaches the seam with a live answer, but the
    // check itself skips on an aborted signal.
    const controller = new AbortController();
    controller.abort();
    const evidence = evidenceWith(['src/a.ts'], []);
    expect(
      (
        await applyStopChecks({
          wiring: { evidence, declaration: DECLARATION },
          messages: [],
          signal: controller.signal,
          finishReason: 'stop',
          assistantContent: 'x',
          assistantReasoning: '',
          completeAnswer: () => undefined,
        })
      ).action,
    ).toBe('none');

    // No change, no command: the evidence is empty.
    expect(
      (
        await applyStopChecks({
          wiring: { evidence: new TurnEvidence(), declaration: DECLARATION },
          messages: [],
          signal: new AbortController().signal,
          finishReason: 'stop',
          assistantContent: 'x',
          assistantReasoning: '',
          completeAnswer: () => undefined,
        })
      ).action,
    ).toBe('none');

    // Undeclared workspace: inert even with changes.
    expect(
      (
        await applyStopChecks({
          wiring: { evidence },
          messages: [],
          signal: new AbortController().signal,
          finishReason: 'stop',
          assistantContent: 'x',
          assistantReasoning: '',
          completeAnswer: () => undefined,
        })
      ).action,
    ).toBe('none');
  });
});

describe('countStopCheckBlocks — the transcript walk', () => {
  const block = (text: string): ChatMessage => ({
    role: 'user',
    content: `${STOP_CHECK_MARKER} ${text}`,
    internal: true,
    midTurn: true,
  });

  it('counts blocks back to the last real user message', () => {
    const base: ChatMessage[] = [{ role: 'user', content: 'go' }];
    expect(countStopCheckBlocks(base)).toBe(0);
    const blocked: ChatMessage[] = [
      ...base,
      { role: 'assistant', content: 'x', createdAt: 1 },
      block('S1 failed'),
    ];
    expect(countStopCheckBlocks(blocked)).toBe(1);
    // A real user message starts a fresh run.
    expect(
      countStopCheckBlocks([
        ...blocked,
        { role: 'user', content: 'new question' },
        { role: 'assistant', content: 'y', createdAt: 2 },
      ]),
    ).toBe(0);
  });

  it('a tool result between blocks does NOT reset the cap', () => {
    // The defect this pins: the walk used to stop at any tool row, so
    // block → `ls` → answer → block reset the budget, and one run could be
    // nagged up to MAX_TOOL_ROUNDS times instead of the two it is promised.
    const messages: ChatMessage[] = [
      { role: 'user', content: 'go' },
      { role: 'assistant', content: 'answer one', createdAt: 1 },
      block('S1 failed'),
      { role: 'assistant', content: 'let me look', tool_calls: [], createdAt: 2 },
      { role: 'tool', content: 'file contents', tool_call_id: 'c1', name: 'shell' },
      { role: 'assistant', content: 'answer two', createdAt: 3 },
      block('S1 failed again'),
    ];
    expect(countStopCheckBlocks(messages)).toBe(2);
  });
});
