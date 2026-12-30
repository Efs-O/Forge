import * as fs from 'fs/promises';
import type { Dirent } from 'fs';
import * as path from 'path';
import { randomUUID } from 'crypto';
import { writeFileAtomic } from '../util/atomicWrite';
import {
  attachmentKind,
  attachmentMediaType,
  MAX_ATTACHMENT_TOTAL_BYTES,
  MAX_ATTACHMENTS_PER_PROMPT,
} from '../chat/attachmentLimits';
import type { AttachmentData } from '../sidebar/messageBridge';
import { isTextMediaType } from './TelegramInboundMapping';
import { mimeFromHeader } from '../tools/imageTool';
import type { RemoteAttachmentReference, RemoteInboundAttachment } from './types';
import { extractPdfText as extractSharedPdfText } from '../documents/index';
import { errorCode } from '../util/errorCode';

const MAX_PDF_BYTES = 10 * 1024 * 1024;
const MAX_REMOTE_AUDIO_BYTES = 20 * 1024 * 1024;
const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
const MAX_TEXT_BYTES = 2 * 1024 * 1024;

/**
 * The byte cap `prepare` enforces for one inbound attachment kind, so a
 * download can refuse an oversized body before it is buffered instead of after
 * (`TelegramDownloads`). A kind the store does not limit at all (unsupported)
 * has no cap here; the download falls back to Telegram's own limit.
 */
export function remoteAttachmentKindCapBytes(name: string, mediaType: string): number | undefined {
  if (mediaType === 'application/pdf') return MAX_PDF_BYTES;
  if (isRemoteMusicAudio(name, mediaType)) return MAX_REMOTE_AUDIO_BYTES;
  const kind = attachmentKind(name, mediaType);
  if (kind === 'image') return MAX_IMAGE_BYTES;
  if (kind === 'text') return MAX_TEXT_BYTES;
  return undefined;
}

/** Owns the remote-only sidecar. Project files are never written by this class. */
export class RemoteAttachmentStore {
  constructor(private readonly workspaceRoot: string) {}

  async save(
    conversationId: string,
    requestId: string,
    attachments: RemoteInboundAttachment[],
  ): Promise<RemoteAttachmentReference[]> {
    if (attachments.length > MAX_ATTACHMENTS_PER_PROMPT)
      throw new Error('at most 10 files are allowed');
    const root = path.join(this.workspaceRoot, '.forge', 'remote-inbox', conversationId, requestId);
    await fs.mkdir(root, { recursive: true });
    let total = 0;
    const refs: RemoteAttachmentReference[] = [];
    for (const attachment of attachments) {
      const prepared = await this.prepare(attachment);
      total += prepared.bytes.length;
      if (total > MAX_ATTACHMENT_TOTAL_BYTES)
        throw new Error('attachments exceed the 25 MiB total limit');
      const extension =
        prepared.kind === 'text' ? '.txt' : extensionFor(prepared.mediaType, prepared.name);
      const filename = `${refs.length + 1}-${randomUUID()}${extension}`;
      const target = path.join(root, filename);
      await writeFileAtomic(target, prepared.bytes, { mode: 0o600 });
      refs.push({
        name: prepared.name,
        mediaType: prepared.mediaType,
        relativePath: path.posix.join(conversationId, requestId, filename),
        bytes: prepared.bytes.length,
      });
    }
    return refs;
  }

  async load(refs: RemoteAttachmentReference[]): Promise<AttachmentData[]> {
    return Promise.all(
      refs.map(async (ref) => {
        const target = path.resolve(this.workspaceRoot, '.forge', 'remote-inbox', ref.relativePath);
        const root = path.resolve(this.workspaceRoot, '.forge', 'remote-inbox') + path.sep;
        if (!target.startsWith(root))
          throw new Error('remote attachment sidecar path escapes its inbox');
        const bytes = await fs.readFile(target);
        return {
          name: ref.name,
          mediaType: ref.mediaType,
          data:
            ref.mediaType.startsWith('image/') || ref.mediaType.startsWith('audio/')
              ? bytes.toString('base64')
              : bytes.toString('utf8'),
        };
      }),
    );
  }

