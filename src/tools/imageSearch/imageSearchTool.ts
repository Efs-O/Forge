import * as fs from 'fs/promises';
import * as vscode from 'vscode';
import type { ForgeConfig, ImageSearchConfig } from '../../config/types';
import type { ChatAttachmentRef, ChatMessage } from '../../llm/types';
import { formatThumbnailLine } from '../toolResultView';
import { noRemoteChatDeliveryText } from '../noRemoteChatText';
import type { UserNotificationService } from '../../sidebar/UserNotificationService';
import { MAX_VIEW_IMAGE_BYTES, mimeFromHeader } from '../imageTool';
import type { RegisteredTool, ToolHandlerContext } from '../ToolRegistry';
import { PER_COMPUTER_SECRET_HINT } from '../../util/secretHint';
import { defaultWorkspaceRoot as getDefaultWorkspaceRoot } from '../../util/WorkspacePaths';
import { downloadThumbnails, pickThumbnails, type ThumbnailCandidate } from './imageThumbnails';
import { uploadTemporaryImage } from './litterboxUpload';
import {
  formatLensResults,
  LENS_SEARCH_TYPES,
  lensThumbnailCandidates,
  searchLens,
  type LensSearchType,
} from './serpApiLens';
import { formatYandexResults, searchYandex, yandexThumbnailCandidates } from './yandexImages';

const IMAGE_SEARCH_ENGINES = ['google_lens', 'yandex'] as const;
type ImageSearchEngine = (typeof IMAGE_SEARCH_ENGINES)[number];

/** Litterbox keeps files 1 h; reuse an upload only well inside that. */
const UPLOAD_REUSE_MS = 50 * 60 * 1000;

const URL_NO_MATCHES_HINT =
  'The engine may not have been able to fetch that URL (hosts such as Wikimedia block crawlers). Retry with the image saved locally and passed as a file.';

export interface ImageSearchDeps {
  getConfig: () => ForgeConfig;
  secrets: vscode.SecretStorage | undefined;
  /**
   * Absolute path of a stored chat attachment (`ChatAttachmentStore.resolve`).
   * Absent where no attachment store exists; attachment searches then fail
   * with a message instead of guessing a path.
   */
  resolveAttachment?: (relativePath: string) => string;
  /** Sends thumbnails to the remote chat watching the turn, as generate_image does. */
  notifications?: UserNotificationService;
  /** Injectable for tests. */
  upload?: typeof uploadTemporaryImage;
  searchLens?: typeof searchLens;
  searchYandex?: typeof searchYandex;
  downloadThumbnails?: typeof downloadThumbnails;
  readFile?: (filePath: string) => Promise<Uint8Array>;
  workspaceRoot?: () => string | undefined;
  now?: () => number;
}

interface ImageSource {
  kind: 'attachment' | 'url';
  /** Public URL, or the attachment's store-relative path. */
  ref: string;
  name: string;
}

export function makeImageSearchTool(deps: ImageSearchDeps): RegisteredTool {
  const searchConfig = (): ImageSearchConfig | undefined => deps.getConfig().image_search;
  // Store-relative path -> uploaded URL. In memory only: an upload outliving a
  // window reload is worth one more Litterbox request, not a persistence layer.
  const uploads = new Map<string, { url: string; at: number }>();
  return {
    // Canonical literal: scripts/tool-audit-catalog.mjs extracts it statically.
    definition: {
      type: 'function',
      function: {
        name: 'image_search',
        description:
          'Reverse image search: finds where an image appears online, what it shows, and similar images (thumbnails are shown to the user). Uses the most recent image the user attached unless image_url is given. Each call uses one search from a small monthly quota, so do not repeat a search that already returned results.',
        parameters: {
          type: 'object',
          properties: {
            attachment_index: {
              type: 'integer',
              minimum: 1,
              description:
                '1 = the most recent image the user attached in this conversation, 2 = the one before. Default 1.',
            },
            image_url: {
              type: 'string',
              description:
                'Public http(s) image URL fetchable by crawlers (hosts like Wikimedia, CDNs, or signed URLs may block them; use attachment_index instead when possible so it uses temporary upload).',
            },
            engine: {
              type: 'string',
              enum: [...IMAGE_SEARCH_ENGINES],
              description:
                'yandex (default, ~5 s): pages carrying the image, the largest copies of it, faces, non-Western sites; noisier titles. google_lens (20-60 s, and sometimes returns nothing): use it when you need WHAT the image shows — identification, knowledge, products — or when yandex returns no matches.',
            },
            type: {
              type: 'string',
              enum: [...LENS_SEARCH_TYPES],
              description:
                'google_lens only. exact_matches = the same image elsewhere (find the original); visual_matches = similar images; products = shopping; all = identify it plus web pages and similar images. Default all.',
            },
          },
          additionalProperties: false,
        },
      },
    },
    permission: 'search',
    /** An image-search answer is another machine's description of an image, so it
     *  brings outside content in exactly as `web_fetch` and `web_search` do. */
    untrustedResult: true,
    advertise: () => searchConfig() !== undefined,
    approval: (args) => {
      const config = searchConfig();
      // The gate covers only a local file leaving the machine. A public URL is
      // already public, and an invalid call fails in the handler anyway.
      if (!config?.confirm_upload || args['image_url'] !== undefined) return undefined;
      const index = typeof args['attachment_index'] === 'number' ? args['attachment_index'] : 1;
      return {
        dangerous: false,
        detail: `Upload attached image #${index} to Litterbox (public link, deleted after 1 h) and reverse-search it via SerpApi.`,
      };
    },
    handler: (args, context) => runImageSearch(deps, uploads, searchConfig(), args, context),
  };
}

