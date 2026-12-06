import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import type { RegisteredTool } from './ToolRegistry';
import { asRelativePath, resolveRealWorkspacePath } from '../util/WorkspacePaths';
import {
  agentWriteOptions,
  delayedWriteNote,
  writeFileAtomic,
  type ExpectedFileState,
} from '../util/atomicWrite';
import { guardTipsWrite, tipsWriteNote } from './tipsWriteGuard';
import { withFileLengthWarning, type FileLengthWarningGetter } from './fileLengthWarning';
import { NO_PROBLEM_WATCHER, withProblemNote, type ProblemWatcher } from './editDiagnostics';
import { applyWriteEol, chooseWriteEol, readExistingForWrite } from './writeEol';
import { stringArg } from './toolArgs';
import { guardNulFreeText } from './writeTextGuard';
import { errorCode } from '../util/errorCode';

/** Re-exports `makeReadFileTool` from its owner so existing registration and execution imports remain valid. */
export { makeReadFileTool } from './readFileTool';

function isVscodeUri(value: unknown): value is vscode.Uri {
  return typeof value === 'object' && value !== null && 'fsPath' in value;
}

interface AppendFileSnapshot {
  bytes: Buffer;
  text: string | undefined;
  expected: ExpectedFileState | null;
}

/** Read append bytes and their state from the same open file handle. */
function readAppendSnapshot(filePath: string): AppendFileSnapshot {
  let descriptor: number;
  try {
    descriptor = fs.openSync(filePath, 'r');
  } catch (error) {
    if (errorCode(error) === 'ENOENT') {
      return { bytes: Buffer.alloc(0), text: undefined, expected: null };
    }
    throw error;
  }

  try {
    const bytes = fs.readFileSync(descriptor);
    const stat = fs.fstatSync(descriptor);
    return {
      bytes,
      text: bytes.toString('utf8'),
      expected: { size: stat.size, mtimeMs: stat.mtimeMs, ctimeMs: stat.ctimeMs },
    };
  } finally {
    fs.closeSync(descriptor);
  }
}

function requireAppendSnapshot<T>(snapshot: T | undefined): T {
  if (!snapshot) {
    throw new Error('write_file: append snapshot missing.');
  }
  return snapshot;
}

async function runWriteFile(
  args: Record<string, unknown>,
  context: Parameters<RegisteredTool['handler']>[1],
  extraRoots: () => readonly string[],
  lengthWarning: FileLengthWarningGetter,
  watchProblems: ProblemWatcher,
): Promise<string> {
  const mode = args['mode'];
  if (mode !== undefined && mode !== 'overwrite' && mode !== 'append') {
    throw new Error(
      `write_file: mode must be "overwrite" or "append", not ${JSON.stringify(mode)}.`,
    );
  }
  // A NUL in the text is an escape the model meant as source text, and a file
  // holding one reads as binary to git while passing every test: refused here,
  // before the target is read, so a refusal writes nothing in either mode.
  const content = stringArg(args, 'content', 'write_file');
  guardNulFreeText('write_file', content);
  const filePath = await resolveRealWorkspacePath(
    stringArg(args, 'file_path', 'write_file'),
    undefined,
    {
      allowMissing: true,
      extraRoots: extraRoots(),
    },
  );
  const appendSnapshot = mode === 'append' ? readAppendSnapshot(filePath) : undefined;
  const existing = mode === 'append' ? appendSnapshot?.text : readExistingForWrite(filePath);
  const converted = applyWriteEol(content, await chooseWriteEol(filePath, existing));
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  // Snapshot before the write, whatever the mode: the append path is where a
  // cut-off write resumes, and a resumed write can introduce an error too.
  // Awaiting the watcher here is what opens the document first, so the
  // language service sees the bytes this call is about to write.
  const watch = await watchProblems(filePath);
  if (mode === 'append') {
    // Preserve append semantics while using the same lock-aware atomic save
    // path as overwrite. The decoded text chooses EOL; the original bytes
    // remain untouched, including when the file is not valid UTF-8.
    const snapshot = requireAppendSnapshot(appendSnapshot);
    const appended = Buffer.concat([snapshot.bytes, Buffer.from(converted.content, 'utf8')]);
    guardTipsWrite(filePath, appended.toString('utf8'), snapshot.text ?? '');
    let contentionNote = '';
    await writeFileAtomic(
      filePath,
      appended,
      agentWriteOptions(context?.abortSignal, { expected: snapshot.expected }, (report) => {
        contentionNote = delayedWriteNote(report);
      }),
    );
    const total = fs.statSync(filePath).size;
    const note = watch ? await watch.settle(context?.abortSignal) : '';
    return withFileLengthWarning(
      withProblemNote(
        `Appended ${content.length} chars to ${filePath} (${total} bytes total)${converted.note}` +
          (contentionNote ? `\n${contentionNote}` : '') +
          tipsWriteNote(filePath, snapshot.text ?? ''),
        note,
      ),
      filePath,
      lengthWarning(),
    );
  }
  let contentionNote = '';
  guardTipsWrite(filePath, converted.content, existing ?? '');
  await writeFileAtomic(
    filePath,
    converted.content,
    agentWriteOptions(context?.abortSignal, {}, (report) => {
      contentionNote = delayedWriteNote(report);
    }),
  );
  const note = watch ? await watch.settle(context?.abortSignal) : '';
  return withFileLengthWarning(
    withProblemNote(
      `Written ${filePath}${converted.note}${contentionNote ? `\n${contentionNote}` : ''}` +
        tipsWriteNote(filePath, existing ?? ''),
      note,
    ),
    filePath,
    lengthWarning(),
  );
}

