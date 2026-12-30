import { z } from 'zod';
import * as path from 'path';
import type { RemoteInboundEvent } from './types';
import { mapTelegramCallbackQuery } from './telegramCallbackMapping';
import { STOP_KEY_LABEL } from './TelegramStopButton';

/**
 * Bot API update -> `RemoteInboundEvent`, and the media-type guesses that go
 * with it.
 *
 * Split out of `TelegramChannel` because it shares nothing with it: the mapping
 * touches no client state, no token and no socket, and it is where every
 * inbound-shape bug has actually lived -- a voice note silently dropped, a
 * binary attachment decoded as utf8. Testing it needs a JSON object, not a
 * polling loop.
 */

const TelegramFileSchema = z.object({
  file_id: z.string(),
  file_name: z.string().optional(),
  mime_type: z.string().optional(),
  file_size: z.number().int().nonnegative().optional(),
});

const TelegramVoiceSchema = z.object({
  file_id: z.string(),
  duration: z.number().int().nonnegative(),
  mime_type: z.string().optional(),
  file_size: z.number().int().nonnegative().optional(),
});

export const TelegramUpdateSchema = z.object({
  update_id: z.number().int(),
  message: z
    .object({
      message_id: z.number().int(),
      date: z.number().int(),
      text: z.string().optional(),
      caption: z.string().optional(),
      document: TelegramFileSchema.optional(),
      photo: z
        .array(
          z.object({ file_id: z.string(), file_size: z.number().int().nonnegative().optional() }),
        )
        .optional(),
      /**
       * Set on every photo of a Telegram photo *album*. An album is delivered
       * as separate `photo` updates that all share one `media_group_id`; the
       * channel groups them into one multi-image prompt (see
       * `albumPhotoFromUpdate`). A single photo has no group id.
       */
      media_group_id: z.string().optional(),
      /**
       * `duration` is load-bearing, not informational: with `date` it defines
       * the recording window that correlates a spoken command to one pending
       * approval (VOICE_STT_TTS_IMPLEMENTATION_PLAN.md §22A R1-revised; untracked
       * history, git show 45b754ea:docs/VOICE_STT_TTS_IMPLEMENTATION_PLAN.md).
       */
      voice: TelegramVoiceSchema.optional(),
      audio: TelegramFileSchema.extend({
        duration: z.number().int().nonnegative().optional(),
      }).optional(),
      /** An explicit reply always wins over the recording-window heuristic. */
      reply_to_message: z
        .object({
          message_id: z.number().int(),
          document: TelegramFileSchema.optional(),
          audio: TelegramFileSchema.extend({
            duration: z.number().int().nonnegative().optional(),
          }).optional(),
          voice: TelegramVoiceSchema.optional(),
          photo: z
            .array(
              z.object({
                file_id: z.string(),
                file_size: z.number().int().nonnegative().optional(),
              }),
            )
            .optional(),
        })
        .optional(),
      /**
       * Media Forge does not handle, named explicitly so their presence is
       * detectable. Zod strips unknown keys, so a field absent from this schema
       * is invisible — which is exactly how every one of these used to be
       * dropped silently while the cursor still advanced. `contact` is the
       * shared-contact attachment, not the sender's identity.
       */
      live_photo: z.object({ file_id: z.string() }).optional(),
      video: z.object({ file_id: z.string() }).optional(),
      video_note: z.object({ file_id: z.string() }).optional(),
      animation: z.object({ file_id: z.string() }).optional(),
      sticker: z.object({ file_id: z.string() }).optional(),
      location: z.object({ latitude: z.number(), longitude: z.number() }).optional(),
      contact: z
        .object({
          phone_number: z.string(),
          first_name: z.string(),
          last_name: z.string().optional(),
          user_id: z.number().int().optional(),
        })
        .optional(),
      poll: z
        .object({ poll_id: z.string().optional(), question: z.string().optional() })
        .optional(),
      chat: z.object({
        id: z.union([z.number(), z.string()]),
        type: z.string(),
        title: z.string().optional(),
      }),
      /**
       * `first_name` is always present for a user message and `username` when the
       * sender has one: these are what a pending contact request shows the owner,
       * since the numeric id alone opens no profile that hides itself.
       */
      from: z
        .object({
          id: z.union([z.number(), z.string()]),
          first_name: z.string().optional(),
          last_name: z.string().optional(),
          username: z.string().optional(),
        })
        .optional(),
    })
    .optional(),
  callback_query: z
    .object({
      id: z.string(),
      data: z.string().optional(),
      from: z.object({ id: z.union([z.number(), z.string()]) }),
      message: z
        .object({
          message_id: z.number().int(),
          chat: z.object({
            id: z.union([z.number(), z.string()]),
            type: z.string(),
            title: z.string().optional(),
          }),
        })
        .optional(),
    })
    .optional(),
});

