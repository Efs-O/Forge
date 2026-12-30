import { describe, expect, it } from 'vitest';
import {
  albumPhotoFromUpdate,
  TelegramUpdateSchema,
  telegramUpdateToEvent,
} from '../../src/remote/TelegramInboundMapping';
import { STOP_KEY_LABEL } from '../../src/remote/TelegramStopButton';

function message(overrides: Record<string, unknown>): unknown {
  return {
    update_id: 1,
    message: {
      message_id: 10,
      date: 1_700_000_000,
      chat: { id: 99, type: 'private' },
      from: { id: 123 },
      ...overrides,
    },
  };
}

/**
 * Phase 3: an unhandled media type must produce an event, not `undefined`.
 *
 * `undefined` is what the polling loop reads as "nothing to do", so the cursor
 * advanced and the sender watched their video vanish — the same silent-drop
 * shape the voice note had before it was mapped.
 */
describe('Telegram inbound mapping — unsupported media', () => {
  it('maps a video message to an unsupported_media event', () => {
    expect(
      telegramUpdateToEvent(TelegramUpdateSchema.parse(message({ video: { file_id: 'video-1' } }))),
    ).toMatchObject({
      channel: 'telegram',
      kind: 'unsupported_media',
      mediaType: 'video',
      providerMessageId: '10',
      senderId: '123',
      chatId: '99',
      chatType: 'private',
      receivedAt: 1_700_000_000_000,
    });
  });

  it('maps a live photo to unsupported_media with mediaType live_photo', () => {
    expect(
      telegramUpdateToEvent(
        TelegramUpdateSchema.parse(message({ live_photo: { file_id: 'live-1' } })),
      ),
    ).toMatchObject({ kind: 'unsupported_media', mediaType: 'live_photo' });
  });

  it('names every unsupported type the transport can deliver', () => {
    const cases: Array<[Record<string, unknown>, string]> = [
      [{ video_note: { file_id: 'v' } }, 'video_note'],
      [{ animation: { file_id: 'a' } }, 'animation'],
      [{ sticker: { file_id: 's' } }, 'sticker'],
      [{ audio: { file_id: 'au' } }, 'audio'],
      [{ location: { latitude: 1, longitude: 2 } }, 'location'],
      [{ contact: { phone_number: '1', first_name: 'N' } }, 'contact'],
      [{ poll: { question: 'why' } }, 'poll'],
    ];
    for (const [field, mediaType] of cases) {
      expect(telegramUpdateToEvent(TelegramUpdateSchema.parse(message(field)))).toMatchObject({
        kind: 'unsupported_media',
        mediaType,
      });
    }
  });

  /**
   * The ordering that matters: a captioned video is media, not a text prompt.
   * Accepted as text, Forge would answer a question about a video it never saw.
   */
  it('rejects a captioned video as media rather than accepting it as text', () => {
    expect(
      telegramUpdateToEvent(
        TelegramUpdateSchema.parse(message({ video: { file_id: 'video-2' }, caption: 'look' })),
      ),
    ).toMatchObject({ kind: 'unsupported_media', mediaType: 'video' });
  });

  it('carries the same identity fields a text event carries', () => {
    const event = telegramUpdateToEvent(
      TelegramUpdateSchema.parse(
        message({ sticker: { file_id: 's' }, chat: { id: 7, type: 'group', title: 'Team' } }),
      ),
    );
    expect(event).toMatchObject({
      chatId: '7',
      chatType: 'group',
      chatTitle: 'Team',
      senderId: '123',
      providerMessageId: '10',
    });
  });

  /**
   * A service message sets none of the named media fields, so it stays
   * unmapped instead of drawing a "not supported yet" notice from nobody.
   */
  it('does not mislabel a service message as unsupported media', () => {
    const service = {
      update_id: 2,
      message: {
        message_id: 11,
        date: 1_700_000_000,
        chat: { id: 99, type: 'group' },
        from: { id: 123 },
        new_chat_members: [{ id: 456 }],
      },
    };
    expect(telegramUpdateToEvent(TelegramUpdateSchema.parse(service))).toBeUndefined();
  });

  it('leaves an ordinary empty message unmapped', () => {
    expect(telegramUpdateToEvent(TelegramUpdateSchema.parse(message({})))).toBeUndefined();
  });

  /**
   * A channel post has no `from`. It must stay silent: there is no user to
   * answer, and a rejection would be aimed at an identity that does not exist.
   */
  it('does not reject unhandled media from a message with no sender', () => {
    const post = {
      update_id: 3,
      message: {
        message_id: 12,
        date: 1_700_000_000,
        chat: { id: 500, type: 'channel' },
        video: { file_id: 'video-3' },
      },
    };
    expect(telegramUpdateToEvent(TelegramUpdateSchema.parse(post))).toBeUndefined();
  });

  /** The handled set must keep flowing untouched — Phase 3 adds no regressions. */
  it('leaves text, photo, document, and voice handling unchanged', () => {
    expect(
      telegramUpdateToEvent(TelegramUpdateSchema.parse(message({ text: 'hi' }))),
    ).toMatchObject({ kind: 'text', text: 'hi' });
    expect(
      telegramUpdateToEvent(
        TelegramUpdateSchema.parse(message({ photo: [{ file_id: 'p', file_size: 1 }] })),
      ),
    ).toMatchObject({ kind: 'text', attachments: [{ providerFileId: 'p' }] });
    expect(
      telegramUpdateToEvent(
        TelegramUpdateSchema.parse(
          message({ document: { file_id: 'd', mime_type: 'text/plain' } }),
        ),
      ),
    ).toMatchObject({ kind: 'text', attachments: [{ providerFileId: 'd' }] });
    expect(
      telegramUpdateToEvent(
        TelegramUpdateSchema.parse(
          message({ voice: { file_id: 'v', duration: 2, mime_type: 'audio/ogg' } }),
        ),
      ),
    ).toMatchObject({ kind: 'voice', durationMs: 2000 });
  });

  /** A photo that is also something else is judged by the unhandled field first. */
  it('prefers the unhandled type when a message carries both a live photo and a still', () => {
    expect(
      telegramUpdateToEvent(
        TelegramUpdateSchema.parse(
          message({
            live_photo: { file_id: 'live-2' },
            photo: [{ file_id: 'still-2', file_size: 1 }],
          }),
        ),
      ),
    ).toMatchObject({ kind: 'unsupported_media', mediaType: 'live_photo' });
  });

  /**
   * The same rule on the album helper, which TelegramPolling consults BEFORE
   * this mapper. Telegram sets `photo` beside `live_photo` for backward
   * compatibility, so an album-shaped live photo is exactly the update that must
   * be declined here and handed back to `telegramUpdateToEvent`.
   */
  it('declines an album live_photo instead of buffering its still frame', () => {
    const albumLivePhoto = message({
      live_photo: { file_id: 'live-3' },
      photo: [{ file_id: 'still-3', file_size: 1 }],
      media_group_id: 'g1',
    });
    const parsed = TelegramUpdateSchema.parse(albumLivePhoto);
    expect(albumPhotoFromUpdate(parsed)).toBeUndefined();
    expect(telegramUpdateToEvent(parsed)).toMatchObject({
      kind: 'unsupported_media',
      mediaType: 'live_photo',
    });
  });

  /** An ordinary album photo still buffers — the decline is not a blanket veto. */
  it('buffers an ordinary album photo', () => {
    const parsed = TelegramUpdateSchema.parse(
      message({ photo: [{ file_id: 'p1', file_size: 1 }], media_group_id: 'g1' }),
    );
    expect(albumPhotoFromUpdate(parsed)?.photo.providerFileId).toBe('p1');
  });
});

