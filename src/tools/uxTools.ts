import * as path from 'path';
import { createHash } from 'crypto';
import type { spawn } from 'child_process';
import * as vscode from 'vscode';
import { defaultWorkspaceRoot } from '../util/WorkspacePaths';
import { errorMessage } from '../util/describeError';
import { optionalNumberArg, optionalStringArg, stringArg } from './toolArgs';
import type { RegisteredTool } from './ToolRegistry';
import { resolveWorkspaceUri } from '../util/WorkspacePaths';
import { NOTIFY_IDLE_RESET_MS, NOTIFY_TURN_LIMIT } from '../chat/notifyLimits';
import type { UserNotificationService } from '../sidebar/UserNotificationService';
import {
  unattendedConversations,
  type UnattendedConversationRegistry,
} from '../chat/unattendedConversations';
import { defaultOutboxDir, writeOutboxItem } from '../jobs/JobOutbox';
import * as fs from 'fs';
import { resolveRealWorkspacePath, resolveWorkspacePath } from '../util/WorkspacePaths';
import { markdownToHtml, localMarkdownImageResolver } from '../documents/markdownToHtml';
import { writeFileAtomicSync } from '../util/atomicWrite';
import type { ForgeConfig } from '../config/types';
import { secretPatternForTaint } from './secretPaths';
import { openSystemBrowser } from './systemBrowser';
import { NET_KEY } from '../approval/approvalKeyGrammar';

type UnattendedOutboxWriter = (
  conversationId: string,
  jobMeta: { jobId: string; jobName: string } | undefined,
  message: string,
) => Promise<void>;

const writeUnattendedNotification: UnattendedOutboxWriter = async (
  conversationId,
  jobMeta,
  message,
) => {
  // A job run writes under the job id with the job name, so a run yields one
  // coalesced outbox item per job (AC10). A marker with no job (none today)
  // falls back to the conversation id.
  const key = jobMeta?.jobId ?? conversationId;
  const name = jobMeta?.jobName ?? `Unattended conversation ${conversationId}`;
  await writeOutboxItem(defaultOutboxDir(), key, name, message, Date.now());
};

// ── show_diff ─────────────────────────────────────────────────────────────────

export function makeShowDiffTool(): RegisteredTool {
  return {
    definition: {
      type: 'function',
      function: {
        name: 'show_diff',
        description:
          'Open a VS Code diff editor comparing two files, for the user to see. The result ' +
          'carries no diff text; to read the changes yourself, use git_read diff (tracked ' +
          'files) or read_file on both files.',
        parameters: {
          type: 'object',
          properties: {
            original_path: { type: 'string', description: 'Path to the original (left) file.' },
            modified_path: { type: 'string', description: 'Path to the modified (right) file.' },
            title: { type: 'string', description: 'Optional title for the diff tab.' },
          },
          required: ['original_path', 'modified_path'],
          additionalProperties: false,
        },
      },
    },
    permission: 'read',
    handler: async (args) => {
      const uri1 = resolveWorkspaceUri(stringArg(args, 'original_path', 'show_diff'));
      const uri2 = resolveWorkspaceUri(stringArg(args, 'modified_path', 'show_diff'));
      const title = optionalStringArg(args, 'title', 'show_diff') ?? 'Forge Diff';
      await vscode.commands.executeCommand('vscode.diff', uri1, uri2, title);
      return 'Diff opened.';
    },
  };
}

// ── open_file ─────────────────────────────────────────────────────────────────

/** Binary extensions are opened by VS Code's native binary editor command. */
const BINARY_FILE_EXTENSIONS = new Set([
  '.png',
  '.jpg',
  '.jpeg',
  '.gif',
  '.bmp',
  '.webp',
  '.ico',
  '.tif',
  '.tiff',
  '.pdf',
  '.zip',
  '.gz',
  '.7z',
  '.rar',
  '.exe',
  '.dll',
  '.so',
  '.dylib',
  '.bin',
  '.dat',
  '.mp3',
  '.wav',
  '.mp4',
  '.webm',
  '.mov',
  '.mkv',
  '.avi',
  '.woff',
  '.woff2',
  '.ttf',
  '.otf',
]);

/**
 * Show a file in the editor.
 *
 * Forge could already open a file — `ToolDispatch.openFile` backs the webview's
 * file links and the auto-open-after-write setting — but no tool exposed it, so
 * "open config.yaml in the editor" was a request the agent had no way to
 * satisfy. It would read the file out into the chat instead, which is not what
 * was asked for. A capability the model cannot reach is one the transcript
 * cannot show is missing (CLAUDE.md, "Agent-Ergonomics Traps").
 */
