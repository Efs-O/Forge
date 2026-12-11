import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import type { RegisteredTool, ToolApprovalMetadata } from './ToolRegistry';
import { defaultWorkspaceRoot, resolveRealWorkspacePath } from '../util/WorkspacePaths';
import { inspectDeleteSafety, isAnyRootPath, isInsideWorkspaceTempDir } from './deleteSafety';
import { commonFolderOf } from '../approval/approvalKeyGrammar';
import { diagnoseTrashRefusal, forgetTrashRefusal, rememberTrashRefusal } from './trashRefusal';
import { applyAndSaveWorkspaceEdit } from './workspaceEditApply';
import { noSymbolMessage } from './lspFormat';
import { describePosition, primeSymbolAtPosition, remainingSymbolFiles } from './symbolSearch';
import { numberArg, stringArg } from './toolArgs';

/** Join a result line to its optional follow-up sentence. */
function withWarning(result: string, warning: string): string {
  return warning ? `${result}\n${warning}` : result;
}

/** Checks tracked state only on the delete path; dynamic import avoids loading the VS Code-dependent git discovery stack for other tools. */
async function trackedWarningFor(filePath: string): Promise<string> {
  try {
    const { describeDeletedTrackedFile, describeTrackedState } = await import('./gitTrackedStatus');
    return describeDeletedTrackedFile(await describeTrackedState(filePath), filePath);
  } catch {
    // Advisory only: a deletion the caller asked for must not fail because git
    // could not be consulted.
    return '';
  }
}

// ── move_file ──────────────────────────────────────────────────────────────────

/** `extraRoots` (here and in every file-writing tool) is config.yaml `extra_file_roots`:
 *  folders outside the workspace the tool may also change. Every writer must take
 *  it: write_file once ignored it and refused a configured folder. */
export function makeMoveFileTool(extraRoots: () => readonly string[] = () => []): RegisteredTool {
  return {
    definition: {
      type: 'function',
      function: {
        name: 'move_file',
        description:
          'Move or rename a file or a directory (a directory moves with all its contents). ' +
          'Destination parent directories are created automatically.',
        parameters: {
          type: 'object',
          properties: {
            source: {
              type: 'string',
              description: 'Source file or directory path (absolute or workspace-relative).',
            },
            destination: {
              type: 'string',
              description: 'Destination file or directory path (absolute or workspace-relative).',
            },
          },
          required: ['source', 'destination'],
          additionalProperties: false,
        },
      },
    },
    permission: 'write',
    mutation: {
      paths: (args) =>
        [args['source'], args['destination']].filter((v): v is string => typeof v === 'string'),
      showDiff: true,
    },
    handler: async (args) => {
      const requestedSource = stringArg(args, 'source', 'move_file');
      const requestedDestination = stringArg(args, 'destination', 'move_file');
      const src = await resolveRealWorkspacePath(requestedSource, undefined, {
        allowMissing: true,
        extraRoots: extraRoots(),
      });
      const dst = await resolveRealWorkspacePath(requestedDestination, undefined, {
        allowMissing: true,
        extraRoots: extraRoots(),
      });
      fs.mkdirSync(path.dirname(dst), { recursive: true });
      fs.renameSync(src, dst);
      return `Moved to ${requestedDestination}`;
    },
  };
}

// ── delete_file ────────────────────────────────────────────────────────────────

/**
 * The `delete_file` gate.
 *
 * Async because it asks the filesystem two questions the answer to a delete
 * depends on: where this path really sits, and how big it is. A recursive delete
 * is not the small recoverable move the default answer assumes — one call takes a
 * whole tree, and on Windows the Recycle Bin refuses a folder larger than its
 * capacity, which is exactly when "recoverable" stops being true.
 *
 * `<workspace>/.forge/tmp` is the one folder exempted from the permanent-delete
 * stop: everything in it was written by a finished turn, and it is Forge's own
 * scratch space.
 */