describe('Telegram inbound mapping — status bubble Stop button', () => {
  function tap(data: string): unknown {
    return {
      update_id: 78,
      callback_query: {
        id: 'cb-1',
        from: { id: 123 },
        data,
        message: { message_id: 55, date: 1_700_000_000, chat: { id: 99, type: 'private' } },
      },
    };
  }

  it('maps the ⏹ Stop tap to a stop_action naming the tapped bubble', () => {
    const parsed = TelegramUpdateSchema.parse(tap('x'));
    expect(telegramUpdateToEvent(parsed)).toEqual({
      channel: 'telegram',
      kind: 'stop_action',
      providerMessageId: 'cb-1',
      senderId: '123',
      chatId: '99',
      chatType: 'private',
      receivedAt: expect.any(Number),
      messageId: '55',
      source: 'bubble',
    });
  });

  it('marks the separate control-row Stop callback for stale-message cleanup', () => {
    const parsed = TelegramUpdateSchema.parse(tap('y'));
    expect(telegramUpdateToEvent(parsed)).toMatchObject({
      kind: 'stop_action',
      messageId: '55',
      control: true,
      source: 'control',
    });
  });

  it('maps the reply-keyboard label to a chat-scoped Stop without a message id', () => {
    const event = telegramUpdateToEvent(
      TelegramUpdateSchema.parse(message({ text: `  ${STOP_KEY_LABEL}  ` })),
    );
    expect(event).toMatchObject({
      kind: 'stop_action',
      source: 'keyboard',
      providerMessageId: '10',
      senderId: '123',
      chatId: '99',
    });
    expect(event).not.toHaveProperty('messageId');
  });

  it('does not read a longer callback that starts with x as Stop', () => {
    const parsed = TelegramUpdateSchema.parse(tap('xy'));
    expect(telegramUpdateToEvent(parsed)?.kind).not.toBe('stop_action');
  });
});

