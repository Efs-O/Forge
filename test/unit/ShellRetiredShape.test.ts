import { createTestToolRegistry } from '../support/testToolRegistry';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import { setWorkspaceFolders } from '../support/workspaceFolders';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { removeTreeWhenFree } from '../support/removeTempTree';
import { retiredShapeRefusal } from '../../src/tools/argumentAliases';
import { ALL_TOOL_PERMISSIONS } from '../../src/tools/ToolRegistry';
import { makeShellTool } from '../../src/tools/shellTool';
import { BackgroundExecutionManager } from '../../src/tools/BackgroundExecutionManager';
import { preflightToolCall } from '../../src/sidebar/toolDispatch/toolCallPreflight';
import { TEST_BASH } from '../support/bash';

// `shell` named its wait `timeout_ms` and its background switch `background`
// until 2026-11-28 (`docs/plans/STANDARD_TOOL_SHAPES_PLAN.md`). Neither shape
// runs any more: the refusal is the same line from every route that could have
// run it, and `cwd`, `shell` (Windows) and `notify_on_exit` keep their names.

const SHELL_REFUSAL =
  'Error: shell takes timeout (ms) and run_in_background; timeout_ms and background are gone.';

const allowed = new Set(ALL_TOOL_PERMISSIONS);

const context = (extra: Record<string, unknown> = {}) => ({ beforeMutate: () => {}, ...extra });
const bashArgs = (command: string) => ({
  command,
  ...(process.platform === 'win32' ? { shell: 'bash' } : {}),
});

/** A manager seam that records the start instead of spawning anything. */
function fakeManager(): {
  manager: BackgroundExecutionManager;
  tool: ReturnType<typeof makeShellTool>;
  starts: Array<Record<string, unknown>>;
} {
  const starts: Array<Record<string, unknown>> = [];
  const manager = {
    start: (spec: Record<string, unknown>) => {
      starts.push(spec);
      return { id: 'exec-fake-1', status: 'running', pid: 4242, startedAt: Date.now() };
    },
  } as unknown as BackgroundExecutionManager;
  return { manager, tool: makeShellTool({ manager }), starts };
}

describe('retiredShapeRefusal for shell', () => {
  it('refuses timeout_ms and background, even beside the new keys', async () => {
    expect(retiredShapeRefusal('shell', { command: 'ls', timeout_ms: 5000 })).toBe(SHELL_REFUSAL);
    expect(retiredShapeRefusal('shell', { command: 'ls', background: true })).toBe(SHELL_REFUSAL);
    expect(retiredShapeRefusal('shell', { command: 'ls', timeout: 5000, background: true })).toBe(
      SHELL_REFUSAL,
    );
    expect(retiredShapeRefusal('shell', { command: 'ls', timeout_ms: 5000, timeout: 5000 })).toBe(
      SHELL_REFUSAL,
    );
  });

  it('leaves the new shape and the arguments that were never renamed', async () => {
    expect(retiredShapeRefusal('shell', { command: 'ls' })).toBeUndefined();
    expect(
      retiredShapeRefusal('shell', {
        command: 'ls',
        timeout: 5000,
        run_in_background: true,
        notify_on_exit: false,
      }),
    ).toBeUndefined();
    // `cwd`, the Windows `shell` override and `notify_on_exit` keep their names.
    expect(
      retiredShapeRefusal('shell', {
        command: 'ls',
        cwd: 'src',
        shell: 'bash',
        notify_on_exit: true,
      }),
    ).toBeUndefined();
  });

  it('advertises the new shape in both copies of the schema', async () => {
    // The static definition carries no `shell`: that override is added by
    // `definition()`, which `describe()` calls on Windows only.
    const staticShape = makeShellTool({ platform: 'win32' }).definition.function.parameters;
    expect(Object.keys(staticShape.properties ?? {})).toEqual([
      'command',
      'cwd',
      'timeout',
      'run_in_background',
      'notify_on_exit',
    ]);
    expect(staticShape.required).toEqual(['command']);
    // `describe()` is what the model is shown, and `invalidArgs` coerces
    // booleans from the static one, so both copies must carry the new names.
    const advertised = makeShellTool({ platform: 'win32' }).describe!().function.parameters;
    expect(Object.keys(advertised.properties ?? {})).toEqual([
      'command',
      'cwd',
      'timeout',
      'run_in_background',
      'notify_on_exit',
      'shell',
    ]);
    expect(advertised.required).toEqual(['command']);
    const unix = makeShellTool({ platform: 'linux' }).describe!().function.parameters;
    expect(Object.keys(unix.properties ?? {})).toEqual([
      'command',
      'cwd',
      'timeout',
      'run_in_background',
      'notify_on_exit',
    ]);
  });
});