async function deleteFileApproval(
  args: Record<string, unknown>,
  extraRoots: readonly string[],
): Promise<ToolApprovalMetadata | undefined> {
  const permanent = args['to_trash'] === false;
  const recursive = args['recursive'] === true;
  if (!permanent && !recursive) return undefined;
  const requested = args['path'];
  if (typeof requested !== 'string' || requested.trim().length === 0)
    return { dangerous: true, ...(permanent ? { clankerStop: true } : {}) };
  let resolved: string;
  try {
    resolved = await resolveRealWorkspacePath(requested, undefined, {
      allowMissing: true,
      extraRoots,
    });
  } catch {
    return { dangerous: true, ...(permanent ? { clankerStop: true } : {}) };
  }
  const platform = process.platform;
  const roots = [defaultWorkspaceRoot(), ...extraRoots].filter(
    (root): root is string => typeof root === 'string' && root.trim().length > 0,
  );
  const inTempDir = await isInsideWorkspaceTempDir(resolved, defaultWorkspaceRoot(), platform);
  const targets = [resolved];
  const folder = commonFolderOf(targets, {
    platform,
    home: os.homedir(),
    workspaceRoot: undefined,
    ownerOnly: [],
    extraFileRoots: [],
  });
  const keyFields = folder ? { approvalKey: `rdelete:${folder}`, approvalTargets: targets } : {};
  if (permanent) {
    // Outside Forge's own scratch folder, a delete that cannot be undone is the
    // owner's call even in Clanker — and it stays so even when the Recycle Bin
    // refused earlier: that refusal is precisely what lands a huge folder here.
    return {
      dangerous: true,
      ...(inTempDir ? {} : { clankerStop: true }),
      ...keyFields,
    };
  }
  if (inTempDir) return undefined;
  // A recursive delete to the bin. It stops for the owner when the target is a
  // root, is or holds a repository, or is more than this file can see the whole
  // of — and it stops when the scan itself failed, because unknown is not small.
  if (await isAnyRootPath(resolved, roots, platform))
    return { dangerous: true, clankerStop: true, ...keyFields };
  const report = await inspectDeleteSafety(resolved);
  if (report.git || report.incomplete) return { dangerous: true, clankerStop: true, ...keyFields };
  return undefined;
}

async function runDeleteFile(
  args: Record<string, unknown>,
  extraRoots: () => readonly string[],
): Promise<string> {
  const filePath = stringArg(args, 'path', 'delete_file');
  const recursive = args['recursive'] === true;
  let resolved: string;
  try {
    resolved = await resolveRealWorkspacePath(filePath, undefined, {
      allowMissing: true,
      extraRoots: extraRoots(),
    });
  } catch (err) {
    // The batch form reported a refused target as `Failed: <path>: <reason>`;
    // one call keeps that sentence so the model still learns which target it
    // was refused and why.
    const reason = err instanceof Error ? err.message : String(err);
    throw new Error(`Failed: ${filePath}: ${reason}`);
  }
  if (!fs.existsSync(resolved)) throw new Error(`Missing: ${filePath}`);
  // Asked before the delete: afterwards the path is gone from the
  // working tree and `ls-files` cannot distinguish absent from deleted.
  const warning = await trackedWarningFor(filePath);
  if (args['to_trash'] === false) {
    fs.rmSync(resolved, { recursive });
    forgetTrashRefusal(resolved);
    return withWarning(`Permanently deleted: ${filePath}`, warning);
  }
  try {
    await vscode.workspace.fs.delete(vscode.Uri.file(resolved), {
      recursive,
      useTrash: true,
    });
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    const diagnosis = await diagnoseTrashRefusal(resolved);
    rememberTrashRefusal(resolved, diagnosis);
    throw new Error(
      `Failed: ${filePath}: could not move it to the recycle bin: ${reason}. ${diagnosis} ` +
        'Call delete_file again with to_trash: false to delete it permanently.',
    );
  }
  forgetTrashRefusal(resolved);
  return withWarning(`Moved to recycle bin: ${filePath}`, warning);
}

