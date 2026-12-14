import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { defaultWorkspaceRoot } from '../util/WorkspacePaths';
import { DEFAULT_IMAGE_OUTPUT_DIR } from '../config/imageGenerationSchema';
import type { ForgeConfig } from '../config/types';
import type { UserNotificationService } from '../sidebar/UserNotificationService';
import { codePointLength } from '../util/codePoints';
import { fileDeliveryRefusal, inspectFileForDelivery } from '../util/fileDeliveryValidation';
import { isPathInside } from '../util/pathContainment';
import { resolveRealWorkspacePath } from '../util/WorkspacePaths';
import { displayPath } from './displayPath';
import { noRemoteChatDeliveryText } from './noRemoteChatText';
import { matchesSecretPattern, secretPathAllowListFor, secretPatternsFor } from './secretPaths';
import { screenshotRoot } from './screenshots';
import type { RegisteredTool, ToolHandlerContext } from './ToolRegistry';
import { errorCode } from '../util/errorCode';

const PATH_REFUSAL =
  "Error: path must be in the workspace or this conversation's screenshot directory.";
/**
 * The same refusal, for a path outside every allowed root. The mega-bench chat
 * refused seven renders this way in one run and improvised nothing: the plain
 * refusal names the rule but no way forward, and the files were one `cp` away.
 */
const OUTSIDE_REFUSAL =
  'Error: path must be in the workspace, a folder listed in extra_file_roots, or this ' +
  "conversation's screenshot directory. To send a file from elsewhere, copy it into the " +
  'workspace first (for example with the shell tool) and send the copy, or ask the user to add ' +
  'its folder to extra_file_roots.';

/**
 * The path to show the user. Inside the workspace this is the same
 * workspace-relative form every other media tool prints; outside it (an
 * `extra_file_roots` folder, a screenshot) the absolute path stays absolute,
 * because `displayPath` would turn it into `../../..` and lose the folder.
 */
async function pathForUser(absolute: string): Promise<string> {
  const root = defaultWorkspaceRoot();
  if (!root) return absolute;
  let realRoot = root;
  try {
    // The workspace folder can be spelled as an 8.3 short path while the path
    // resolution above already realpath'd the target, and `isPathInside` would
    // then call a file that is in the workspace outside it. `fs/promises`
    // `realpath` expands the short form; `fs.realpathSync` keeps it.
    realRoot = await fs.realpath(root);
  } catch {
    // The folder is gone or unreadable: show the path as it came in.
  }
  return isPathInside(realRoot, absolute) ? displayPath(absolute, realRoot) : absolute;
}

export interface SendFileDeps {
  notifications: UserNotificationService;
  /**
   * Optional, like render_html_to_image's: the tool is registered
   * unconditionally. Read only for `image_generation.output_dir`, so the
   * "did you mean" suggestion looks where generated images are actually saved.
   */
  getConfig?: () => ForgeConfig;
  /**
   * config.yaml `extra_file_roots` plus Forge's own folders, the same getter
   * every file-writing tool is handed. The mega-bench chat had just read and
   * written its renders under `N:/vs code apps/Blender` — a folder the owner
   * sanctioned — and send_file refused all seven because it was the one tool
   * that did not ask. A getter, so a config reload applies without re-register.
   */
  extraRoots?: () => readonly string[];
}

/**
 * A secret never leaves the machine: the copy persists on the remote chat's
 * server. `send_file` checked none of this — the warning sat in the tool
 * description only — so a `.env` in any folder the owner listed in
 * `extra_file_roots` (here `N:/vs code apps`, which holds every other project)
 * was exactly as sendable as one in the workspace. One refusal, one text,
 * whichever root the file came from; the owner's `permissions.secret_paths`
 * additions and `secret_paths_allow` escapes apply as everywhere else.
 */
function secretSendRefusal(absolute: string, config: ForgeConfig | undefined): string | undefined {
  const pattern = matchesSecretPattern(absolute, secretPatternsFor(config), {
    allow: secretPathAllowListFor(config, os.homedir()),
  });
  if (!pattern) return undefined;
  return (
    `Error: send_file does not send secrets: ${absolute} matched the secret-path pattern ` +
    `\`${pattern}\`. The copy persists on the remote server, so ask the owner to add this ` +
    'exact file to permissions.secret_paths_allow in config.yaml if it must be sent.'
  );
}