export type TelegramCallbackQuery = NonNullable<
  z.infer<typeof TelegramUpdateSchema>['callback_query']
>;

/**
 * Types whose bytes really are text. Everything else is base64: see the note in
 * `downloadAttachment`.
 */
export function isTextMediaType(mediaType: string): boolean {
  return (
    mediaType.startsWith('text/') ||
    mediaType === 'application/json' ||
    mediaType === 'application/xml' ||
    mediaType.endsWith('+json') ||
    mediaType.endsWith('+xml')
  );
}

/**
 * Telegram's `getFile` returns a path but no content type. The extension is all
 * there is, and only the voice formats need to be right -- ffmpeg sniffs the
 * container anyway, so this feeds the audit row rather than the decoder.
 */
export function mediaTypeForPath(filePath: string): string {
  const extension = path.extname(filePath).toLowerCase();
  const known: Record<string, string> = {
    '.oga': 'audio/ogg',
    '.ogg': 'audio/ogg',
    '.opus': 'audio/opus',
    '.m4a': 'audio/mp4',
    '.mp3': 'audio/mpeg',
    '.wav': 'audio/wav',
    '.webm': 'audio/webm',
    '.aac': 'audio/aac',
    '.flac': 'audio/flac',
  };
  return known[extension] ?? 'application/octet-stream';
}

type TelegramMessage = NonNullable<z.infer<typeof TelegramUpdateSchema>['message']>;

function isMusicCommand(message: TelegramMessage): boolean {
  return /^\/music(?:\s|$)/iu.test(
    normalizeTelegramCommand(message.text ?? message.caption ?? '').trimStart(),
  );
}

function isAudioDocument(file: {
  file_name?: string | undefined;
  mime_type?: string | undefined;
}): boolean {
  return (
    file.mime_type?.startsWith('audio/') === true ||
    /\.(mp3|ogg|oga|opus|m4a|wav|flac|aac|webm)$/iu.test(file.file_name ?? '')
  );
}

/** An attachment carried as audio, with the size Telegram reported, when it
 *  reported one: the download refuses an over-limit file before `getFile`. */
interface AudioAttachment {
  name: string;
  mediaType: string;
  providerFileId: string;
  fileSize?: number | undefined;
}

function audioAttachment(
  file: {
    file_id: string;
    file_name?: string | undefined;
    mime_type?: string | undefined;
    file_size?: number | undefined;
  },
  fallbackName: string,
): AudioAttachment {
  const name = file.file_name || fallbackName;
  const extensionType = mediaTypeForPath(name);
  return {
    name,
    mediaType:
      file.mime_type?.startsWith('audio/') === true
        ? file.mime_type
        : extensionType.startsWith('audio/')
          ? extensionType
          : 'audio/mpeg',
    providerFileId: file.file_id,
    ...(file.file_size === undefined ? {} : { fileSize: file.file_size }),
  };
}

function musicAudioAttachment(message: TelegramMessage): AudioAttachment | undefined {
  if (message.audio) return audioAttachment(message.audio, 'telegram-audio.mp3');
  if (message.voice) return audioAttachment(message.voice, 'telegram-voice.ogg');
  if (message.document && isAudioDocument(message.document)) {
    return audioAttachment(message.document, 'telegram-audio.mp3');
  }
  const reply = message.reply_to_message;
  if (reply?.audio) return audioAttachment(reply.audio, 'telegram-audio.mp3');
  if (reply?.voice) return audioAttachment(reply.voice, 'telegram-voice.ogg');
  if (reply?.document && isAudioDocument(reply.document)) {
    return audioAttachment(reply.document, 'telegram-audio.mp3');
  }
  return undefined;
}

