/**
 * What a finished call shows the owner.
 *
 * Split out of `ToolDispatch`. One row of the webview's tool log: the label the
 * transcript line carries, the result text under the display cap, the file the
 * call touched (so the row can be opened at it), the question record when the
 * call asked one, and the auto-open when the user asked for that setting.
 */

import * as vscode from 'vscode';
import { capDisplayText } from '../../tools/resultCap';
import {
  isFailureResult,
  readPathArg,
  resultLabel,
  touchedFilePath,
} from '../../tools/toolResultView';
import { resolveWorkspacePath } from '../../util/WorkspacePaths';
import { logDetachedRejection } from '../../util/detachedPromise';
import type { HostToWebview } from '../messageBridge';
import type { ToolCall } from '../../llm/types';
import type { QuestionAnswerRecord } from '../../util/questionAnswers';

/**
 * Post one call's result to the webview.
 *
 * `open` is the sidebar's own file opener, handed in so this module does not
 * reach back into `ToolDispatch` for it.
 */
export function postToolResult(
  tc: ToolCall,
  result: string,
  args: Record<string, unknown> | undefined,
  convId: string | undefined,
  post: (msg: HostToWebview) => void,
  open: (path: string) => Promise<void>,
  questionRecord?: QuestionAnswerRecord,
): void {
  const toolName = tc.function.name;
  const pathArg = readPathArg(args);
  const touchedFile = touchedFilePath(toolName, result, args, resolveWorkspacePath);
  const { text, totalChars } = capDisplayText(result);
  const isError = isFailureResult(result);

  post({
    type: 'toolResult',
    toolName,
    toolCallId: tc.id,
    label: resultLabel(toolName, result, pathArg),
    text,
    totalChars,
    ...(questionRecord ? { questionRecord } : {}),
    ...(touchedFile ? { filePath: touchedFile } : {}),
    ...(isError ? { isError: true } : {}),
    ...(convId ? { conversationId: convId } : {}),
  });

  if (!touchedFile || !pathArg) return;
  const autoOpenChangedFiles = vscode.workspace
    .getConfiguration('forge.editor')
    .get<boolean>('autoOpenChangedFiles', false);
  if (autoOpenChangedFiles) logDetachedRejection(open(pathArg), 'sidebar: open a changed file');
}