async function runImageSearch(
  deps: ImageSearchDeps,
  uploads: Map<string, { url: string; at: number }>,
  config: ImageSearchConfig | undefined,
  args: Record<string, unknown>,
  context: ToolHandlerContext | undefined,
): Promise<string> {
  if (!config)
    throw new Error(
      'image_search: not set up on this machine: config.yaml has no image_search block (a reverse image search through SerpApi; see config.example.yaml for the block and the SerpApi key it needs). Do not retry; tell the user it needs setting up.',
    );
  // Yandex is the default for speed; Lens remains available for identification and product queries.
  const engine = parseEnum(args['engine'], IMAGE_SEARCH_ENGINES, 'yandex', 'engine');
  const type = parseEnum(args['type'], LENS_SEARCH_TYPES, 'all', 'type');
  if (engine === 'yandex' && args['type'] !== undefined) {
    throw new Error('image_search: type applies to google_lens only. Drop type for engine yandex.');
  }
  const source = pickSource(args, context?.conversationMessages);

  const apiKey = await deps.secrets?.get(config.secret_key_name);
  if (!apiKey) {
    throw new Error(
      `image_search: no SerpApi key in SecretStorage under "${config.secret_key_name}". ` +
        `Run "Forge: Set Cloud Provider Token" with that key name. ${PER_COMPUTER_SECRET_HINT}`,
    );
  }

  const timeout = AbortSignal.timeout(config.timeout_ms);
  const signal = context?.abortSignal ? AbortSignal.any([context.abortSignal, timeout]) : timeout;
  const now = deps.now ?? Date.now;
  try {
    let imageUrl = source.ref;
    if (source.kind === 'attachment') {
      const cached = uploads.get(source.ref);
      if (cached && now() - cached.at < UPLOAD_REUSE_MS) {
        imageUrl = cached.url;
      } else {
        imageUrl = await uploadAttachment(deps, source, signal);
        uploads.set(source.ref, { url: imageUrl, at: now() });
      }
    }
    const { text, candidates } = await runEngine(
      deps,
      engine,
      { imageUrl, type, apiKey, signal },
      config,
    );
    const resultText = withUrlNoMatchesHint(text, source.kind);
    const thumbnails = pickThumbnails(candidates, config.thumbnails);
    if (!thumbnails.length) return resultText;
    const footer = await saveAndDeliverThumbnails(deps, thumbnails, context, signal, now());
    return `${resultText}\n\n${footer}`;
  } catch (err) {
    if (timeout.aborted && !context?.abortSignal?.aborted) {
      throw new Error(
        `image_search timed out after ${Math.round(config.timeout_ms / 1000)} s ` +
          `(image_search.timeout_ms). Google Lens searches of type "all" can take about a minute; engine yandex is faster.`,
      );
    }
    throw err;
  }
}

function withUrlNoMatchesHint(text: string, kind: ImageSource['kind']): string {
  return kind === 'url' && text.includes('found no matches for this image.')
    ? `${text}\n${URL_NO_MATCHES_HINT}`
    : text;
}