export function makeOpenFileTool(): RegisteredTool {
  return {
    definition: {
      type: 'function',
      function: {
        name: 'open_file',
        description:
          'Open a file in the main VS Code editor so the user can see it. Use this ' +
          'whenever the user asks to open, show, or bring up a file — it puts the real ' +
          'editor tab in front of them, which reading the file into the chat does not. ' +
          'Does not return the contents: use read_file for that.',
        parameters: {
          type: 'object',
          properties: {
            path: {
              type: 'string',
              description:
                'File to open, relative to the workspace root or absolute. The workspace ' +
                "root is not necessarily the project root — prefix a nested repository's " +
                'directory when the file lives inside one.',
            },
            line: {
              type: 'integer',
              minimum: 1,
              description:
                'Optional 1-based line to reveal and place the cursor on; must be a positive integer.',
            },
            beside: {
              type: 'boolean',
              description:
                'Open in a column beside the active editor instead of reusing it. ' +
                'Defaults to false.',
            },
          },
          required: ['path'],
          additionalProperties: false,
        },
      },
    },
    permission: 'read',
    handler: async (args) => {
      const suppliedPath = stringArg(args, 'path', 'open_file');
      const uri = resolveWorkspaceUri(suppliedPath);
      if (BINARY_FILE_EXTENSIONS.has(path.extname(uri.fsPath).toLowerCase())) {
        await vscode.commands.executeCommand('vscode.open', uri);
        return `Opened ${suppliedPath} in the editor.`;
      }
      let doc: vscode.TextDocument;
      try {
        doc = await vscode.workspace.openTextDocument(uri);
      } catch (err) {
        throw new Error(`open_file: cannot open ${suppliedPath} — ${errorMessage(err)}`);
      }
      // `line` arrives 1-based from the model; VS Code positions are 0-based.
      const rawLine = optionalNumberArg(args, 'line', 'open_file');
      const lastLine = doc.lineCount > 0 ? doc.lineCount - 1 : 0;
      const zeroBased =
        rawLine === undefined ? undefined : Math.min(Math.max(0, rawLine - 1), lastLine);
      const target =
        zeroBased === undefined ? undefined : new vscode.Range(zeroBased, 0, zeroBased, 0);
      await vscode.window.showTextDocument(doc, {
        // Not a preview tab: a preview is replaced by the next thing opened, so
        // the file the user asked for would vanish behind the agent's own reads.
        preview: false,
        preserveFocus: false,
        ...(args['beside'] === true ? { viewColumn: vscode.ViewColumn.Beside } : {}),
        ...(target ? { selection: target } : {}),
      });
      if (rawLine !== undefined && rawLine > doc.lineCount) {
        return `line ${rawLine} is past the end of the file (${doc.lineCount} lines); opened at line ${doc.lineCount}.`;
      }
      return zeroBased === undefined
        ? `Opened ${suppliedPath} in the editor.`
        : `Opened ${suppliedPath} in the editor at line ${zeroBased + 1}.`;
    },
  };
}

// ── notify_user ───────────────────────────────────────────────────────────────

export function makeNotifyUserTool(
  notifications: UserNotificationService,
  unattended: UnattendedConversationRegistry = unattendedConversations,
  writeOutbox: UnattendedOutboxWriter = writeUnattendedNotification,
): RegisteredTool {
  return {
    definition: {
      type: 'function',
      function: {
        name: 'notify_user',
        description:
          'Ping the user -- THE tool for "ping me", "notify me", "let me know", or ' +
          '"tell me when". Reaches the VS Code window and the remote chat that started ' +
          'the turn; with neither a Remote nor an Unattended line in the turn context, ' +
          'only the VS Code window, so send a checkpoint only when that line is there. ' +
          'Nothing refuses the call, but the phone hears it only through a bound remote ' +
          'chat or a job outbox. Fire-and-forget: does not wait for a reply (use ' +
          'ask_user for that). At most 5 in a row; the 6th sends nothing and says ' +
          'so, and the budget refills after 5 minutes without one.',
        parameters: {
          type: 'object',
          properties: {
            message: { type: 'string', description: 'Message shown to the user.' },
          },
          required: ['message'],
          additionalProperties: false,
        },
      },
    },
    permission: 'read',
    handler: async (args, context) => {
      const message = stringArg(args, 'message', 'notify_user');
      const conversationId = context?.conversationId;
      const isUnattended = conversationId !== undefined && unattended.has(conversationId);
      if (notifications.remaining(context?.conversationId) <= 0) {
        // Say that the budget refills, and when. The old string ended at "put
        // it in your final reply", which on a long unattended run means hours
        // from now -- correct for a runaway loop, useless for a paced report,
        // and the model cannot tell which case it is in from the cap alone.
        const waitMs = notifications.idleResetIn(context?.conversationId);
        const waitMin = Math.max(1, Math.ceil(waitMs / 60_000));
        return (
          `Notification limit reached: ${NOTIFY_TURN_LIMIT} sent in the last ` +
          `${NOTIFY_IDLE_RESET_MS / 60_000} minutes. The message was NOT sent. ` +
          `The budget refills after ${waitMin} more minute(s) without a ` +
          'notification, so a paced update will go through later in this turn. ' +
          'Do not retry now -- put this message in your final reply instead.'
        );
      }
      // The desktop toast is unconditional: it has to work with remote disabled,
      // and a user sitting at the machine should see what the phone was sent.
      void vscode.window.showInformationMessage(message);
      if (isUnattended && conversationId) {
        await writeOutbox(conversationId, unattended.jobMeta(conversationId), message);
      }
      const chats = await notifications.notify({
        text: message,
        ...(conversationId ? { conversationId } : {}),
      });
      if (isUnattended) {
        return chats > 0
          ? `Message queued to the job outbox and delivered to the VS Code window and ${chats} remote chat(s).`
          : 'Message queued to the job outbox for Telegram and shown in the VS Code window.';
      }
      // Say where it actually landed. A "sent" that means nothing left the
      // machine is how ask_user taught the model to trust a lie.
      return chats > 0
        ? `Message delivered to the VS Code window and ${chats} remote chat(s).`
        : 'Shown in the VS Code window only. No remote chat is bound to this ' +
            'conversation, so the user did NOT receive it on their phone. Do not ' +
            'claim you notified them remotely. A phone ping needs a chat that a ' +
            'remote conversation started or is bound to; the owner can switch one ' +
            'to this chat from Telegram with `/chat <n-or-name>`.';
    },
  };
}