export function makeDeleteFileTool(extraRoots: () => readonly string[] = () => []): RegisteredTool {
  return {
    definition: {
      type: 'function',
      function: {
        name: 'delete_file',
        description:
          'Delete one path (absolute or workspace-relative) that sits in the workspace or ' +
          'inside extra_file_roots; several targets are several calls. Targets move to the OS ' +
          'recycle bin by default so they can be restored; to_trash: false deletes them ' +
          'permanently and is the dangerous delete. Set recursive: true to delete a non-empty ' +
          'directory.',
        parameters: {
          type: 'object',
          properties: {
            path: {
              type: 'string',
              description:
                'Path to delete (absolute or workspace-relative). Outside the workspace only ' +
                'inside a folder listed under extra_file_roots in config.yaml.',
            },
            recursive: {
              type: 'boolean',
              description: 'If true, delete directory and all its contents. Default false.',
            },
            to_trash: {
              type: 'boolean',
              description:
                'If true (default), move to the recycle bin so the delete can be undone. ' +
                'to_trash: false is the only form that cannot be undone: set it for permanent ' +
                'deletion, or when the target lives on a filesystem with no recycle bin ' +
                '(network shares, most remote/WSL paths).',
            },
          },
          required: ['path'],
          additionalProperties: false,
        },
      },
    },
    permission: 'delete',
    /** Permanent deletes use the target's parent as the `rdelete:` key, so a folder approval covers other files there; unresolved paths get no key, and resolved targets are rechecked against it. */
    approval: (args) => deleteFileApproval(args, extraRoots()),
    mutation: {
      paths: (args) => (typeof args['path'] === 'string' ? [args['path']] : []),
      showDiff: true,
    },
    handler: (args) => runDeleteFile(args, extraRoots),
  };
}

// ── rename_symbol ──────────────────────────────────────────────────────────────

export function makeRenameSymbolTool(
  extraRoots: () => readonly string[] = () => [],
): RegisteredTool {
  return {
    definition: {
      type: 'function',
      function: {
        name: 'rename_symbol',
        description:
          'Rename a symbol everywhere it is used, in every file that references it; the edits are saved and shown as a diff.',
        parameters: {
          type: 'object',
          properties: {
            path: { type: 'string', description: 'File path (absolute or workspace-relative).' },
            line: {
              type: 'integer',
              description: 'Zero-based line number (the first line of the file is 0).',
            },
            character: {
              type: 'integer',
              description: 'Zero-based character offset of the symbol.',
            },
            new_name: { type: 'string', description: 'New name for the symbol.' },
          },
          required: ['path', 'line', 'character', 'new_name'],
          additionalProperties: false,
        },
      },
    },
    permission: 'write',
    mutation: {
      paths: (args) => (typeof args['path'] === 'string' ? [args['path']] : []),
      showDiff: true,
    },
    handler: async (args, context) => {
      const filePath = stringArg(args, 'path', 'rename_symbol');
      const newName = stringArg(args, 'new_name', 'rename_symbol');
      const uri = vscode.Uri.file(
        await resolveRealWorkspacePath(filePath, undefined, {
          allowMissing: true,
          extraRoots: extraRoots(),
        }),
      );
      const line = numberArg(args, 'line', 'rename_symbol');
      const character = numberArg(args, 'character', 'rename_symbol');
      const position = new vscode.Position(line, character);
      const description = await describePosition(uri, position, filePath);
      if (!description.word) {
        throw new Error(`rename_symbol: ${noSymbolMessage(description, position)}`);
      }
      const primed = await primeSymbolAtPosition(uri, position);

      let edit: vscode.WorkspaceEdit | undefined;
      try {
        const document = await vscode.workspace.openTextDocument(uri);
        edit = await vscode.commands.executeCommand<vscode.WorkspaceEdit | undefined>(
          'vscode.executeDocumentRenameProvider',
          document.uri,
          position,
          newName,
        );
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        throw new Error(
          `rename_symbol failed at ${filePath}:${line}:${character} (zero-based): VS Code said "${message}". ` +
            "Check the position is on the symbol's name (code_intel definition at the same position should find it).",
        );
      }

      if (!edit) throw new Error('rename_symbol: no rename provider available for this file type');
      await applyAndSaveWorkspaceEdit('rename_symbol', edit, extraRoots(), context);
      const remaining = primed.name ? await remainingSymbolFiles(primed.name) : [];
      const files = remaining
        .map((file) => vscode.workspace.asRelativePath(vscode.Uri.file(file)).replace(/\\/gu, '/'))
        .sort();
      const note = files.length
        ? `\n\nNote: a text search still finds \`${primed.name}\` in ${files.length} file(s) after the rename: ${files.join(', ')}. Check them with the shell (rg); they may be comments or strings, or files the language server had not loaded.`
        : '';
      return `Renamed to ${newName}${note}`;
    },
  };
}