async function resolveFilePath(
  requestedPath: string,
  conversationId: string | undefined,
  extraRoots: readonly string[],
): Promise<string | undefined> {
  try {
    return await resolveRealWorkspacePath(requestedPath, undefined, { extraRoots });
  } catch {
    return resolveScreenshotFile(requestedPath, conversationId);
  }
}

async function screenshotDirectory(
  conversationId: string | undefined,
): Promise<string | undefined> {
  if (
    !conversationId ||
    conversationId.toLowerCase() === 'default' ||
    conversationId === '.' ||
    conversationId === '..' ||
    /[\\/]/.test(conversationId)
  ) {
    return undefined;
  }
  try {
    // `default` is the shared directory browserTools falls back to when a turn
    // has no conversation, so it is never a per-conversation root. Compared
    // case-insensitively: the filesystem is case-insensitive on Windows and
    // macOS, so `Default` is the same directory as `default`.
    const screenshotBase = screenshotRoot();
    const realScreenshotBase = await fs.realpath(screenshotBase);
    const screenshotDir = path.join(realScreenshotBase, conversationId);
    const realScreenshotDir = await fs.realpath(screenshotDir);
    if (
      realScreenshotDir === realScreenshotBase ||
      !isPathInside(realScreenshotBase, realScreenshotDir)
    ) {
      return undefined;
    }
    // The conversation directory must be a REAL direct child of the real base,
    // not merely inside it. Containment alone is not enough: if `conv-a` is a
    // junction pointing at `conv-b`, the resolved path is still strictly inside
    // the screenshot base, so a containment check would hand conv-b's files to
    // conv-a. Equality against the expected child path is what enforces "this
    // conversation only".
    if (realScreenshotDir !== screenshotDir) return undefined;
    return realScreenshotDir;
  } catch {
    return undefined;
  }
}

async function resolveScreenshotFile(
  requestedPath: string,
  conversationId: string | undefined,
): Promise<string | undefined> {
  const screenshotDir = await screenshotDirectory(conversationId);
  if (!screenshotDir) return undefined;
  try {
    const candidate = path.isAbsolute(requestedPath)
      ? path.resolve(requestedPath)
      : path.resolve(screenshotDir, requestedPath);
    const realCandidate = await fs.realpath(candidate);
    return isPathInside(screenshotDir, realCandidate) ? realCandidate : undefined;
  } catch {
    return undefined;
  }
}

interface MissingWorkspaceFile {
  relativePath: string;
  suggestion?: string;
}

async function suggestExistingFile(
  basename: string,
  conversationId: string | undefined,
  imageOutputDir: string,
): Promise<string | undefined> {
  const generatedPath = path.posix.join(imageOutputDir.replace(/\\/g, '/'), basename);
  try {
    const candidate = await resolveRealWorkspacePath(generatedPath);
    if ((await fs.stat(candidate)).isFile()) return generatedPath;
  } catch {
    // A suggestion is useful only when a safe, existing regular file matches.
  }
  const screenshotDir = await screenshotDirectory(conversationId);
  if (!screenshotDir) return undefined;
  try {
    const candidate = await fs.realpath(path.join(screenshotDir, basename));
    if (isPathInside(screenshotDir, candidate) && (await fs.stat(candidate)).isFile()) {
      return candidate;
    }
  } catch {
    // No matching screenshot; the caller still gets the precise missing path.
  }
  return undefined;
}

async function missingWorkspaceFile(
  requestedPath: string,
  conversationId: string | undefined,
  imageOutputDir: string,
  extraRoots: readonly string[],
): Promise<MissingWorkspaceFile | undefined> {
  try {
    const candidate = await resolveRealWorkspacePath(requestedPath, undefined, {
      allowMissing: true,
      extraRoots,
    });
    try {
      await fs.stat(candidate);
      return undefined;
    } catch (error) {
      const code = errorCode(error);
      if (code !== 'ENOENT' && code !== 'ENOTDIR') return undefined;
    }
    const root = defaultWorkspaceRoot();
    if (!root) return undefined;
    const realRoot = await fs.realpath(root);
    const relativePath = path.relative(realRoot, candidate).split(path.sep).join('/');
    const suggestion = await suggestExistingFile(
      path.basename(candidate),
      conversationId,
      imageOutputDir,
    );
    // A file in an extra root is not under the workspace folder, so the
    // relative form would read `../../renders/x.png`: name the real path there.
    // The comparison is against `/` because `relativePath` is normalized above.
    const shown =
      relativePath === '..' || relativePath.startsWith('../') ? candidate : relativePath;
    return { relativePath: shown, ...(suggestion ? { suggestion } : {}) };
  } catch {
    return undefined;
  }
}

