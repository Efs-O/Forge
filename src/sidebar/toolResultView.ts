/**
 * How a finished tool call is labelled in the transcript. Kept out of
 * ToolDispatch so the presentation rule has one owner and can be tested without
 * the VS Code surface.
 */

/** Tools whose result is noise — the argument is the interesting part. */
const READ_ONLY_TOOLS = new Set([
  'read_file',
  'list_directory',
  'grep_search',
  'code_intel',
  // Keep historical transcripts readable after the LSP family was merged, and
  // after `search_code` was renamed to `grep_search`.
  'get_diagnostics',
  'search_code',
]);

/** `ClankerDenyListRedirect` (`toolApprovalOutcome.ts`): a Clanker chat refused a
 *  deny-listed call on the spot and named the tool to use instead. Written out
 *  here rather than imported because the webview bundles this file;
 *  `PolicyRefusalWording.test.ts` builds the real refusal and checks it matches. */
const CLANKER_REDIRECT = /^Clanker: "[^"]+" was not run: /u;

export function readPathArg(args?: Record<string, unknown>): string | null {
  if (typeof args?.['path'] === 'string') return args['path'];
  // `edit_file` took `file_path` from 2026-11-27; saved chats hold both names.
  if (typeof args?.['file_path'] === 'string') return args['file_path'];
  if (typeof args?.['filepath'] === 'string') return args['filepath'];
  return null;
}

/** True for a result the tool layer reports as a failure or a refusal. The
 *  `unattended:` prefix is `ToolApprovalPolicyDenied` (`toolApprovalOutcome.ts`):
 *  a call a policy stopped while nobody was present is a refusal, not a success,
 *  so the transcript row, the failure streak and the stats must all read it as
 *  one. */
export function isFailureResult(result: string): boolean {
  return (
    result.startsWith('Error:') ||
    result.startsWith('User declined:') ||
    result.startsWith('unattended:') ||
    CLANKER_REDIRECT.test(result)
  );
}

/**
 * True for a call that was refused before its handler ran, so it brought no
 * content in: an unattended policy denial, a card the owner declined, a card
 * nobody answered, or a Clanker redirect.
 *
 * `Error:` is deliberately NOT in this list. A tool that ran and then failed may
 * still have read outside content into its message — a `web_fetch` that fetched
 * a page and then choked on the redirect — so the untrusted flag in
 * `src/tools/exfilTaint.ts` stays fail-closed for it: only a call that never
 * started can be proved to have read nothing.
 */
export function neverRanResult(result: string): boolean {
  return (
    result.startsWith('unattended:') ||
    result.startsWith('User declined:') ||
    result.startsWith('Not run:') ||
    CLANKER_REDIRECT.test(result)
  );
}

/**
 * One-line row label. The full result stays available behind the row's toggle,
 * so this only has to identify the call, never summarise it.
 */
export function resultLabel(toolName: string, result: string, pathArg: string | null): string {
  if (READ_ONLY_TOOLS.has(toolName) && pathArg) return pathArg;
  const firstLine = result.split(/\r?\n/, 1)[0] ?? '';
  const cleaned = firstLine.replace(/\[(file|dir|staged)\]\s*/g, '').trim();
  return cleaned.length > 120 ? `${cleaned.slice(0, 120)}…` : cleaned;
}

/**
 * Tools whose result is prose and should render as Markdown in the transcript.
 * Everything else is verbatim text — file contents, command output, diffs — and
 * rendering those as Markdown misreads them: a `# comment` line in a YAML file
 * became an H1 at the browser's default 2em, which is how a config.yaml read
 * exploded to banner size inside a 12px tool row.
 */
const PROSE_RESULT_TOOLS = new Set([
  'ask_local_agent',
  'ask_agent',
  'ask_user',
  'web_search',
  'image_search',
  'web_fetch',
  'recall',
  'list_memories',
]);

/** True when a finished tool's result should render as Markdown, not verbatim. */
export function rendersAsMarkdown(toolName: string): boolean {
  return PROSE_RESULT_TOOLS.has(toolName);
}

/**
 * How a successful `generate_image` result begins. The tool writes it and the
 * webview reads it back to show a thumbnail, so both halves import it from here
 * rather than each spelling the sentence.
 */
export const GENERATED_IMAGE_PREFIX = 'Generated image saved to ';