describe('an old-shape shell call runs nothing', () => {
  it('is refused in preflight, before invalidArgs, the approval card and the handler', async () => {
    const registry = createTestToolRegistry();
    const shell = makeShellTool({ bashPath: TEST_BASH });
    const approval = vi.fn(shell.approval);
    const handler = vi.fn(async (args: Record<string, unknown>) => String(args['command']));
    registry.register({ ...shell, approval, handler });
    for (const args of [
      { command: 'rm -rf build', timeout_ms: 5000 },
      { command: 'rm -rf build', background: true },
      { command: 'rm -rf build', timeout: 5000, background: true },
    ]) {
      const preflight = preflightToolCall(
        {
          id: `call-${JSON.stringify(args).length}`,
          type: 'function',
          function: { name: 'shell', arguments: JSON.stringify(args) },
        },
        {
          toolRegistry: registry,
          allowed,
          convId: 'conv-1',
          signal: undefined,
          budget: undefined,
          unavailableTools: undefined,
          clankerMode: false,
        },
      );
      expect(preflight).toEqual({ kind: 'refused', result: SHELL_REFUSAL });
    }
    // A dangerous command that was refused never reached the gate, so no card
    // for it can exist: approval was consulted for none of the three calls.
    expect(approval).not.toHaveBeenCalled();
    expect(handler).not.toHaveBeenCalled();
  });

  it('is refused by a direct ToolRegistry.dispatch, and the handler never runs', async () => {
    const registry = createTestToolRegistry();
    const shell = makeShellTool({ bashPath: TEST_BASH });
    const handler = vi.fn(async () => 'ran');
    registry.register({ ...shell, handler });
    expect(
      await registry.dispatch('shell', { command: 'echo hi', timeout_ms: 5000 }, allowed),
    ).toBe(SHELL_REFUSAL);
    expect(
      await registry.dispatch('shell', { command: 'echo hi', background: true }, allowed),
    ).toBe(SHELL_REFUSAL);
    expect(handler).not.toHaveBeenCalled();
  });
});

