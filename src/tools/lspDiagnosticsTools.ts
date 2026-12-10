/** Reads recorded diagnostics, waiting for a fresh result when needed; `formatDiagnosticLine` owns the shared output format. */
import * as vscode from 'vscode';
import type { RegisteredTool } from './ToolRegistry';
import { resolveWorkspaceUri } from '../util/WorkspacePaths';
import { withDiagnosticsReady } from './codeActionTools';
import { optionalStringArg } from './toolArgs';

/** Severity as a word, the way a model reads it in a result. */
function severityLabel(s: vscode.DiagnosticSeverity): string {
  switch (s) {
    case vscode.DiagnosticSeverity.Error:
      return 'error';
    case vscode.DiagnosticSeverity.Warning:
      return 'warning';
    case vscode.DiagnosticSeverity.Information:
      return 'info';
    case vscode.DiagnosticSeverity.Hint:
      return 'hint';
    default:
      return 'unknown';
  }
}

/** Formats diagnostics as one `path:line: severity code: message` line; codes remain searchable and message whitespace cannot bypass result caps. */
export function formatDiagnosticLine(
  relativePath: string,
  problem: {
    /** One-based line, the way a result and an editor both show it. */
    line: number;
    severity: vscode.DiagnosticSeverity;
    message: string;
    code?: string | number | { value: string | number; target?: vscode.Uri | string };
  },
): string {
  const raw = problem.code;
  const code =
    raw === undefined || raw === ''
      ? ''
      : ` ${typeof raw === 'object' ? String(raw.value) : String(raw)}`;
  return (
    `${relativePath}:${problem.line}: ` +
    `${severityLabel(problem.severity)}${code}: ${problem.message.replace(/\s+/gu, ' ')}`
  );
}

// ── Diagnostics handler ────────────────────────────────────────────────────────

export function makeGetDiagnosticsTool(): RegisteredTool {
  return {
    definition: {
      type: 'function',
      function: {
        name: '__code_intel_get_diagnostics',
        description:
          'Get language diagnostics. Without a path, reports only files open in the editor; with a path, checks that file even when closed.',
        parameters: {
          type: 'object',
          properties: {
            path: {
              type: 'string',
              description:
                'File path (absolute or workspace-relative). Omit to report only files open in the editor; provide a path to check that file even when closed.',
            },
          },
          required: [],
          additionalProperties: false,
        },
      },
    },
    permission: 'read',
    handler: async (args, context) => {
      context?.abortSignal?.throwIfAborted();
      const p = optionalStringArg(args, 'path', 'code_intel');
      let pairs: [vscode.Uri, vscode.Diagnostic[]][];
      let timedOutEmpty = false;
      let freshnessNote = '';
      if (p) {
        const uri = resolveWorkspaceUri(p);
        const ready = await withDiagnosticsReady(
          uri,
          async () => vscode.languages.getDiagnostics(uri),
          { waitForFreshDiagnostics: true },
        );
        pairs = [[uri, ready.result]];
        timedOutEmpty = ready.diagnosticsWaitTimedOut && ready.diagnosticsStillEmpty;
        if (ready.diagnosticsFreshnessWaitTimedOut) {
          freshnessNote =
            `Note: VS Code reported no new check of ${p} in the 4 s after Forge's edit, ` +
            'so these diagnostics may predate it.';
        }
      } else {
        pairs = vscode.languages.getDiagnostics();
      }
      context?.abortSignal?.throwIfAborted();

      const lines: string[] = [];
      for (const [uri, diags] of pairs) {
        for (const d of diags) {
          lines.push(
            formatDiagnosticLine(vscode.workspace.asRelativePath(uri), {
              line: d.range.start.line + 1,
              severity: d.severity,
              message: d.message,
              ...(d.code === undefined ? {} : { code: d.code }),
            }),
          );
        }
      }
      const freshnessUnknown = freshnessNote !== '' && lines.length === 0;
      let diagnosticsText: string;
      if (freshnessUnknown) {
        // Nothing to report here is not a clean bill of health: the check that
        // would have found the error has not run since the edit, so the empty
        // list is the absence of a check, not the absence of a problem.
        diagnosticsText =
          `Unknown: VS Code has not checked ${p} since Forge's edit (waited 4 s), ` +
          `so an empty list proves nothing. Ask again in a few seconds, or run the ` +
          `project's type checker with shell.`;
      } else if (lines.length) {
        diagnosticsText = lines.join('\n');
      } else if (timedOutEmpty) {
        diagnosticsText = `No diagnostics reported for ${p} after Forge opened it in an editor tab and waited 4 s. If you expect errors, ask again in a few seconds or run the project's type checker with shell.`;
      } else {
        diagnosticsText = 'No diagnostics found.';
      }
      return freshnessNote && !freshnessUnknown
        ? `${freshnessNote}\n${diagnosticsText}`
        : diagnosticsText;
    },
  };
}