function videoStillAttachment(message: TelegramMessage): AudioAttachment | undefined {
  const photo = message.photo?.at(-1) ?? message.reply_to_message?.photo?.at(-1);
  return photo
    ? {
        name: 'telegram-photo.jpg',
        mediaType: 'image/jpeg',
        providerFileId: photo.file_id,
        ...(photo.file_size === undefined ? {} : { fileSize: photo.file_size }),
      }
    : undefined;
}

export function telegramChatType(value: string): RemoteInboundEvent['chatType'] {
  if (value === 'private') return 'private';
  return value === 'channel' ? 'channel' : 'group';
}

/** Return album photos for batching; single photos pass through unchanged.
 * Decline groups carrying unsupported media, including Telegram live photos.
 */
type TelegramUpdateMessage = NonNullable<z.infer<typeof TelegramUpdateSchema>['message']>;

/** The album photo an update carries, with the message it came in. */
export interface TelegramAlbumPhoto {
  name: string;
  mediaType: string;
  providerFileId: string;
  /** Telegram's reported size in bytes; carried so the download can refuse
   *  an over-limit photo before `getFile`. */
  fileSize?: number | undefined;
}

/** A message that carries an album photo. `from` and `media_group_id` are the
 *  fields `albumPhotoFromUpdate` checks before it returns anything, so a caller
 *  handed one of these can read them without asserting. */
export type TelegramAlbumMessage = TelegramUpdateMessage & {
  from: NonNullable<TelegramUpdateMessage['from']>;
  media_group_id: string;
};

export function albumPhotoFromUpdate(
  update: z.infer<typeof TelegramUpdateSchema>,
): { photo: TelegramAlbumPhoto; message: TelegramAlbumMessage } | undefined {
  const message = update.message;
  const from = message?.from;
  const mediaGroupId = message?.media_group_id;
  const photo = message?.photo?.at(-1);
  if (!message || !from || !mediaGroupId || !photo) return undefined;
  if (unsupportedUserMedia(message)) return undefined;
  return {
    photo: {
      name: 'telegram-photo.jpg',
      mediaType: 'image/jpeg',
      providerFileId: photo.file_id,
      ...(photo.file_size === undefined ? {} : { fileSize: photo.file_size }),
    },
    // The two fields the guard above proved, spelled out so the message handed
    // back carries them in its type.
    message: { ...message, from, media_group_id: mediaGroupId },
  };
}

/**
 * The user media Forge cannot handle, in the order they are checked. Ordered
 * and closed rather than a free string: the name is echoed back to the sender,
 * and a bounded set is what keeps the notice honest about what the transport
 * can actually receive.
 */
const UNSUPPORTED_USER_MEDIA = [
  ['live_photo', 'live_photo'],
  ['video', 'video'],
  ['video_note', 'video_note'],
  ['animation', 'animation'],
  ['sticker', 'sticker'],
  ['audio', 'audio'],
  ['location', 'location'],
  ['contact', 'contact'],
  ['poll', 'poll'],
] as const satisfies ReadonlyArray<readonly [string, RemoteUnsupportedMediaEvent['mediaType']]>;

type RemoteUnsupportedMediaEvent = Extract<RemoteInboundEvent, { kind: 'unsupported_media' }>;

/** Identify unsupported user media from explicit media fields; service and empty messages are ignored. */
function unsupportedUserMedia(
  message: NonNullable<z.infer<typeof TelegramUpdateSchema>['message']>,
  allowMusicAudio = false,
): RemoteUnsupportedMediaEvent['mediaType'] | undefined {
  for (const [field, mediaType] of UNSUPPORTED_USER_MEDIA) {
    if (allowMusicAudio && mediaType === 'audio') continue;
    if (message[field as keyof typeof message] !== undefined) return mediaType;
  }
  if (!allowMusicAudio && message.document && isAudioDocument(message.document)) return 'audio';
  return undefined;
}

type TelegramUserMessage = TelegramMessage & { from: NonNullable<TelegramMessage['from']> };

