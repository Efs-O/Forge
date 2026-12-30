import * as fs from 'fs/promises';
import * as path from 'path';
import type { RemoteRequestStore } from './RemoteRequestStore';
import type { RemoteChannel, RemoteOutboxRecord } from './types';
import {
  fileDeliveryRefusal,
  validateWorkspaceFileForDelivery,
} from '../util/fileDeliveryValidation';
import { errorCode } from '../util/errorCode';

type SendItemResult = { kind: 'abandoned' } | { kind: 'sent'; ids: string[] | void };

interface RemoteOutboxSenderDeps {
  channel: RemoteChannel;
  store: RemoteRequestStore;
  signal: AbortSignal;
  /** The current split budget; the delivery loop mutates it mid-run. */
  maxMessageChars: () => number;
  workspaceRoot?: string | undefined;
  stillBound: (item: RemoteOutboxRecord) => boolean;
  /** Reports a failure that must not disturb the item's delivery state. */
  report: (message: string) => void;
}

/**
 * Sends one outbox item: a Telegram reply edit chain, a text message, or a
 * media render with its preview fallback. Split off the delivery loop, which
 * owns ordering and failure classification and nothing of the wire format.
 */
export class RemoteOutboxSender {
  constructor(private readonly deps: RemoteOutboxSenderDeps) {}

  async send(item: RemoteOutboxRecord): Promise<SendItemResult> {
    if (item.telegramReply) return this.sendTelegramReply(item, item.telegramReply);
    if (!item.media) {
      if (!this.deps.stillBound(item)) return { kind: 'abandoned' };
      const ids = await this.deps.channel.send(
        item.chatId,
        item.text.slice(0, this.deps.maxMessageChars()),
        {
          signal: this.deps.signal,
          ...(item.speedLine ? { speedLine: item.speedLine } : {}),
        },
      );
      return { kind: 'sent', ids };
    }
    const original = await validateWorkspaceFileForDelivery(
      item.media.workspacePath,
      this.deps.workspaceRoot,
    );
    let chosen = original.ok ? original : undefined;
    let preview = false;
    if (!original.ok && original.reason === 'too-large' && item.media.previewPath) {
      const candidate = await validateWorkspaceFileForDelivery(
        item.media.previewPath,
        this.deps.workspaceRoot,
      );
      if (candidate.ok) {
        chosen = candidate;
        preview = true;
      }
    }
    if (!this.deps.stillBound(item)) return { kind: 'abandoned' };
    if (!chosen) {
      const detail = !original.ok ? ` (${fileDeliveryRefusal(original)})` : '';
      const note = `Forge: the media file could not be attached${detail}. Full file: ${item.media.workspacePath}`;
      const ids = await this.deps.channel.send(
        item.chatId,
        note.slice(0, this.deps.maxMessageChars()),
        { signal: this.deps.signal },
      );
      return { kind: 'sent', ids };
    }
    const caption = preview
      ? `${item.text}\nPreview; full file: ${item.media.workspacePath}`
      : item.text;
    const native =
      item.media.kind === 'video' ? this.deps.channel.sendVideo : this.deps.channel.sendAudio;
    const send = native ?? this.deps.channel.sendDocument;
    if (!send) {
      const ids = await this.deps.channel.send(
        item.chatId,
        `Forge: this transport cannot send ${item.media.kind} files. Full file: ${item.media.workspacePath}`,
        { signal: this.deps.signal },
      );
      return { kind: 'sent', ids };
    }
    await send.call(this.deps.channel, item.chatId, chosen.absolutePath, caption, this.deps.signal);
    // Only now: a throw above keeps the preview for the retry, and the render
    // that went out is the one the owner still has on disk.
    await this.deleteTelegramPreview(item.media.previewPath);
    return { kind: 'sent', ids: undefined };
  }

  private async sendTelegramReply(
    item: RemoteOutboxRecord,
    parts: NonNullable<RemoteOutboxRecord['telegramReply']>,
  ): Promise<SendItemResult> {
    const { editMessage, sendProgress } = this.deps.channel;
    if (!editMessage || !sendProgress) throw new Error('Telegram reply editing is unavailable.');
    const ids: string[] = [];
    for (const [index, part] of parts.entries()) {
      if (!this.deps.stillBound(item)) return { kind: 'abandoned' };
      const options = { signal: this.deps.signal, stopButton: false };
      let id = part.messageId;
      if (id) {
        await editMessage.call(this.deps.channel, item.chatId, id, part.text, options);
      } else {
        id = await sendProgress.call(this.deps.channel, item.chatId, part.text, options);
        if (!id) throw new Error('Telegram did not return a reply message id.');
        await this.deps.store.recordTelegramReplyPart(item.id, index, id);
      }
      ids.push(id);
    }
    return { kind: 'sent', ids };
  }

  /**
   * Delete the `.telegram-preview` copy beside a media render once the send has
   * landed. Nothing archives these: a preview survived even when the original
   * was small enough to send whole, so every oversized render left one behind
   * for good. The path comes out of a persisted store, so it is treated as data
   * — only a workspace-relative file whose own name carries the preview marker
   * is removed — and a failure here never requeues an already-delivered item.
   */
  private async deleteTelegramPreview(previewPath: string | undefined): Promise<void> {
    if (!previewPath || !this.deps.workspaceRoot) return;
    const absolute = path.resolve(this.deps.workspaceRoot, previewPath);
    const relative = path.relative(this.deps.workspaceRoot, absolute);
    if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) return;
    if (!/\.telegram-preview\.[a-z0-9]+$/i.test(path.basename(absolute))) return;
    try {
      await fs.rm(absolute);
    } catch (err) {
      if (errorCode(err) !== 'ENOENT') {
        this.deps.report(`Forge could not delete a Telegram preview: ${String(err)}`);
      }
    }
  }
}