const GENERATED_IMAGE_LINE = /^Generated image saved to (.+?\.(?:png|jpe?g|gif|bmp|webp)) \(/i;

/**
 * Workspace-relative, `/`-separated path of the image a `generate_image` call
 * saved, or undefined for any other tool, a failure, or an unrecognised result.
 *
 * Parsed from the result text rather than carried as a separate message field
 * because the text is what the transcript persists: a restored session rebuilds
 * its tool rows from it, and a thumbnail keyed on anything else would vanish on
 * the first reload.
 */
export function generatedImagePath(toolName: string, result: string): string | undefined {
  if (toolName !== 'generate_image' || isFailureResult(result)) return undefined;
  const match = GENERATED_IMAGE_LINE.exec(result);
  const relative = match?.[1];
  if (!relative || relative.startsWith('/') || /^[a-z]:/i.test(relative)) return undefined;
  if (relative.split('/').includes('..')) return undefined;
  return relative;
}

/** How an image-mode `render_html_to_image` result begins. */
export const RENDERED_IMAGE_PREFIX = 'Rendered ';

const RENDERED_IMAGE_LINE = /^Rendered (.+?\.(?:png|jpe?g|gif|bmp|webp)) \(PNG,/imu;

/** Workspace-relative image path saved by image-mode `render_html_to_image`. */
export function renderedImagePath(toolName: string, result: string): string | undefined {
  if (toolName !== 'render_html_to_image' || isFailureResult(result)) return undefined;
  const relative = RENDERED_IMAGE_LINE.exec(result)?.[1];
  const normalized = relative?.replace(/\\/g, '/');
  if (!normalized || normalized.startsWith('/') || /^[a-z]:/iu.test(normalized)) return undefined;
  if (normalized.split('/').includes('..')) return undefined;
  return relative;
}

/**
 * Absolute screenshot path a browser or desktop capture saved, parsed from its
 * final result line. Unlike generated images, screenshots live outside the
 * workspace under the user's Forge directory.
 */
export function screenshotPath(toolName: string, result: string): string | undefined {
  if (
    (toolName !== 'browser_screenshot' && toolName !== 'desktop_capture') ||
    isFailureResult(result)
  ) {
    return undefined;
  }
  return /Saved to (.+?\.(?:png|jpe?g|gif|bmp|webp))\.\s*$/iu.exec(result)?.[1];
}

/**
 * How `image_search` lists the thumbnails it saved. Same contract as
 * GENERATED_IMAGE_PREFIX: the tool writes the line, the webview parses it back,
 * and a restored session rebuilds the thumbnails from the persisted text.
 */
export const IMAGE_SEARCH_THUMBNAILS_PREFIX =
  'Thumbnails saved and shown to the user (view_image can open them): ';

/**
 * One entry: a relative, `/`-separated image path, optionally followed by
 * ` <https://…>` — the full-size original the lightbox offers to open in the
 * browser. No drive letters, backslashes or spaces in the path.
 */
const THUMBNAIL_ENTRY =
  /^([^/\\:\s]+(?:\/[^/\\:\s]+)*\.(?:png|jpe?g|gif|bmp|webp))(?: <(https?:\/\/[^\s<>]+)>)?$/iu;
/** Longer originals are dropped from the line: they cost the model tokens. */
const MAX_ORIGINAL_CHARS = 300;

export interface ImageSearchThumbnail {
  path: string;
  original?: string;
}

/** The line `image_search` writes; `imageSearchThumbnails` reads it back. */
export function formatThumbnailLine(
  thumbnails: readonly { relativePath: string; original?: string }[],
): string {
  const entries = thumbnails.map((thumbnail) =>
    thumbnail.original && thumbnail.original.length <= MAX_ORIGINAL_CHARS
      ? `${thumbnail.relativePath} <${thumbnail.original}>`
      : thumbnail.relativePath,
  );
  return `${IMAGE_SEARCH_THUMBNAILS_PREFIX}${entries.join(', ')}`;
}

/** Thumbnails an `image_search` result lists, in order. */
export function imageSearchThumbnails(toolName: string, result: string): ImageSearchThumbnail[] {
  if (toolName !== 'image_search' || isFailureResult(result)) return [];
  const line = result
    .split(/\r?\n/u)
    .find((candidate) => candidate.startsWith(IMAGE_SEARCH_THUMBNAILS_PREFIX));
  if (!line) return [];
  const thumbnails: ImageSearchThumbnail[] = [];
  for (const entry of line.slice(IMAGE_SEARCH_THUMBNAILS_PREFIX.length).split(', ')) {
    const match = THUMBNAIL_ENTRY.exec(entry.trim());
    const path = match?.[1];
    if (!path || path.split('/').includes('..')) continue;
    thumbnails.push({ path, ...(match[2] ? { original: match[2] } : {}) });
  }
  return thumbnails;
}

/** The write-style tools whose result names the file the row should link to. */
const TOUCHED_FILE_TOOLS = new Set(['write_file', 'edit_file', 'format_file']);

/**
 * The absolute path a write-style tool just changed, for the transcript row's open
 * link — moved here from `ToolDispatch.ts` so the rule about which tools count as
 * writes has one owner next to the rest of how a finished call is labelled, and can
 * be tested without the VS Code surface. `resolvePath` is the dispatch's own
 * resolver, so this file stays free of VS Code.
 */
export function touchedFilePath(
  toolName: string,
  result: string,
  args: Record<string, unknown> | undefined,
  resolvePath: (value: string) => string,
): string | null {
  if (isFailureResult(result)) return null;
  if (!TOUCHED_FILE_TOOLS.has(toolName)) return null;
  const rawPath = readPathArg(args);
  return rawPath ? resolvePath(rawPath) : null;
}