function mapTextOrAttachmentMessage(message: TelegramUserMessage): RemoteInboundEvent {
  const document = message.document;
  const music = isMusicCommand(message);
  const musicAttachment = music ? musicAudioAttachment(message) : undefined;
  const attachment =
    musicAttachment ??
    (document && !isAudioDocument(document)
      ? {
          name: document.file_name ?? 'telegram-document',
          mediaType: document.mime_type ?? 'application/octet-stream',
          providerFileId: document.file_id,
          ...(document.file_size === undefined ? {} : { fileSize: document.file_size }),
        }
      : !music
        ? videoStillAttachment(message)
        : undefined);
  return {
    channel: 'telegram',
    kind: 'text',
    providerMessageId: String(message.message_id),
    senderId: String(message.from.id),
    chatId: String(message.chat.id),
    chatType: telegramChatType(message.chat.type),
    receivedAt: message.date * 1000,
    ...(message.chat.title ? { chatTitle: message.chat.title } : {}),
    ...(message.from.first_name ? { senderFirstName: message.from.first_name } : {}),
    ...(message.from.last_name ? { senderLastName: message.from.last_name } : {}),
    ...(message.from.username ? { senderUsername: message.from.username } : {}),
    text: normalizeTelegramCommand(message.text ?? message.caption ?? ''),
    ...(attachment ? { attachments: [attachment] } : {}),
    ...(message.reply_to_message
      ? { replyToMessageId: String(message.reply_to_message.message_id) }
      : {}),
  };
}

function isTextOrAttachmentMessage(message: TelegramUserMessage): boolean {
  return Boolean(
    message.text !== undefined ||
    message.document ||
    message.photo ||
    (isMusicCommand(message) && (message.audio || message.voice)),
  );
}

export function telegramUpdateToEvent(
  update: z.infer<typeof TelegramUpdateSchema>,
): RemoteInboundEvent | undefined {
  const message = update.message;
  /**
   * Unsupported media is checked before the text/caption branch on purpose.
   * A video with a caption would otherwise satisfy the text condition and be
   * admitted as a text-only prompt, silently discarding the media the user
   * actually sent; the sender would then watch Forge answer a question about a
   * video it never saw. `from` is required so a channel post or service message
   * cannot produce a rejection aimed at a user who is not there.
   */
  if (message?.from) {
    const mediaType = unsupportedUserMedia(message, isMusicCommand(message));
    if (mediaType) {
      return {
        channel: 'telegram',
        kind: 'unsupported_media',
        mediaType,
        providerMessageId: String(message.message_id),
        senderId: String(message.from.id),
        chatId: String(message.chat.id),
        chatType: telegramChatType(message.chat.type),
        receivedAt: message.date * 1000,
        ...(message.chat.title ? { chatTitle: message.chat.title } : {}),
      };
    }
    // Before the text branch: a voice note carries no `text`, so it would
    // otherwise fall through and be dropped while the cursor still advanced.
    if (message.voice && !isMusicCommand(message)) {
      return {
        channel: 'telegram',
        kind: 'voice',
        providerMessageId: String(message.message_id),
        senderId: String(message.from.id),
        chatId: String(message.chat.id),
        chatType: telegramChatType(message.chat.type),
        receivedAt: message.date * 1000,
        ...(message.chat.title ? { chatTitle: message.chat.title } : {}),
        providerFileId: message.voice.file_id,
        ...(message.voice.file_size === undefined ? {} : { fileSize: message.voice.file_size }),
        mediaType: message.voice.mime_type ?? 'audio/ogg',
        durationMs: message.voice.duration * 1000,
        ...(message.reply_to_message
          ? { replyToMessageId: String(message.reply_to_message.message_id) }
          : {}),
      };
    }
    if (message.text?.trim() === STOP_KEY_LABEL && !message.document && !message.photo) {
      return {
        channel: 'telegram',
        kind: 'stop_action',
        source: 'keyboard',
        providerMessageId: String(message.message_id),
        senderId: String(message.from.id),
        chatId: String(message.chat.id),
        chatType: telegramChatType(message.chat.type),
        receivedAt: message.date * 1000,
        ...(message.chat.title ? { chatTitle: message.chat.title } : {}),
      };
    }
    const userMessage: TelegramUserMessage = { ...message, from: message.from };
    if (isTextOrAttachmentMessage(userMessage)) {
      return mapTextOrAttachmentMessage(userMessage);
    }
  }
  return update.callback_query
    ? mapTelegramCallbackQuery(update.callback_query, telegramChatType)
    : undefined;
}

function normalizeTelegramCommand(text: string): string {
  return text.replace(/^(\/[A-Za-z0-9_]+)@[A-Za-z0-9_]+(?=\s|$)/u, '$1');
}