describe('Telegram inbound mapping — approval buttons', () => {
  it('maps the allow-for-chat callback into the shared action decision', () => {
    const callback = {
      update_id: 79,
      callback_query: {
        id: 'cb-allow-chat',
        from: { id: 123 },
        data: `r:${'A'.repeat(24)}`,
        message: { message_id: 56, date: 1_700_000_000, chat: { id: 99, type: 'private' } },
      },
    };
    expect(telegramUpdateToEvent(TelegramUpdateSchema.parse(callback))).toMatchObject({
      kind: 'action',
      action: 'allow_chat',
      correlationId: 'A'.repeat(24),
    });
  });
});

/** A reply to a session question is how a phone answers it without the question id. */
describe('Telegram inbound mapping — replies', () => {
  it('keeps the replied-to message id on a text message, and omits it otherwise', () => {
    const reply = telegramUpdateToEvent(
      TelegramUpdateSchema.parse(message({ text: 'yes', reply_to_message: { message_id: 7 } })),
    );
    expect(reply).toMatchObject({ kind: 'text', text: 'yes', replyToMessageId: '7' });
    const plain = telegramUpdateToEvent(TelegramUpdateSchema.parse(message({ text: 'yes' })));
    expect(plain).not.toHaveProperty('replyToMessageId');
  });
});

describe('Telegram inbound mapping — command suffix', () => {
  it('strips a bot suffix from a leading command only', () => {
    expect(
      telegramUpdateToEvent(
        TelegramUpdateSchema.parse(message({ text: '/tell@forge_bot codex hi' })),
      ),
    ).toMatchObject({ kind: 'text', text: '/tell codex hi' });
    expect(
      telegramUpdateToEvent(TelegramUpdateSchema.parse(message({ text: '/status@forge_bot' }))),
    ).toMatchObject({ kind: 'text', text: '/status' });
    expect(
      telegramUpdateToEvent(TelegramUpdateSchema.parse(message({ text: 'hello @someone' }))),
    ).toMatchObject({ kind: 'text', text: 'hello @someone' });
  });
});