describe('the new shape works everywhere the old one did', () => {
  let root: string;
  let previous: readonly vscode.WorkspaceFolder[];

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-shell-shape-'));
    previous = [...(vscode.workspace.workspaceFolders ?? [])];
    setWorkspaceFolders({ uri: vscode.Uri.file(root) });
  });

  afterEach(async () => {
    setWorkspaceFolders(...previous);
    // A killed foreground command still holds its cwd for a moment, and
    // `fs.rmSync`'s own retries do not cover EPERM.
    await removeTreeWhenFree(root);
  });

  describe.skipIf(!TEST_BASH)('real commands', () => {
    it('runs a bare command in the foreground as today', async () => {
      const result = await makeShellTool({ bashPath: TEST_BASH }).handler(
        bashArgs('printf "hi\\n"'),
        context(),
      );
      expect(String(result)).toContain('hi');
      expect(String(result)).toMatch(/^exit 0 ·/u);
    });

    it('uses the timeout argument as the foreground kill timer', async () => {
      // `sleep 30` would run to the 120,000 ms default; with a 5,000 ms wait it
      // is killed at 5 s, which is the only way this argument can be observed.
      const started = Date.now();
      const result = String(
        await makeShellTool({ bashPath: TEST_BASH }).handler(
          { ...bashArgs('sleep 30'), timeout: 5000 },
          context(),
        ),
      );
      expect(result).toContain('timed out');
      expect(Date.now() - started).toBeLessThan(15_000);
    }, 30_000);

    it('keeps cwd and the Windows shell property working as before', async () => {
      fs.mkdirSync(path.join(root, 'sub'), { recursive: true });
      const result = String(
        await makeShellTool({ bashPath: TEST_BASH }).handler(
          { ...bashArgs('pwd'), cwd: 'sub' },
          context(),
        ),
      );
      expect(result).toContain('sub');
      // The Windows-only guard is the other half of the `shell` property.
      await expect(
        makeShellTool({ platform: 'darwin' }).handler({ command: 'ls', shell: 'pwsh' }, context()),
      ).rejects.toThrow('shell: shell can be pwsh or bash on Windows only.');
    });
  });

  it('moves a timeout over the foreground limit to the background with the note', async () => {
    const { tool, starts } = fakeManager();
    const result = await tool.handler({ command: 'npm run ci', timeout: 900000 }, context());
    expect(starts).toHaveLength(1);
    expect(starts[0]).toMatchObject({ timeoutMs: 900000 });
    expect(String(result)).toBe(
      'execution_id: exec-fake-1\nstatus: running\npid: 4242\n' +
        'Note: timeout 900000 is over the 600,000 ms foreground limit, so this command ' +
        'runs in the background (execution_id above) and stops after 900000 ms.',
    );
  });

  it('returns an execution id for run_in_background, wakes the chat by default and opts out', async () => {
    const { tool, starts } = fakeManager();
    const started = String(
      await tool.handler(
        { command: 'npm run ci', run_in_background: true },
        context({ conversationId: 'chat-1' }),
      ),
    );
    expect(started).toContain('execution_id: exec-fake-1');
    expect(starts[0]).toMatchObject({ notifyConversationId: 'chat-1' });

    starts.length = 0;
    const quiet = String(
      await tool.handler(
        { command: 'npm run ci', run_in_background: true, notify_on_exit: false },
        context({ conversationId: 'chat-1' }),
      ),
    );
    expect(quiet).toContain('execution_id: exec-fake-1');
    expect(starts[0]).not.toHaveProperty('notifyConversationId');
  });

  it('refuses notify_on_exit without run_in_background, naming the new argument', async () => {
    const { tool, starts } = fakeManager();
    const message = await tool
      .handler({ command: 'echo hi', notify_on_exit: true }, context({ conversationId: 'chat-1' }))
      .then(
        () => undefined,
        (error: unknown) => (error as Error).message,
      );
    expect(message).toBe('shell: notify_on_exit requires run_in_background=true.');
    expect(starts).toHaveLength(0);
  });

  it('coerces a quoted run_in_background to the boolean, as background did', async () => {
    const registry = createTestToolRegistry();
    registry.register(makeShellTool({ bashPath: TEST_BASH }));
    const args = { command: 'echo hi', run_in_background: 'true' };
    expect(registry.invalidArgs(registry.get('shell')!, args)).toBeUndefined();
    expect(args).toEqual({ command: 'echo hi', run_in_background: true });
  });

  it('classifies a call the same whether or not cwd and shell are sent', async () => {
    const tool = makeShellTool({ platform: 'win32' });
    // An absolute target, so the only difference between the two calls is the
    // two arguments that were never renamed.
    const without = await tool.approval?.({ command: 'rm -rf /forge-shape-probe' });
    const withExtras = await tool.approval?.({
      command: 'rm -rf /forge-shape-probe',
      cwd: 'sub',
      shell: 'bash',
    });
    expect(withExtras?.dangerous).toBe(true);
    expect(withExtras?.dangerous).toBe(without?.dangerous);
    expect(withExtras?.cardReason).toBe(without?.cardReason);
    expect(tool.autoApproveIf?.({ command: 'ls -la', cwd: 'sub', shell: 'bash' })).toBe(true);
    expect(tool.autoApproveIf?.({ command: 'rm -rf /forge-shape-probe', cwd: 'sub' })).toBe(false);
  });
});
