import * as vscode from 'vscode';
import type { RegisteredTool } from './ToolRegistry';
import { resolveWorkspaceUri } from '../util/WorkspacePaths';
import { describePathMiss } from './pathErrorHint';
import { capResultText, MAX_READ_FILE_CHARS } from './resultCap';
import { numberArg, optionalNumberArg, stringArg } from './toolArgs';

function notebookUri(path: string): vscode.Uri {
  return resolveWorkspaceUri(path);
}

/**
 * Open a notebook, or say why it could not be opened in words the agent can act on.
 *
 * `openNotebookDocument` answers both mistakes with an internal string: a file that is not
 * a notebook gets `Missing viewType for '<percent-encoded uri>'`, which names neither the
 * type nor the tool to use instead, and a missing file gets a bare
 * `Unable to resolve nonexistent file '…'` with no tool name on it (lab arm U5a,
 * The first is decided from the path before the call; the second is handed to
 * the same refusal every other file tool uses, so it names the base and `find_files`.
 */
export async function openNotebookOrExplain(
  tool: 'read_notebook' | 'edit_notebook_cell',
  requestedPath: string,
  uri: vscode.Uri,
): Promise<vscode.NotebookDocument> {
  if (!/\.ipynb$/iu.test(uri.fsPath)) {
    throw new Error(
      `${tool}: "${requestedPath}" is not a notebook (.ipynb). Use read_file for a plain text file.`,
    );
  }
  try {
    const textDocument = await vscode.workspace.openTextDocument(uri);
    return await vscode.workspace.openNotebookDocument(textDocument.uri);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (/\b(?:ENOENT|nonexistent file)\b/u.test(message)) {
      throw new Error(describePathMiss(tool, requestedPath, err));
    }
    if (/Assertion Failed:.*Argument is.*undefined.*null/iu.test(message)) {
      throw new Error(
        `${tool}: VS Code has no notebook provider for "${requestedPath}". ` +
          'Enable an extension that supports .ipynb notebooks, or use read_file to inspect the notebook JSON.',
      );
    }
    throw new Error(
      `${tool} could not open ${requestedPath} as a notebook: VS Code said "${message}". ` +
        'The file must be a valid .ipynb (nbformat 4); read_file shows its JSON.',
    );
  }
}

export function makeReadNotebookTool(): RegisteredTool {
  return {
    definition: {
      type: 'function',
      function: {
        name: 'read_notebook',
        description:
          'Read .ipynb notebook files only: return cells, source, language, and output counts. Use cell_index to read one cell.',
        parameters: {
          type: 'object',
          properties: {
            path: { type: 'string', description: 'Notebook path, absolute or workspace-relative.' },
            cell_index: {
              type: 'integer',
              minimum: 0,
              description: 'Optional zero-based cell index.',
            },
          },
          required: ['path'],
          additionalProperties: false,
        },
      },
    },
    permission: 'read',
    handler: async (args) => {
      const requestedPath = stringArg(args, 'path', 'read_notebook');
      const document = await openNotebookOrExplain(
        'read_notebook',
        requestedPath,
        notebookUri(requestedPath),
      );
      const requested = optionalNumberArg(args, 'cell_index', 'read_notebook');
      if (requested !== undefined && (requested < 0 || requested >= document.cellCount)) {
        throw new Error(
          `read_notebook: cell_index ${requested} is outside this ${document.cellCount}-cell notebook.`,
        );
      }
      const cells =
        requested === undefined ? [...document.getCells()] : [document.cellAt(requested)];
      const value = {
        cell_count: document.cellCount,
        cells: cells.map((cell) => ({
          index: cell.index,
          kind: cell.kind === vscode.NotebookCellKind.Code ? 'code' : 'markup',
          language: cell.document.languageId,
          source: cell.document.getText(),
          output_count: cell.outputs.length,
        })),
      };
      return capResultText(JSON.stringify(value), MAX_READ_FILE_CHARS, 'read_notebook');
    },
  };
}

export function makeEditNotebookCellTool(): RegisteredTool {
  return {
    definition: {
      type: 'function',
      function: {
        name: 'edit_notebook_cell',
        description:
          'Replace the source of one existing notebook cell. This preserves the cell kind and metadata.',
        parameters: {
          type: 'object',
          properties: {
            path: { type: 'string', description: 'Notebook path, absolute or workspace-relative.' },
            cell_index: { type: 'integer', minimum: 0, description: 'Zero-based cell index.' },
            source: { type: 'string', description: 'New complete source for the cell.' },
          },
          required: ['path', 'cell_index', 'source'],
          additionalProperties: false,
        },
      },
    },
    permission: 'write',
    mutation: {
      paths: (args) => (typeof args['path'] === 'string' ? [args['path']] : []),
      showDiff: false,
    },
    handler: async (args) => {
      const requestedPath = stringArg(args, 'path', 'edit_notebook_cell');
      const uri = notebookUri(requestedPath);
      const document = await openNotebookOrExplain('edit_notebook_cell', requestedPath, uri);
      const index = numberArg(args, 'cell_index', 'edit_notebook_cell');
      if (index >= document.cellCount) {
        throw new Error(
          `edit_notebook_cell: cell_index ${index} is outside this ${document.cellCount}-cell notebook.`,
        );
      }
      const previous = document.cellAt(index);
      const replacement = new vscode.NotebookCellData(
        previous.kind,
        stringArg(args, 'source', 'edit_notebook_cell'),
        previous.document.languageId,
      );
      replacement.metadata = previous.metadata;
      const edit = new vscode.WorkspaceEdit();
      edit.set(uri, [
        vscode.NotebookEdit.replaceCells(new vscode.NotebookRange(index, index + 1), [replacement]),
      ]);
      if (!(await vscode.workspace.applyEdit(edit))) {
        throw new Error('edit_notebook_cell: VS Code rejected the notebook edit.');
      }
      return `Updated notebook cell ${index}.`;
    },
  };
}
