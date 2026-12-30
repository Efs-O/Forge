import { z } from 'zod';

/**
 * The inbound event contract, in its own module.
 *
 * `types.ts` is the remote type barrel and had reached the lint line limit
 * before the resolved-keyboard affordance could be added to `RemoteChannel`;
 * this block is the one self-contained piece of it (zod only, no other remote
 * imports), so extracting it keeps `types.ts` the single import site for
 * callers while leaving room for the event variants the phases add.
 */

const InboundBaseSchema = z.object({
  channel: z.enum(['fake', 'telegram']),
  providerMessageId: z.string().min(1).max(256),
  senderId: z.string().min(1).max(256),
  chatId: z.string().min(1).max(256),
  chatType: z.enum(['private', 'group', 'channel']),
  receivedAt: z.number().int().nonnegative(),
  chatTitle: z.string().trim().max(256).optional(),
});

const RemoteInboundAttachmentSchema = z.object({
  name: z.string().min(1).max(255),
  mediaType: z.string().min(1).max(128),
  /** Base64 for binary input, UTF-8 for text. Never persisted in remote state. */
  data: z
    .string()
    .min(1)
    .max(14 * 1024 * 1024)
    .optional(),
  providerFileId: z.string().min(1).max(256).optional(),
  /**
   * Telegram's own report of the file's size in bytes, when the update carried
   * one. The download reads it before `getFile`, so a file past Telegram's
   * 20 MB bot limit is refused with its size named instead of fetched.
   */
  fileSize: z.number().int().nonnegative().optional(),
});

export type RemoteInboundAttachment = z.infer<typeof RemoteInboundAttachmentSchema>;

export const RemoteInboundEventSchema = z.discriminatedUnion('kind', [
  InboundBaseSchema.extend({
    kind: z.literal('text'),
    text: z.string(),
    /**
     * The sender's own name, as the transport reports it. Carried only on `text`
     * because that is the event a contact request arrives as, and optional
     * because a channel that does not report one must still produce the event:
     * `/contacts pending` otherwise shows an id that opens no profile.
     */
    senderFirstName: z.string().max(256).optional(),
    senderLastName: z.string().max(256).optional(),
    senderUsername: z.string().max(64).optional(),
    /** Original Telegram message carrying a callback button, when this is a command shortcut. */
    callbackMessageId: z.string().min(1).max(256).optional(),
    attachments: z.array(RemoteInboundAttachmentSchema).max(10).optional(),
    /** Set when the message replies to another; a reply to a session question answers it. */
    replyToMessageId: z.string().min(1).max(256).optional(),
  }),
  /**
   * A voice note. Deliberately NOT a `text` event with an audio attachment:
   * `RemoteInboundAttachment.data` is a string, and putting audio through it
   * would base64-inflate it against a 14 MB cap and then be written back out to
   * a temp file two steps later anyway (§9.2). Only the file id crosses here;
   * the bytes go straight to disk via `downloadAttachmentToFile`.
   */
  InboundBaseSchema.extend({
    kind: z.literal('voice'),
    providerFileId: z.string().min(1).max(256),
    mediaType: z.string().min(1).max(128),
    /**
     * Client-reported clip length. Load-bearing twice over: it rejects an
     * over-long note before a byte is downloaded, and with `receivedAt` it
     * defines the recording window that correlates a spoken command to one
     * pending approval (§22A R1-revised).
     */
    durationMs: z.number().int().nonnegative(),
    /** Set when the note was sent as a reply; wins over the timing heuristic. */
    replyToMessageId: z.string().min(1).max(256).optional(),
    /**
     * Telegram's reported size in bytes; the bridge refuses a note past
     * Telegram's 20 MB bot limit before a byte is downloaded.
     */
    fileSize: z.number().int().nonnegative().optional(),
  }),
  InboundBaseSchema.extend({
    kind: z.literal('action'),
    action: z.enum(['approve', 'deny', 'allow_chat', 'always_project']),
    correlationId: z.string().min(1).max(256),
  }),
  /** Unsupported media event; enum values are echoed in the sender-facing rejection. */
  InboundBaseSchema.extend({
    kind: z.literal('unsupported_media'),
    mediaType: z.enum([
      'live_photo',
      'video',
      'video_note',
      'animation',
      'sticker',
      'audio',
      'location',
      'contact',
      'poll',
    ]),
  }),
  InboundBaseSchema.extend({
    kind: z.literal('contact_action'),
    action: z.enum(['send', 'cancel']),
    correlationId: z.string().regex(/^[A-Za-z0-9_-]{16,48}$/),
    messageId: z.string().min(1).max(256),
  }),
  InboundBaseSchema.extend({
    kind: z.literal('question_action'),
    action: z.enum(['select', 'note', 'next', 'back', 'skip']),
    questionId: z.string().regex(/^[A-Za-z0-9_-]{1,48}$/),
    choice: z.number().int().min(1).max(99).optional(),
    messageId: z.string().min(1).max(256),
  }),
  InboundBaseSchema.extend({
    kind: z.literal('help_action'),
    action: z.enum(['close', 'menu', 'section']),
    helpToken: z.string().max(8),
    sectionKey: z.string().max(8).optional(),
    messageId: z.string().min(1).max(256),
  }),
  InboundBaseSchema.extend({
    kind: z.literal('selection'),
    selectionKind: z.enum(['models', 'conversations', 'workspaces']),
    selectionToken: z.string().regex(/^[A-Za-z0-9_-]{12}$/),
    action: z.enum(['show', 'close', 'select', 'pick', 'noop']),
    page: z.number().int().min(0).max(9).optional(),
    choice: z.number().int().min(0).max(99).optional(),
    index: z.number().int().min(0).max(999).optional(),
    messageId: z.string().min(1).max(256),
  }),
  InboundBaseSchema.extend({
    kind: z.literal('job_action'),
    index: z.number().int().min(0).max(99_999_999),
    hash: z.string().regex(/^[a-f0-9]{8}$/),
    action: z.enum(['show', 'r', 'p', 'u', 'c', 'd', 'D', 'l']),
    messageId: z.string().min(1).max(256),
  }),
  InboundBaseSchema.extend({
    kind: z.literal('queue_action'),
    requestId: z.string().min(1).max(60).optional(),
    all: z.boolean().optional(),
    messageId: z.string().min(1).max(256),
  }),
  InboundBaseSchema.extend({
    kind: z.literal('agent_ask_action'),
    agentKind: z.enum(['claude', 'codex', 'copilot']),
  }),
  /** Inline Stop callbacks resolve by message; reply-keyboard taps resolve by bound chat. */
  InboundBaseSchema.extend({
    kind: z.literal('stop_action'),
    source: z.enum(['bubble', 'control', 'keyboard']).default('bubble'),
    messageId: z.string().min(1).max(256).optional(),
    control: z.boolean().optional(),
  }),
  InboundBaseSchema.extend({
    kind: z.literal('send_now_action'),
    requestId: z.string().regex(/^[0-9a-f-]{36}$/),
    messageId: z.string().min(1).max(256),
  }),
]);

export type RemoteInboundEvent = z.infer<typeof RemoteInboundEventSchema>;

/** Channel eligible for the remote-origin history badge. Derive it from the
 * inbound event union so channel renames fail at compile time; retired or
 * unsupported bindings produce no badge.
 */
export type RemoteOriginChannel = Extract<RemoteInboundEvent['channel'], 'telegram'>;