export function makeWriteFileTool(
  extraRoots: () => readonly string[] = () => [],
  lengthWarning: FileLengthWarningGetter = () => undefined,
  watchProblems: ProblemWatcher = NO_PROBLEM_WATCHER,
): RegisteredTool {
  return {
    definition: {
      type: 'function',
      function: {
        name: 'write_file',
        description:
          'Write content to a file, creating it (and any missing directories) if needed. ' +
          'Overwrites any existing content. Write the whole file in one call, even when large; ' +
          'if a call is cut off, Forge reports that and gives the retry size.',
        parameters: {
          type: 'object',
          properties: {
            file_path: {
              type: 'string',
              description:
                'Workspace-relative or absolute path. Include a nested repository directory prefix.',
            },
            content: {
              type: 'string',
              description: 'File content to write.',
            },
            mode: {
              type: 'string',
              enum: ['overwrite', 'append'],
              description:
                '"overwrite" (default) replaces existing content; "append" adds to the end of ' +
                'the file, creating it when absent. Use append only to continue a write that ' +
                'was cut off.',
            },
          },
          required: ['file_path', 'content'],
          additionalProperties: false,
        },
      },
    },
    permission: 'write',
    mutation: {
      paths: (args) => (typeof args['file_path'] === 'string' ? [args['file_path']] : []),
      showDiff: true,
    },
    handler: (args, context) =>
      runWriteFile(args, context, extraRoots, lengthWarning, watchProblems),
  };
}

// Retired active-editor writers still resolve through `retiredTools.ts` for saved calls; `get_editor_context` reads the editor, and `edit_file` writes by explicit path.

/** Returns the active file, selection, cursor, and open tabs so the model can identify the focused editor before using an explicit path. */
export function makeGetEditorContextTool(): RegisteredTool {
  return {
    definition: {
      type: 'function',
      function: {
        name: 'get_editor_context',
        description:
          'Reports the window\'s editor: active file, selection and range, cursor, and open tab paths. Other chats in this window share this editor, so it may show their files. Use when the user says "this", "here", or "the selection" without naming a file.',
        parameters: {
          type: 'object',
          properties: {},
          required: [],
          additionalProperties: false,
        },
      },
    },
    permission: 'read',
    handler: async () => {
      const lines: string[] = [];
      const editor = vscode.window.activeTextEditor;

      if (!editor) {
        lines.push('Active editor: (none)');
      } else {
        const doc = editor.document;
        const rel = asRelativePath(doc.uri);
        const sel = editor.selection;
        lines.push(`Active editor: ${rel} (${doc.languageId}, ${doc.lineCount} lines)`);
        // One-based to match every other position the user sees in the UI and
        // the gutter; the write-side tools take zero-based lines, so the
        // convention is stated rather than left to be inferred.
        lines.push(
          `Cursor (1-based): line ${sel.active.line + 1}, column ${sel.active.character + 1}`,
        );
        if (sel.isEmpty) {
          lines.push('Selection: (empty)');
        } else {
          const text = doc.getText(sel);
          lines.push(
            `Selection (1-based): lines ${sel.start.line + 1}-${sel.end.line + 1}, ` +
              `${text.length} chars`,
          );
          lines.push('--- selected text ---');
          lines.push(text);
          lines.push('--- end selected text ---');
        }
      }

      // tabGroups sees every open tab, including ones scrolled out of view and
      // non-text tabs; visibleTextEditors only sees split panes currently on
      // screen, which under-reports what the user considers "open".
      const tabs: string[] = [];
      for (const group of vscode.window.tabGroups?.all ?? []) {
        for (const tab of group.tabs) {
          const input: unknown = tab.input;
          if (
            typeof input === 'object' &&
            input !== null &&
            'uri' in input &&
            isVscodeUri(input.uri)
          ) {
            tabs.push(asRelativePath(input.uri));
          }
        }
      }
      const unique = [...new Set(tabs)];
      lines.push(
        unique.length ? `Open tabs (${unique.length}):\n${unique.join('\n')}` : 'Open tabs: (none)',
      );

      return lines.join('\n');
    },
  };
}