async function resolveSendTarget(
  deps: SendFileDeps,
  requestedPath: string,
  conversationId: string | undefined,
): Promise<{ absolute: string } | { refusal: string }> {
  const extraRoots = deps.extraRoots?.() ?? [];
  const absolute = await resolveFilePath(requestedPath, conversationId, extraRoots);
  if (absolute) return { absolute };
  const missing = await missingWorkspaceFile(
    requestedPath,
    conversationId,
    deps.getConfig?.().image_generation?.output_dir ?? DEFAULT_IMAGE_OUTPUT_DIR,
    extraRoots,
  );
  if (!missing) return { refusal: OUTSIDE_REFUSAL };
  return {
    refusal:
      `Error: no file at ${missing.relativePath}` +
      (missing.suggestion ? ` (did you mean ${missing.suggestion}?)` : ''),
  };
}

async function runSendFile(
  deps: SendFileDeps,
  args: Record<string, unknown>,
  context?: ToolHandlerContext,
): Promise<string> {
  const requestedPath = args['path'];
  const caption = args['caption'];
  if (typeof requestedPath !== 'string' || !requestedPath.trim()) {
    return PATH_REFUSAL;
  }
  // Code points, not UTF-16 code units: the schema's maxLength and
  // Telegram's caption limit are both character counts, and measuring an
  // emoji-heavy caption in code units would refuse text that fits.
  if (caption !== undefined && (typeof caption !== 'string' || codePointLength(caption) > 1024)) {
    return 'Error: caption must be text no longer than 1024 characters.';
  }

  const resolved = await resolveSendTarget(deps, requestedPath, context?.conversationId);
  if ('refusal' in resolved) return resolved.refusal;
  const { absolute } = resolved;

  const secret = secretSendRefusal(absolute, deps.getConfig?.());
  if (secret) return secret;

  const inspected = await inspectFileForDelivery(absolute);
  if (!inspected.ok) {
    return inspected.reason === 'path'
      ? OUTSIDE_REFUSAL
      : `Error: ${fileDeliveryRefusal(inspected)}.`;
  }

  const result = await deps.notifications.deliverFile({
    ...(context?.conversationId ? { conversationId: context.conversationId } : {}),
    text: caption ?? '',
    imagePath: absolute,
  });
  if (result.kind === 'refused') return result.reason;
  if (result.chats === 0) {
    return noRemoteChatDeliveryText(path.basename(absolute), await pathForUser(absolute));
  }
  return `Queued ${path.basename(absolute)} for ${result.chats} remote chat(s).`;
}

export function makeSendFileTool(deps: SendFileDeps): RegisteredTool {
  return {
    definition: {
      type: 'function',
      function: {
        name: 'send_file',
        description:
          "Send a file from the workspace, from a folder listed in `extra_file_roots`, or from this conversation's screenshot directory to the remote chat watching this turn. Use for files produced by other means: Pillow composites, browser screenshots, reports, PDFs, markdown. render_html_to_image, generate_image, upscale_image, image_search, generate_music and generate_video deliver their own output automatically — use send_file for anything else. Send only files you created or the user asked for; the copy persists on Telegram's servers, so never send credentials, keys, or config.",
        parameters: {
          type: 'object',
          properties: {
            path: {
              type: 'string',
              minLength: 1,
              description:
                'Workspace-relative path, or an absolute path inside the workspace, an `extra_file_roots` folder, or this conversation’s screenshot directory.',
            },
            caption: {
              type: 'string',
              maxLength: 1024,
              description: 'Optional caption sent with the file.',
            },
          },
          required: ['path'],
          additionalProperties: false,
        },
      },
    },
    permission: 'fetch',
    handler: (args, context?: ToolHandlerContext) => runSendFile(deps, args, context),
  };
}