async function runEngine(
  deps: ImageSearchDeps,
  engine: ImageSearchEngine,
  request: { imageUrl: string; type: LensSearchType; apiKey: string; signal: AbortSignal },
  config: ImageSearchConfig,
): Promise<{ text: string; candidates: ThumbnailCandidate[] }> {
  if (engine === 'yandex') {
    const data = await (deps.searchYandex ?? searchYandex)(request);
    return {
      text: formatYandexResults(data, config.max_results),
      candidates: yandexThumbnailCandidates(data),
    };
  }
  const data = await (deps.searchLens ?? searchLens)(request);
  return {
    text: formatLensResults(data, request.type, config.max_results),
    candidates: lensThumbnailCandidates(data),
  };
}

function thumbnailDeliverySummary(
  savedCount: number,
  queued: number,
  chats: number,
  granted: number,
  stopped: string | undefined,
  folder: string,
): string[] {
  const summary: string[] = [];
  // The no-remote-chat sentence already names the folder and says to name it to
  // the user, so the `unsent` line below would have said the same thing twice.
  let folderAlreadyNamed = false;
  if (queued && chats) {
    summary.push(`Sent ${queued} thumbnail(s) to ${chats} remote chat(s).`);
  } else if (granted === 0) {
    summary.push(
      "No thumbnails were queued to a phone: this turn's file-delivery limit is already spent.",
    );
  } else {
    summary.push(
      noRemoteChatDeliveryText(`${savedCount} thumbnail${savedCount === 1 ? '' : 's'}`, folder, {
        plural: savedCount !== 1,
      }),
    );
    folderAlreadyNamed = true;
  }
  const unsent = savedCount - queued;
  if (unsent && !folderAlreadyNamed) {
    summary.push(
      `${unsent} of ${savedCount} thumbnail(s) were not queued to a phone${stopped ? ` — ${stopped}` : ''}. ` +
        `All ${savedCount} are saved under ${folder}; name that folder to the user instead of sending them.`,
    );
  }
  return summary;
}

/** Saves thumbnails and delivers them to a watching remote chat; each photo consumes the conversation's per-turn file budget, and the result reports exactly what was sent. */
async function saveAndDeliverThumbnails(
  deps: ImageSearchDeps,
  thumbnails: readonly ThumbnailCandidate[],
  context: ToolHandlerContext | undefined,
  signal: AbortSignal,
  stamp: number,
): Promise<string> {
  const root = (deps.workspaceRoot ?? defaultWorkspaceRoot)();
  if (!root) return 'Thumbnails were not saved: no workspace folder is open.';
  const { saved, failures } = await (deps.downloadThumbnails ?? downloadThumbnails)(
    thumbnails,
    root,
    { stamp, signal },
  );
  const lines: string[] = [];
  if (saved.length) lines.push(formatThumbnailLine(saved));
  if (failures.length) {
    lines.push(`${failures.length} thumbnail(s) could not be saved: ${failures.join('; ')}`);
  }
  if (!saved.length || !deps.notifications) return lines.join('\n');
  const folder = saved[0].relativePath.replace(/\/[^/]+$/u, '');
  // Reservation happens after the files exist, so a cancelled download charges
  // nothing; a cancellation that lands after it costs unused slots until the
  // next turn, which is the same no-refund rule deliverFile already ships.
  if (signal.aborted) {
    lines.push(
      `Search was cancelled: ${saved.length} thumbnail(s) saved under ${folder}, none queued to a phone.`,
    );
    return lines.join('\n');
  }
  const lease = deps.notifications.reserveFileDeliveries(context?.conversationId, saved.length);
  const withheldByLimit = saved.length - lease.granted;
  // The phone only ever sees the caption, so the withheld count belongs there:
  // a user who gets 1/2 must be able to tell withheld from nonexistent.
  const withheldNote = withheldByLimit
    ? ` (of ${saved.length} saved; ${withheldByLimit} withheld by the per-turn file limit)`
    : '';
  let queued = 0;
  let chats = 0;
  let stopped: string | undefined;
  for (const [index, thumbnail] of saved.entries()) {
    if (index >= lease.granted) break;
    if (signal.aborted) {
      stopped = 'the search was cancelled';
      break;
    }
    const caption = [
      `🔎 ${index + 1}/${lease.granted}${withheldNote} ${thumbnail.title}${thumbnail.source ? ` — ${thumbnail.source}` : ''}`,
      thumbnail.link,
    ]
      .filter(Boolean)
      .join('\n');
    const sent = await lease.deliver({ text: caption, imagePath: thumbnail.absolutePath });
    if (sent.kind !== 'queued') {
      stopped =
        sent.kind === 'stale'
          ? 'this turn ended and its delivery budget was reset'
          : 'the delivery lease ran out';
      break;
    }
    if (sent.chats > 0) {
      queued += 1;
      chats = Math.max(chats, sent.chats);
    }
  }
  // Only a nonzero chat count may be worded as a send: a granted slot that
  // reached nobody is the "no chat is watching" case, not a delivery. A stop
  // that queued nothing is reported by the unsent line below, which names the
  // reason; the reservation-to-first-send span is synchronous, so a lease
  // cannot go stale before its first attempt.
  lines.push(
    ...thumbnailDeliverySummary(saved.length, queued, chats, lease.granted, stopped, folder),
  );
  return lines.join('\n');
}