// ── show_notification ─────────────────────────────────────────────────────────

type NotifLevel = 'info' | 'warning' | 'error';

export function makeShowNotificationTool(): RegisteredTool {
  return {
    definition: {
      type: 'function',
      function: {
        name: 'show_notification',
        description:
          'Show a notification in the VS Code window ONLY (info, warning, or error), ' +
          'invisible to a user who is away or remote. To ping the user, use notify_user.',
        parameters: {
          type: 'object',
          properties: {
            message: { type: 'string', description: 'Notification text.' },
            level: {
              type: 'string',
              enum: ['info', 'warning', 'error'],
              description: 'Severity level. Defaults to "info".',
            },
          },
          required: ['message'],
          additionalProperties: false,
        },
      },
    },
    permission: 'read',
    handler: async (args) => {
      const message = stringArg(args, 'message', 'show_notification');
      const rawLevel = args['level'];
      const level: NotifLevel =
        rawLevel === 'error' || rawLevel === 'warning' || rawLevel === 'info' ? rawLevel : 'info';
      if (level === 'error') {
        void vscode.window.showErrorMessage(message);
      } else if (level === 'warning') {
        void vscode.window.showWarningMessage(message);
      } else {
        void vscode.window.showInformationMessage(message);
      }
      return 'Shown.';
    },
  };
}

// ── open_url_in_browser ───────────────────────────────────────────────────────

/**
 * Total inline image bytes a Markdown preview may carry. The PDF export path is
 * bounded by printHtmlToPdf's 2 MiB HTML cap; a preview has no such cap, so
 * without a budget of its own a Markdown file of screenshots writes a
 * hundred-megabyte HTML page that takes minutes to open. 8 MB of data URIs is
 * about 6 MB of image bytes, well past what reading a document in a browser
 * needs, and keeps the preview file small enough to open at once.
 */
const PREVIEW_IMAGE_BUDGET_BYTES = 8 * 1024 * 1024;

type OpenUrlDeps = {
  getConfig?: () => ForgeConfig;
  exfilTaint?: import('./exfilTaint').ExfilTaintStore;
  extraRoots?: () => readonly string[];
  spawnProcess?: typeof spawn;
};

