/**
 * What a `shell` call is told it may ask for: the eager definition the tool-audit
 * catalog extracts, and the advertised one `describe()` builds for the shell and
 * platform this call will actually use.
 *
 * Split out of `shellTool.ts` for the 100-line cap on `makeShellTool`, and
 * because the two shapes have to agree and now live where a reader can compare
 * them: same name, same parameters, one extra `shell` override on Windows, plus
 * the Windows-only advice the eager text cannot carry because it does not know
 * which shell is active. Both are text only — no spawn, no config, no probe.
 */
import { NOTIFY_ON_EXIT_DESCRIPTION } from './backgroundExecutionTools';
import type { ShellKind } from './shellCommandTokens';
import { TIMEOUT_HINT } from './shellToolTimeout';
import type { ToolDefinition } from '../llm/types';

const SHELL_NAMES: Record<ShellKind, string> = {
  bash: 'bash',
  pwsh: 'PowerShell 7 (pwsh)',
  powershell: 'Windows PowerShell',
};

/** The canonical literal `RegisteredTool.definition`. A literal on purpose:
 *  scripts/tool-audit-catalog.mjs reads it from source, and `describe()` is what
 *  is advertised, with the Windows-only `shell` override. */
export const shellToolDefinition: ToolDefinition = {
  type: 'function',
  function: {
    name: 'shell',
    description:
      "Run one command line in bash (PowerShell on Windows without Git for Windows); rg on PATH is the binary the files group tools grep_search and find_files use. Search or filter many files in ONE command (rg, globs, pipes), not one call per file. Destructive commands require approval; unsafe commands are refused. A path the file tools refused as outside the workspace is the owner's call: never write it from here; report the exact edit instead.",
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['command'],
      properties: {
        command: {
          type: 'string',
          description:
            'One command line for the active shell. Pipes, &&, globs and redirection work.',
        },
        cwd: {
          type: 'string',
          description:
            'Workspace-relative or absolute working directory. When omitted, every call starts in the workspace root, so a command needs no leading cd there. Set it when the project is in a subfolder. Relative paths inside the command resolve from cwd.',
        },
        timeout: {
          type: 'integer',
          minimum: 1000,
          description: TIMEOUT_HINT,
        },
        run_in_background: {
          type: 'boolean',
          description:
            'Start in the background and return an execution_id. Only for a real command, ' +
            'not a plain pause: for a pause or a wait until a clock time use wait.',
        },
        notify_on_exit: { type: 'boolean', description: NOTIFY_ON_EXIT_DESCRIPTION },
      },
    },
  },
};

/** The definition advertised for one shell on one platform: the same parameters,
 *  the active shell named, and on Windows the `shell` override plus the advice
 *  that only makes sense once a shell is chosen. */
export function shellToolAdvertisedDefinition(windows: boolean, shell: ShellKind): ToolDefinition {
  const name = SHELL_NAMES[shell];
  const properties: Record<string, unknown> = {
    command: {
      type: 'string',
      description: `One ${name} command line. Pipes, &&, globs and redirection work.`,
    },
    cwd: {
      type: 'string',
      description:
        'Workspace-relative or absolute working directory. When omitted, every call starts in the workspace root, so a command needs no leading cd there. Set it when the project is in a subfolder. Relative paths inside the command resolve from cwd.',
    },
    timeout: {
      type: 'integer',
      minimum: 1000,
      description: TIMEOUT_HINT,
    },
    run_in_background: {
      type: 'boolean',
      description:
        'Start in the background and return an execution_id. Only for a real command, ' +
        'not a plain pause: for a pause or a wait until a clock time use wait.',
    },
    notify_on_exit: { type: 'boolean', description: NOTIFY_ON_EXIT_DESCRIPTION },
  };
  if (windows)
    properties['shell'] = {
      type: 'string',
      enum: ['pwsh', 'bash'],
      description: `Windows only: run this call in another shell (default ${shell}).`,
    };
  return {
    type: 'function',
    function: {
      name: 'shell',
      description:
        `Run one command line in ${name}${windows ? ' on Windows' : ''}; rg on PATH is the binary the files group tools grep_search and find_files use.` +
        ' Search or filter many files in ONE command (rg, globs, pipes), not one call per file. Destructive commands require approval; unsafe commands are refused.' +
        " A path the file tools refused as outside the workspace is the owner's call: never write it from here; report the exact edit instead." +
        (windows && shell === 'bash'
          ? ' bash\'s /tmp is not where Windows programs such as node look for /tmp: put scratch files in a workspace-relative directory. bash turns a lone /switch into a path (schtasks /query reaches schtasks as C:/Program Files/Git/query): for a Windows program taking /switches set "shell": "pwsh" on the call, or write //query. Run PowerShell by setting "shell": "pwsh", never powershell -Command inside bash: bash expands $variables first, and Git\'s usr/bin shadows System32 there (Start-Process notepad finds Git\'s notepad script, not notepad.exe). In a pipeline, give grep one pattern (grep -E \'a|b\'), not several -e flags: Git Bash aborts that grep with exit 134.'
          : '') +
        (windows
          ? ' Admin (UAC) prompts need the owner at the PC: elevate only for drivers, services, HKLM or Program Files; put every admin step in one script logging to the workspace or C:\\Users\\Public, never C:\\Windows\\Temp.'
          : ''),
      parameters: {
        type: 'object',
        additionalProperties: false,
        required: ['command'],
        properties,
      },
    },
  };
}