  /** Retention is opt-in configuration for this sidecar only, never project files. */
  async prune(retainDays: number): Promise<void> {
    const inbox = path.join(this.workspaceRoot, '.forge', 'remote-inbox');
    const cutoff = Date.now() - retainDays * 24 * 60 * 60_000;
    let conversations: Dirent[];
    try {
      conversations = await fs.readdir(inbox, { withFileTypes: true });
    } catch (err) {
      if (errorCode(err) === 'ENOENT') return;
      throw err;
    }
    for (const conversation of conversations) {
      if (!conversation.isDirectory()) continue;
      const directory = path.join(inbox, conversation.name);
      try {
        const stat = await fs.stat(directory);
        if (stat.mtimeMs < cutoff) await fs.rm(directory, { recursive: true, force: true });
      } catch (err) {
        // Removed between readdir and here (another window's prune, a workspace
        // delete): there is nothing left to remove, and that is not a failure.
        if (errorCode(err) === 'ENOENT') continue;
        throw err;
      }
    }
  }

  private async prepare(attachment: RemoteInboundAttachment): Promise<{
    name: string;
    mediaType: string;
    kind: 'image' | 'text' | 'audio';
    bytes: Buffer;
  }> {
    if (!attachment.data) throw new Error('attachment payload is unavailable');
    // The channel encodes by the same rule (TelegramDownloads), so `.svg` arrives
    // as UTF-8 and a `.ts` labelled `video/mp2t` as base64.
    const bytes = isTextMediaType(attachment.mediaType)
      ? Buffer.from(attachment.data, 'utf8')
      : Buffer.from(attachment.data, 'base64');
    if (attachment.mediaType === 'application/pdf') {
      if (bytes.length > MAX_PDF_BYTES)
        throw new Error(`${attachment.name} exceeds its 10 MiB limit`);
      const text = await extractPdfText(bytes);
      return {
        name: `${attachment.name}.txt`,
        mediaType: 'text/plain',
        kind: 'text',
        bytes: Buffer.from(text),
      };
    }
    if (isRemoteMusicAudio(attachment.name, attachment.mediaType)) {
      if (bytes.length > MAX_REMOTE_AUDIO_BYTES)
        throw new Error(`${attachment.name} exceeds its 20 MiB music-source limit`);
      return {
        name: attachment.name,
        mediaType: normalizeRemoteAudioType(attachment.name, attachment.mediaType),
        kind: 'audio',
        bytes,
      };
    }
    const kind = attachmentKind(attachment.name, attachment.mediaType);
    if (!kind) throw new Error(`${attachment.name} is unsupported`);
    if (kind === 'image') {
      if (bytes.length > MAX_IMAGE_BYTES)
        throw new Error(`${attachment.name} exceeds its 10 MiB limit`);
      if (mimeFromHeader(bytes) !== attachment.mediaType)
        throw new Error(`${attachment.name} image type does not match its contents`);
    } else if (bytes.length > MAX_TEXT_BYTES) {
      throw new Error(`${attachment.name} exceeds its 2 MiB limit`);
    }
    const mediaType = attachmentMediaType(attachment.name, attachment.mediaType);
    return { name: attachment.name, mediaType, kind, bytes };
  }
}

async function extractPdfText(bytes: Buffer): Promise<string> {
  return extractSharedPdfText(bytes);
}

function extensionFor(mediaType: string, name: string): string {
  const mediaExtension = (
    {
      'image/png': '.png',
      'image/jpeg': '.jpg',
      'image/webp': '.webp',
      'image/gif': '.gif',
      'image/bmp': '.bmp',
      'audio/mpeg': '.mp3',
      'audio/ogg': '.ogg',
      'audio/webm': '.webm',
      'audio/opus': '.opus',
      'audio/mp4': '.m4a',
      'audio/wav': '.wav',
      'audio/flac': '.flac',
      'audio/aac': '.aac',
    } as Record<string, string>
  )[mediaType];
  if (mediaExtension) return mediaExtension;
  const fileExtension = path.extname(name).toLowerCase();
  if (fileExtension in REMOTE_AUDIO_TYPES) return fileExtension;
  return '.bin';
}

const REMOTE_AUDIO_TYPES: Readonly<Record<string, string>> = {
  '.aac': 'audio/aac',
  '.flac': 'audio/flac',
  '.m4a': 'audio/mp4',
  '.mp3': 'audio/mpeg',
  '.oga': 'audio/ogg',
  '.ogg': 'audio/ogg',
  '.opus': 'audio/opus',
  '.wav': 'audio/wav',
  '.webm': 'audio/webm',
};

function isRemoteMusicAudio(name: string, mediaType: string): boolean {
  return mediaType.startsWith('audio/') || path.extname(name).toLowerCase() in REMOTE_AUDIO_TYPES;
}

function normalizeRemoteAudioType(name: string, mediaType: string): string {
  if (mediaType.startsWith('audio/')) return mediaType;
  return REMOTE_AUDIO_TYPES[path.extname(name).toLowerCase()] ?? 'audio/mpeg';
}