describe('Telegram inbound mapping — media commands', () => {
  it('maps an attached or replied photo to /video as an image attachment', () => {
    const attached = telegramUpdateToEvent(
      TelegramUpdateSchema.parse(
        message({ caption: '/video slow pan', photo: [{ file_id: 'photo-attached' }] }),
      ),
    );
    expect(attached).toMatchObject({
      kind: 'text',
      text: '/video slow pan',
      attachments: [{ mediaType: 'image/jpeg', providerFileId: 'photo-attached' }],
    });
    const replied = telegramUpdateToEvent(
      TelegramUpdateSchema.parse(
        message({
          text: '/video gentle motion',
          reply_to_message: { message_id: 8, photo: [{ file_id: 'photo-replied' }] },
        }),
      ),
    );
    expect(replied).toMatchObject({
      kind: 'text',
      attachments: [{ mediaType: 'image/jpeg', providerFileId: 'photo-replied' }],
    });
  });

  it('maps attached and replied audio documents or voice notes to /music', () => {
    const cases = [
      message({
        caption: '/music make it dreamy',
        audio: { file_id: 'audio-1', mime_type: 'audio/mpeg', file_name: 'track.mp3' },
      }),
      message({
        text: '/music use this melody',
        reply_to_message: {
          message_id: 8,
          voice: { file_id: 'voice-1', duration: 4, mime_type: 'audio/ogg' },
        },
      }),
      message({
        text: '/music keep the rhythm',
        document: {
          file_id: 'document-1',
          file_name: 'voice.ogg',
          mime_type: 'application/octet-stream',
        },
      }),
    ];
    const ids = ['audio-1', 'voice-1', 'document-1'];
    for (const [index, input] of cases.entries()) {
      expect(telegramUpdateToEvent(TelegramUpdateSchema.parse(input))).toMatchObject({
        kind: 'text',
        attachments: [
          { mediaType: expect.stringMatching(/^audio\//u), providerFileId: ids[index] },
        ],
      });
    }
  });

  it('still rejects audio sent without /music', () => {
    expect(
      telegramUpdateToEvent(
        TelegramUpdateSchema.parse(
          message({ audio: { file_id: 'audio-1', mime_type: 'audio/mpeg' }, caption: 'listen' }),
        ),
      ),
    ).toMatchObject({ kind: 'unsupported_media', mediaType: 'audio' });
  });
});

/**
 * R-B3 of the 2026-12-30 audit fixes: `file_size` crosses the schema on every
 * media the download can fetch — documents, voice notes, photos (including a
 * reply's photo and an album's) and /music audio — so the download can refuse
 * an over-limit file before `getFile`, with the size named.
 */
describe('Telegram inbound mapping — file sizes', () => {
  it('carries a document file_size onto its attachment', () => {
    const event = telegramUpdateToEvent(
      TelegramUpdateSchema.parse(
        message({ document: { file_id: 'doc-1', file_name: 'notes.txt', file_size: 1234 } }),
      ),
    );
    expect(event?.kind === 'text' && event.attachments?.[0]?.fileSize).toBe(1234);
  });

  it('carries a voice note file_size onto the event', () => {
    const event = telegramUpdateToEvent(
      TelegramUpdateSchema.parse(
        message({ voice: { file_id: 'v-1', duration: 3, file_size: 4096 } }),
      ),
    );
    expect(event).toMatchObject({ kind: 'voice', fileSize: 4096 });
  });

  it('omits fileSize when Telegram did not report one', () => {
    const event = telegramUpdateToEvent(
      TelegramUpdateSchema.parse(message({ voice: { file_id: 'v-2', duration: 1 } })),
    );
    expect(event).toMatchObject({ kind: 'voice' });
    expect(event !== undefined && 'fileSize' in event).toBe(false);
  });

  it('carries the largest photo file_size onto its attachment', () => {
    const event = telegramUpdateToEvent(
      TelegramUpdateSchema.parse(
        message({
          photo: [{ file_id: 'p-small' }, { file_id: 'p-big', file_size: 98765 }],
        }),
      ),
    );
    expect(event?.kind === 'text' && event.attachments?.[0]).toMatchObject({
      name: 'telegram-photo.jpg',
      fileSize: 98765,
    });
  });

  it('carries a reply photo file_size when the reply carries the photo', () => {
    const event = telegramUpdateToEvent(
      TelegramUpdateSchema.parse(
        message({
          text: 'look at this',
          reply_to_message: { message_id: 9, photo: [{ file_id: 'p-1', file_size: 555 }] },
        }),
      ),
    );
    expect(event?.kind === 'text' && event.attachments?.[0]).toMatchObject({ fileSize: 555 });
  });

  it('carries an album photo file_size', () => {
    const album = albumPhotoFromUpdate(
      TelegramUpdateSchema.parse(
        message({ photo: [{ file_id: 'p-1', file_size: 321 }], media_group_id: 'g1' }),
      ),
    );
    expect(album?.photo.fileSize).toBe(321);
  });

  it('carries a /music audio file_size onto its attachment', () => {
    const event = telegramUpdateToEvent(
      TelegramUpdateSchema.parse(
        message({ text: '/music play', audio: { file_id: 'au-1', file_size: 777 } }),
      ),
    );
    expect(event?.kind === 'text' && event.attachments?.[0]).toMatchObject({
      name: 'telegram-audio.mp3',
      fileSize: 777,
    });
  });
});