function defaultWorkspaceRoot(): string | undefined {
  return getDefaultWorkspaceRoot();
}

function parseEnum<T extends string>(
  value: unknown,
  allowed: readonly T[],
  fallback: T,
  name: string,
): T {
  if (value === undefined) return fallback;
  if (typeof value === 'string') {
    const match = allowed.find((entry) => entry === value);
    if (match !== undefined) return match;
  }
  throw new Error(`image_search: ${name} must be one of ${allowed.join(', ')}.`);
}

/** Exported for tests: which image a call means. */
export function pickSource(
  args: Record<string, unknown>,
  messages: readonly ChatMessage[] | undefined,
): ImageSource {
  const url = args['image_url'];
  const index = args['attachment_index'];
  if (url !== undefined) {
    if (index !== undefined) {
      throw new Error(
        'image_search: pass image_url OR attachment_index, not both. Drop attachment_index to search the URL.',
      );
    }
    if (typeof url !== 'string' || !/^https?:\/\/\S+$/iu.test(url.trim())) {
      throw new Error('image_search: image_url must be a public http(s) URL.');
    }
    return { kind: 'url', ref: url.trim(), name: url.trim() };
  }
  if (index !== undefined && (typeof index !== 'number' || !Number.isInteger(index) || index < 1)) {
    throw new Error('image_search: attachment_index must be a whole number, 1 or more.');
  }
  const wanted = index ?? 1;
  const images = attachedImagesNewestFirst(messages);
  if (!images.length) {
    throw new Error(
      'image_search: no image is attached in this conversation. Ask the user to attach one, or pass image_url.',
    );
  }
  const picked = images[wanted - 1];
  if (!picked) {
    throw new Error(
      `image_search: attachment_index ${wanted} is out of range; this conversation has ${images.length} attached image(s).`,
    );
  }
  return { kind: 'attachment', ref: picked.relativePath, name: picked.name };
}

function attachedImagesNewestFirst(
  messages: readonly ChatMessage[] | undefined,
): ChatAttachmentRef[] {
  const images: ChatAttachmentRef[] = [];
  for (const message of [...(messages ?? [])].reverse()) {
    if (message.role !== 'user' || !message.attachments) continue;
    // Within one message, the last-listed file counts as the most recent.
    for (const ref of [...message.attachments].reverse()) {
      if (ref.mediaType.startsWith('image/')) images.push(ref);
    }
  }
  return images;
}

async function uploadAttachment(
  deps: ImageSearchDeps,
  source: ImageSource,
  signal: AbortSignal,
): Promise<string> {
  if (!deps.resolveAttachment) {
    throw new Error(
      'image_search: chat attachments are not stored in this window, so none can be searched.',
    );
  }
  const filePath = deps.resolveAttachment(source.ref);
  const bytes = await (deps.readFile ?? ((file) => fs.readFile(file)))(filePath).catch(
    (err: Error) => {
      throw new Error(
        `image_search: attachment "${source.name}" could not be read: ${err.message}`,
      );
    },
  );
  if (bytes.byteLength > MAX_VIEW_IMAGE_BYTES) {
    throw new Error(
      `image_search: "${source.name}" is ${bytes.byteLength.toLocaleString()} bytes; the limit is ${MAX_VIEW_IMAGE_BYTES.toLocaleString()}.`,
    );
  }
  // Never trust the extension or the recorded media type: the host would
  // publish whatever bytes it is given.
  const mime = mimeFromHeader(bytes);
  if (!mime)
    throw new Error(
      `image_search: attachment "${source.name}" is not a PNG, JPEG, GIF, BMP or WebP image.`,
    );
  return (deps.upload ?? uploadTemporaryImage)({ bytes, filename: source.name, mime, signal });
}