function openUrlApproval(
  deps: OpenUrlDeps,
  args: Record<string, unknown>,
  context: Parameters<NonNullable<RegisteredTool['approval']>>[1],
) {
  const url = args['url'];
  if (typeof url !== 'string' || !/^https?:\/\//.test(url)) return undefined;
  const exfilTaint = context?.exfilTaint ?? deps.exfilTaint;
  const readSecret = exfilTaint?.hasConversationReadSecret(context?.conversationId) ?? false;
  const host = URL.canParse(url) ? new URL(url).hostname.toLowerCase() : undefined; // else no key
  return {
    detail: url,
    dangerous: true,
    reachesOut: 'network' as const,
    ...(!readSecret && host ? { approvalKey: `${NET_KEY}${host}` } : {}),
    ...(readSecret
      ? {
          gateKind: 'taintGate' as const,
          secretReadTaint: true,
          cardReason:
            exfilTaint?.secretReadCardReason(context?.conversationId) ??
            'this chat has read a secret path, so nothing more leaves it without you',
          declineHint: 'tell the owner what you need to open; a secret read taints the whole chat',
        }
      : {}),
  };
}

async function renderMarkdownBrowserPreview(
  deps: OpenUrlDeps,
  file: string,
  extension: string,
  root: string,
  roots: readonly string[],
): Promise<{ openedPath: string; omittedNote: string }> {
  const stat = fs.statSync(file);
  if (stat.size > 2 * 1024 * 1024) {
    throw new Error('open_url_in_browser: Markdown source exceeds the 2 MiB limit.');
  }
  const markdown = fs.readFileSync(file, 'utf8');
  const omittedImages: string[] = [];
  const html = await markdownToHtml(markdown, {
    resolveImage: localMarkdownImageResolver(file, root, roots, deps.getConfig),
    maxImageDataUriBytes: PREVIEW_IMAGE_BUDGET_BYTES,
    omittedImageReason: 'over the preview image budget',
    omittedImages,
  });
  const previewDir = path.join(root, '.forge', 'tmp', 'preview');
  const relativeSource = path.relative(root, file).split(path.sep).join('/');
  const sourceHash = createHash('sha256').update(relativeSource).digest('hex').slice(0, 8);
  const previewName = `${path.basename(file, extension)}-${sourceHash}.html`;
  const openedPath = await resolveRealWorkspacePath(path.join(previewDir, previewName), root, {
    allowMissing: true,
  });
  fs.mkdirSync(path.dirname(openedPath), { recursive: true });
  const cutoff = Date.now() - 7 * 24 * 60 * 60 * 1000;
  for (const entry of fs.readdirSync(previewDir, { withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const candidate = path.join(previewDir, entry.name);
    if (fs.statSync(candidate).mtimeMs < cutoff) fs.unlinkSync(candidate);
  }
  writeFileAtomicSync(openedPath, html);
  const omittedNote = omittedImages.length
    ? ` Left out of the preview over the image budget: ${omittedImages.join(', ')}.`
    : '';
  return { openedPath, omittedNote };
}

async function runOpenUrl(deps: OpenUrlDeps, args: Record<string, unknown>): Promise<string> {
  const url = stringArg(args, 'url', 'open_url_in_browser');
  if (url.startsWith('https://') || url.startsWith('http://')) {
    await openSystemBrowser(url, process.platform, deps.spawnProcess);
    return `Opened ${url} in the default browser.`;
  }
  if (!/^[a-z]:[\\/]/i.test(url) && /^[a-z][a-z0-9+.-]*:/i.test(url)) {
    throw new Error(
      'open_url_in_browser: URL must start with http:// or https://, or pass the workspace file path directly (not a file:// URL).',
    );
  }
  const root = defaultWorkspaceRoot();
  if (!root) throw new Error('open_url_in_browser: no workspace folder is open.');
  const roots = deps.extraRoots?.() ?? [];
  const secret = secretPatternForTaint(url, deps.getConfig?.(), (value) => {
    try {
      return resolveWorkspacePath(value, { workspaceRoot: root });
    } catch {
      return undefined;
    }
  });
  if (secret) {
    throw new Error(
      `open_url_in_browser: path matches secret path rule ${secret}; choose a non-secret file.`,
    );
  }
  const file = await resolveRealWorkspacePath(url, root, { extraRoots: roots });
  const extension = path.extname(file).toLowerCase();
  if (!['.html', '.pdf', '.md', '.markdown'].includes(extension)) {
    throw new Error(
      'open_url_in_browser: workspace paths must end in .html, .pdf, .md, or .markdown.',
    );
  }
  const { openedPath, omittedNote } =
    extension === '.md' || extension === '.markdown'
      ? await renderMarkdownBrowserPreview(deps, file, extension, root, roots)
      : { openedPath: file, omittedNote: '' };
  await vscode.env.openExternal(vscode.Uri.file(openedPath));
  return `Opened ${openedPath}.${omittedNote}`;
}

export function makeOpenUrlTool(deps: OpenUrlDeps = {}): RegisteredTool {
  return {
    definition: {
      type: 'function',
      function: {
        name: 'open_url_in_browser',
        description:
          'Open an http(s) URL or a workspace HTML, PDF, or Markdown file path (not a file:// URL) in the default browser. Markdown is rendered into a temporary styled preview page.',
        parameters: {
          type: 'object',
          properties: {
            url: {
              type: 'string',
              description:
                'An http(s) URL or workspace-relative/absolute .html, .pdf, .md, or .markdown file path (not a file:// URL).',
            },
          },
          required: ['url'],
          additionalProperties: false,
        },
      },
    },
    permission: 'read',
    approval: (args, context) => openUrlApproval(deps, args, context),
    handler: (args) => runOpenUrl(deps, args),
  };
}

// ── Internal helper ───────────────────────────────────────────────────────────
