import * as fsp from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { splitTelegramText, TelegramChannel } from '../../src/remote/TelegramChannel';
import { TELEGRAM_OWNER_COMMANDS } from '../../src/remote/telegramCommandMenu';
import {
  parseTelegramSelectionCallback,
  telegramSelectionKeyboard,
} from '../../src/remote/TelegramSelectionPagination';
import { RemoteAttachmentStore } from '../../src/remote/RemoteAttachmentStore';
import { openProgressBubble } from '../../src/remote/remoteProgressOpen';
import { RemoteAgentProgress } from '../../src/remote/RemoteAgentProgress';
import { HELP_SECTIONS, HELP_TEXT } from '../../src/remote/remoteHelpText';
import type {
  EphemeralKind,
  RemoteInboundDisposition,
  RemoteInboundEvent,
} from '../../src/remote/types';

function response(result: unknown): Response {
  return { ok: true, status: 200, json: async () => ({ ok: true, result }) } as Response;
}

/** Every Telegram bubble opens with the gap line; see `telegramBubbleGap.ts`. */
const GAP = '\u2800\n';

describe('TelegramChannel', () => {
  it('replaces a question keyboard in place and accepts a no-change edit', async () => {
    const calls: Array<{ method: string; body: Record<string, unknown> }> = [];
    const channel = new TelegramChannel({
      token: 'secret-token',
      getCursor: () => undefined,
      setCursor: async () => undefined,
      fetch: (async (url: string | URL | Request, init?: RequestInit) => {
        const method = String(url).split('/').at(-1)!;
        const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
        calls.push({ method, body });
        return {
          ok: false,
          status: 400,
          json: async () => ({ ok: false, description: 'Bad Request: message is not modified' }),
        } as Response;
      }) as typeof fetch,
    });

    await expect(
      channel.replaceInlineKeyboard('chat', '42', [[{ text: '✓ A', callbackData: 'q:id:1' }]]),
    ).resolves.toBeUndefined();
    expect(calls).toEqual([
      {
        method: 'editMessageReplyMarkup',
        body: {
          chat_id: 'chat',
          message_id: 42,
          reply_markup: { inline_keyboard: [[{ text: '✓ A', callback_data: 'q:id:1' }]] },
        },
      },
    ]);
  });

  it('registers the contact and group menus when polling starts, and clears the default one', async () => {
    const abort = new AbortController();
    const calls: Array<{ method: string; body: Record<string, unknown> }> = [];
    const channel = new TelegramChannel({
      token: 'secret-token',
      getCursor: () => undefined,
      setCursor: async () => undefined,
      fetch: (async (url: string | URL | Request, init?: RequestInit) => {
        const method = String(url).split('/').at(-1)!;
        calls.push({ method, body: JSON.parse(String(init?.body)) as Record<string, unknown> });
        if (method === 'setMyCommands' || method === 'deleteMyCommands') return response(true);
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(new Error('aborted')), {
            once: true,
          });
        });
      }) as typeof fetch,
    });

    await channel.start(abort.signal);
    // Polling also calls getWebhookInfo and getUpdates; only the menu calls are
    // what this test is about.
    const menuCalls = (): Array<{ method: string; body: Record<string, unknown> }> =>
      calls.filter((call) => call.method === 'setMyCommands' || call.method === 'deleteMyCommands');
    await vi.waitFor(() => expect(menuCalls()).toHaveLength(3));
    // Nothing is paired here, so no owner scope is registered and the old global
    // menu is removed: that is what kept /sleep in front of a contact.
    expect(menuCalls().map((call) => call.method)).toEqual([
      'setMyCommands',
      'setMyCommands',
      'deleteMyCommands',
    ]);
    expect(menuCalls().map((call) => call.body.scope)).toEqual([
      { scope: 'all_private_chats' },
      { scope: 'all_group_chats' },
      { scope: 'default' },
    ]);
    abort.abort();
  });

  /**
   * `HELP_TEXT` is the only place a phone user learns the image rules, so the
   * cap and the size limits must be spelled out there rather than discovered by
   * trial and error.
   */
  it('documents the 10-image album cap and the size limits in /help', () => {
    expect(HELP_TEXT).toContain('up to 10 images');
    expect(HELP_TEXT).toContain('10 MiB');
    expect(HELP_TEXT).toContain('25 MiB');
  });

  /**
   * The session commands must be reachable from the phone, both
   * as native menu entries and in /help. A command nobody can discover is a
   * command that does not exist, and the menu is the only place the alias
   * spelling is shown next to its meaning.
   */
  it('offers /claude, /codex and /copilot in the native command menu', () => {
    for (const command of ['claude', 'codex', 'copilot']) {
      expect(TELEGRAM_OWNER_COMMANDS).toContainEqual(
        expect.objectContaining({
          command,
          description: expect.stringContaining('answer returns here'),
        }),
      );
    }
    expect(TELEGRAM_OWNER_COMMANDS).toContainEqual(
      expect.objectContaining({ command: 'tell', description: expect.stringContaining('one-way') }),
    );
    expect(TELEGRAM_OWNER_COMMANDS).toContainEqual(expect.objectContaining({ command: 'answer' }));
    // C2 owns the order: the everyday nine lead, then the groups, and
    // `telegramCommandMenu.test.ts` pins that. This keeps the list inside
    // Telegram's 100-command cap and free of two names for one command.
    const names = TELEGRAM_OWNER_COMMANDS.map((entry) => entry.command);
    expect(names).toHaveLength(new Set(names).size);
    expect(names.length).toBeLessThanOrEqual(100);
  });

  /** `/help` must show them as a Sessions group and explain the contract. */
  it('documents the session commands in /help under a Sessions section', () => {
    expect(HELP_SECTIONS.has('Sessions')).toBe(true);
    const sessionsLine = HELP_TEXT.split('\n').find((line) => line.startsWith('Sessions:'));
    expect(sessionsLine).toBeDefined();
    expect(sessionsLine).toContain('/claude <msg>');
    expect(sessionsLine).toContain('/codex <msg>');
    expect(sessionsLine).toContain('/copilot <msg>');
    expect(sessionsLine).toContain('/tell <agent> <msg>');
    expect(sessionsLine).toContain('/answer <question-id> <text>');
    const note = HELP_TEXT.split('\n').find((line) =>
      line.includes('/claude, /codex and /copilot'),
    );
    expect(note).toContain('answer here');
    expect(note).toContain('one-way note');
  });

  it('validates Bot API authentication without exposing the token', async () => {
    const channel = new TelegramChannel({
      token: 'secret-token',
      getCursor: () => undefined,
      setCursor: async () => undefined,
      fetch: (async (url: string | URL | Request) => {
        expect(String(url)).toContain('/getMe');
        return response({ id: 1, username: 'forge_bot' });
      }) as typeof fetch,
    });
    await expect(channel.healthCheck()).resolves.toEqual({
      ok: true,
      detail: 'Bot API authentication succeeded.',
    });
  });

  it('advances the durable cursor only after an awaited handled disposition', async () => {
    const abort = new AbortController();
    let polls = 0;
    const fetchMock = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      if (String(url).endsWith('/getUpdates') && polls++ === 0) {
        return response([
          {
            update_id: 41,
            message: {
              message_id: 7,
              date: 10,
              text: 'hello',
              chat: { id: 99, type: 'private' },
              from: { id: 123 },
            },
          },
        ]);
      }
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
      });
    });
    const setCursor = vi.fn(async () => undefined);
    const channel = new TelegramChannel({
      token: 'secret-token',
      getCursor: () => undefined,
      setCursor,
      fetch: fetchMock as typeof fetch,
    });
    channel.onEvent(async (event) => {
      expect(event).toMatchObject({
        channel: 'telegram',
        kind: 'text',
        senderId: '123',
        chatId: '99',
        chatType: 'private',
        text: 'hello',
      });
      return { kind: 'accepted', requestId: 'request' };
    });
    await channel.start(abort.signal);
    await vi.waitFor(() => expect(setCursor).toHaveBeenCalledWith('telegram:update-offset', '42'));
    abort.abort();
  });

  it('leaves a retry update replayable', async () => {
    const abort = new AbortController();
    const fetchMock = vi.fn(async () =>
      response([
        {
          update_id: 5,
          message: {
            message_id: 1,
            date: 1,
            text: 'retry me',
            chat: { id: 2, type: 'private' },
            from: { id: 3 },
          },
        },
      ]),
    );
    const setCursor = vi.fn(async () => undefined);
    const channel = new TelegramChannel({
      token: 'secret-token',
      getCursor: () => undefined,
      setCursor,
      fetch: fetchMock as typeof fetch,
    });
    channel.onEvent(async () => {
      abort.abort();
      return { kind: 'retry', reason: 'disk unavailable' };
    });
    await channel.start(abort.signal);
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalled());
    // absence: a handler that answers `retry` must not commit the cursor, and
    // an absence has no event to await — the poll loop's own backoff timers sit
    // behind this bound, so a later commit would show up here.
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(setCursor).not.toHaveBeenCalled();
  });

  it('tells a queued Telegram prompt how to steer the conversation', async () => {
    const abort = new AbortController();
    let firstPoll = true;
    const acknowledgements: string[] = [];
    const channel = new TelegramChannel({
      token: 'secret-token',
      getCursor: () => undefined,
      setCursor: async () => undefined,
      fetch: (async (url: string | URL | Request, init?: RequestInit) => {
        const method = String(url).split('/').at(-1);
        if (method === 'setMyCommands') return response(true);
        if (method === 'getUpdates' && firstPoll) {
          firstPoll = false;
          return response([
            {
              update_id: 9,
              message: {
                message_id: 4,
                date: 1,
                text: 'follow up',
                chat: { id: 2, type: 'private' },
                from: { id: 3 },
              },
            },
          ]);
        }
        if (method === 'sendMessage') {
          const body = JSON.parse(String(init?.body)) as { text: string };
          acknowledgements.push(body.text);
          abort.abort();
          return response({ message_id: 10 });
        }
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(new Error('aborted')), {
            once: true,
          });
        });
      }) as typeof fetch,
    });
    channel.onEvent(async () => ({ kind: 'queued', requestId: 'r1', position: 2 }));

    await channel.start(abort.signal);
    // The acknowledgement names the position it just assigned, so dropping it
    // needs no second lookup — and no retyping of the prompt.
    await vi.waitFor(() => expect(acknowledgements[0]).toContain('after its current step'));
    expect(acknowledgements[0]).toContain('/drop 2');
  });

  it('arms the queued "got it" acknowledgement for deletion after a fixed window', async () => {
    const abort = new AbortController();
    let firstPoll = true;
    const armed: Array<{ chatId: string; messageIds: string[]; kind: EphemeralKind }> = [];
    const channel = new TelegramChannel({
      token: 'secret-token',
      getCursor: () => undefined,
      setCursor: async () => undefined,
      fetch: (async (url: string | URL | Request, init?: RequestInit) => {
        const method = String(url).split('/').at(-1);
        if (method === 'setMyCommands') return response(true);
        if (method === 'getUpdates' && firstPoll) {
          firstPoll = false;
          return response([
            {
              update_id: 9,
              message: {
                message_id: 4,
                date: 1,
                text: 'follow up',
                chat: { id: 2, type: 'private' },
                from: { id: 3 },
              },
            },
          ]);
        }
        if (method === 'sendMessage') {
          return response({ message_id: 77 });
        }
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(new Error('aborted')), {
            once: true,
          });
        });
      }) as typeof fetch,
    });
    channel.setEphemeralMessageHandler((chatId, messageIds, kind) => {
      armed.push({ chatId, messageIds, kind });
    });
    channel.onEvent(async () => ({ kind: 'queued', requestId: 'r1', position: 2 }));

    await channel.start(abort.signal);
    // The channel reports the acknowledgement kind; the controller owns timing.
    await vi.waitFor(() => expect(armed).toHaveLength(1));
    expect(armed[0]).toEqual({ chatId: '2', messageIds: ['77'], kind: 'queued' });
    abort.abort();
  });

  it('tells a queued Telegram attachment that it runs when the turn ends', async () => {
    const abort = new AbortController();
    let firstPoll = true;
    const acknowledgements: string[] = [];
    const channel = new TelegramChannel({
      token: 'secret-token',
      getCursor: () => undefined,
      setCursor: async () => undefined,
      fetch: (async (url: string | URL | Request, init?: RequestInit) => {
        const method = String(url).split('/').at(-1);
        if (method === 'setMyCommands') return response(true);
        if (method === 'getUpdates' && firstPoll) {
          firstPoll = false;
          return response([
            {
              update_id: 9,
              message: {
                message_id: 4,
                date: 1,
                text: 'look at this',
                chat: { id: 2, type: 'private' },
                from: { id: 3 },
                photo: [{ file_id: 'photo1', file_unique_id: 'u1' }],
              },
            },
          ]);
        }
        if (method === 'sendMessage') {
          const body = JSON.parse(String(init?.body)) as { text: string };
          acknowledgements.push(body.text);
          abort.abort();
          return response({ message_id: 10 });
        }
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(new Error('aborted')), {
            once: true,
          });
        });
      }) as typeof fetch,
    });
    channel.onEvent(async () => ({ kind: 'queued', requestId: 'r1', position: 1 }));

    await channel.start(abort.signal);
    await vi.waitFor(() => expect(acknowledgements[0]).toContain('/drop 1'));
    expect(acknowledgements[0]).toContain('attachments wait for the turn to end');
    expect(acknowledgements[0]).toContain('Send now ends it early');
    expect(acknowledgements[0]).not.toContain('current step');
  });

  it('splits long messages and attaches approval callbacks only to the first chunk', async () => {
    const bodies: Array<Record<string, unknown>> = [];
    const channel = new TelegramChannel({
      token: 'secret-token',
      getCursor: () => undefined,
      setCursor: async () => undefined,
      fetch: (async (_url: string | URL | Request, init?: RequestInit) => {
        bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
        return response({ message_id: 1 });
      }) as typeof fetch,
    });
    await channel.send('chat', 'x'.repeat(5000), { correlationId: 'approval-1' });
    expect(splitTelegramText('x'.repeat(5000)).map((chunk) => chunk.length)).toEqual([4096, 904]);
    expect(bodies).toHaveLength(2);
    expect(bodies[0]).toHaveProperty('reply_markup');
    expect(bodies[1]).not.toHaveProperty('reply_markup');
  });

  it('adds Allow for this chat only to cards carrying an offer', async () => {
    const bodies: Array<Record<string, unknown>> = [];
    const channel = new TelegramChannel({
      token: 'secret-token',
      getCursor: () => undefined,
      setCursor: async () => undefined,
      fetch: (async (_url: string | URL | Request, init?: RequestInit) => {
        bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
        return response({ message_id: bodies.length });
      }) as typeof fetch,
    });
    const correlationId = 'x'.repeat(24);
    await channel.send('chat', 'approval', { correlationId });
    await channel.send('chat', 'approval', { correlationId, approvalAllowChat: true });
    await channel.send('chat', 'approval', {
      correlationId,
      approvalAllowChat: true,
      approvalAlwaysInProject: true,
    });

    const rows = (index: number) =>
      (
        bodies[index]?.['reply_markup'] as {
          inline_keyboard: Array<Array<{ text: string; callback_data: string }>>;
        }
      ).inline_keyboard;
    const labels = (index: number): string[][] =>
      rows(index).map((row) => row.map((button) => button.text));
    // No offer: one row of two buttons, and no empty second row.
    expect(labels(0)).toEqual([['Decline', 'Approve']]);
    // An offer: the two answers that run or refuse THIS call stay together on
    // the first row, and the rule that answers every call after it goes below.
    // Four buttons across one row is what Telegram cuts short on a phone, and
    // `Always in this project` was the longest label of the four.
    expect(labels(1)).toEqual([['Decline', 'Approve'], ['Allow for this chat']]);
    expect(labels(2)).toEqual([
      ['Decline', 'Approve'],
      ['Allow for this chat', 'Always in this project'],
    ]);
    expect(rows(1)[1]![0]?.callback_data).toBe(`r:${correlationId}`);
    expect(rows(2)[1]![1]?.callback_data).toBe(`p:${correlationId}`);
    expect(Buffer.byteLength(rows(1)[1]![0]!.callback_data, 'utf8')).toBeLessThanOrEqual(64);
  });

  it('keeps a surrogate pair whole at the UTF-16 message boundary', () => {
    // Telegram counts UTF-16 units, so a pair cannot join 4,095 units of text: it
    // starts the next part whole instead of losing half of itself.
    const chunks = splitTelegramText(`${'x'.repeat(4095)}\u{1F600}tail`);
    expect(chunks).toEqual([`${'x'.repeat(4095)}`, '\u{1F600}tail']);
    expect(chunks.join('')).toBe(`${'x'.repeat(4095)}\u{1F600}tail`);
  });

  it('sends explicitly requested rich text as Telegram HTML', async () => {
    const bodies: Array<Record<string, unknown>> = [];
    const channel = new TelegramChannel({
      token: 'secret-token',
      getCursor: () => undefined,
      setCursor: async () => undefined,
      fetch: (async (_url: string | URL | Request, init?: RequestInit) => {
        bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
        return response({ message_id: 1 });
      }) as typeof fetch,
    });

    await channel.sendHtml('chat', '<b><u>Forge backend: model</u></b>');
    expect(bodies[0]).toMatchObject({
      text: `${GAP}<b><u>Forge backend: model</u></b>`,
      parse_mode: 'HTML',
    });
  });

  it("rejects approval callback data beyond Telegram's 64-byte limit before sending", async () => {
    const fetchMock = vi.fn(async () => response({ message_id: 1 }));
    const channel = new TelegramChannel({
      token: 'secret-token',
      getCursor: () => undefined,
      setCursor: async () => undefined,
      fetch: fetchMock as typeof fetch,
    });

    await expect(
      channel.send('chat', 'approval', { correlationId: 'x'.repeat(63) }),
    ).rejects.toThrow('approval identifier exceeds');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  /**
   * Phase 1: a resolved approval leaves its row visible as one disabled button
   * naming the outcome, instead of the row vanishing.
   */
  /**
   * The retract path is deliberately unchanged: an unresolved retraction still
   * blanks the keyboard rather than claiming an outcome nobody chose.
   */
  it('retracts an unresolved prompt with an empty keyboard', async () => {
    const calls: Array<{ method: string; body: Record<string, unknown> }> = [];
    const channel = new TelegramChannel({
      token: 'secret-token',
      getCursor: () => undefined,
      setCursor: async () => undefined,
      fetch: (async (url: string | URL | Request, init?: RequestInit) => {
        calls.push({
          method: String(url).split('/').at(-1)!,
          body: JSON.parse(String(init?.body)) as Record<string, unknown>,
        });
        return response({ message_id: 31 });
      }) as typeof fetch,
    });

    await channel.send('chat', 'approval prompt', { correlationId: 'action-3' });
    await channel.retractPrompt('chat', 'action-3');
    expect(calls.at(-1)).toEqual({
      method: 'editMessageReplyMarkup',
      body: { chat_id: 'chat', message_id: 31, reply_markup: { inline_keyboard: [] } },
    });
  });

  it('greys a resolved approval button in place of removing the keyboard', async () => {
    const calls: Array<{ method: string; body: Record<string, unknown> }> = [];
    const channel = new TelegramChannel({
      token: 'secret-token',
      getCursor: () => undefined,
      setCursor: async () => undefined,
      fetch: (async (url: string | URL | Request, init?: RequestInit) => {
        calls.push({
          method: String(url).split('/').at(-1)!,
          body: JSON.parse(String(init?.body)) as Record<string, unknown>,
        });
        return response({ message_id: 77 });
      }) as typeof fetch,
    });

    await channel.resolvePromptKeyboard('chat', 'action-1', ['77'], true);
    expect(calls).toEqual([
      {
        method: 'editMessageReplyMarkup',
        body: {
          chat_id: 'chat',
          message_id: 77,
          reply_markup: { inline_keyboard: [[{ text: 'Approved ✓', disabled: {} }]] },
        },
      },
    ]);
  });

  it('shows a denied outcome and updates every keyboard message of a republished gate', async () => {
    const calls: Array<{ method: string; body: Record<string, unknown> }> = [];
    const channel = new TelegramChannel({
      token: 'secret-token',
      getCursor: () => undefined,
      setCursor: async () => undefined,
      fetch: (async (url: string | URL | Request, init?: RequestInit) => {
        calls.push({
          method: String(url).split('/').at(-1)!,
          body: JSON.parse(String(init?.body)) as Record<string, unknown>,
        });
        return response({ message_id: 1 });
      }) as typeof fetch,
    });

    await channel.resolvePromptKeyboard('chat', 'action-1', ['11', '12'], false);
    expect(
      calls.map(
        (call) => (call.body.reply_markup as { inline_keyboard: unknown[] }).inline_keyboard,
      ),
    ).toEqual([[[{ text: 'Denied ✗', disabled: {} }]], [[{ text: 'Denied ✗', disabled: {} }]]]);
    expect(calls.map((call) => call.body.message_id)).toEqual([11, 12]);
  });

  it('edits a timed-out approval card to say it was not run', async () => {
    const calls: Array<{ method: string; body: Record<string, unknown> }> = [];
    const channel = new TelegramChannel({
      token: 'secret-token',
      getCursor: () => undefined,
      setCursor: async () => undefined,
      fetch: (async (url: string | URL | Request, init?: RequestInit) => {
        calls.push({
          method: String(url).split('/').at(-1)!,
          body: JSON.parse(String(init?.body)) as Record<string, unknown>,
        });
        return response({ message_id: 77 });
      }) as typeof fetch,
    });

    await channel.resolvePromptKeyboard(
      'chat',
      'action-timeout',
      ['77'],
      false,
      undefined,
      'timeout',
    );

    expect(calls).toEqual([
      {
        method: 'editMessageReplyMarkup',
        body: {
          chat_id: 'chat',
          message_id: 77,
          reply_markup: {
            inline_keyboard: [[{ text: 'Timed out — not run', disabled: {} }]],
          },
        },
      },
    ]);
  });

  it('greys the keyboard message the transport remembered, even if the bridge lost it', async () => {
    const calls: Array<{ method: string; body: Record<string, unknown> }> = [];
    const channel = new TelegramChannel({
      token: 'secret-token',
      getCursor: () => undefined,
      setCursor: async () => undefined,
      fetch: (async (url: string | URL | Request, init?: RequestInit) => {
        calls.push({
          method: String(url).split('/').at(-1)!,
          body: JSON.parse(String(init?.body)) as Record<string, unknown>,
        });
        return response({ message_id: 55 });
      }) as typeof fetch,
    });

    // The prompt send is what teaches the transport the message id for a
    // correlation id; the bridge may have lost track of it across a republish.
    await channel.send('chat', 'approval prompt', { correlationId: 'action-9' });
    await channel.resolvePromptKeyboard('chat', 'action-9', [], true);
    expect(calls.at(-1)).toMatchObject({
      method: 'editMessageReplyMarkup',
      body: { message_id: 55 },
    });
  });

  it('the resolved button names the rule choice, not just that it was approved', async () => {
    const calls: Array<{ method: string; body: Record<string, unknown> }> = [];
    const channel = new TelegramChannel({
      token: 'secret-token',
      getCursor: () => undefined,
      setCursor: async () => undefined,
      fetch: (async (url: string | URL | Request, init?: RequestInit) => {
        calls.push({
          method: String(url).split('/').at(-1)!,
          body: JSON.parse(String(init?.body)) as Record<string, unknown>,
        });
        return response({ message_id: 1 });
      }) as typeof fetch,
    });

    await channel.resolvePromptKeyboard(
      'chat',
      'action-allow-chat',
      ['71'],
      true,
      undefined,
      'resolved',
      'allowChat',
    );
    await channel.resolvePromptKeyboard(
      'chat',
      'action-always-project',
      ['72'],
      true,
      undefined,
      'resolved',
      'alwaysProject',
    );
    const textOf = (call: { body: Record<string, unknown> }): string =>
      (
        call.body.reply_markup as {
          inline_keyboard: Array<Array<{ text: string }>>;
        }
      ).inline_keyboard[0]![0]!.text;
    // `Approved ✓` was what both of these used to say, and it is not the fact:
    // each of them wrote a rule that answers every later call, and the receipt
    // still on screen has to say which one.
    expect(calls.map(textOf)).toEqual(['Allowed for this chat ✓', 'Always in this project ✓']);
  });

  it('falls back to clearing the keyboard and reports both failures', async () => {
    const calls: string[] = [];
    const channel = new TelegramChannel({
      token: 'secret-token',
      getCursor: () => undefined,
      setCursor: async () => undefined,
      fetch: (async (url: string | URL | Request) => {
        const method = String(url).split('/').at(-1)!;
        calls.push(method);
        return { ok: false, status: 500, json: async () => ({ ok: false }) } as Response;
      }) as typeof fetch,
    });

    await expect(channel.resolvePromptKeyboard('chat', 'action-1', ['5'], true)).rejects.toThrow(
      /could not be set on message 5.*could not be cleared either/s,
    );
    // Both the resolved edit and the empty-keyboard fallback were attempted.
    expect(calls).toEqual(['editMessageReplyMarkup', 'editMessageReplyMarkup']);
  });

  it('clears the keyboard when only the disabled edit fails', async () => {
    const calls: Array<{ method: string; body: Record<string, unknown> }> = [];
    const channel = new TelegramChannel({
      token: 'secret-token',
      getCursor: () => undefined,
      setCursor: async () => undefined,
      fetch: (async (url: string | URL | Request, init?: RequestInit) => {
        const method = String(url).split('/').at(-1)!;
        const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
        calls.push({ method, body });
        const keyboard = body.reply_markup as { inline_keyboard: unknown[] };
        if (keyboard.inline_keyboard.length > 0) {
          return { ok: false, status: 400, json: async () => ({ ok: false }) } as Response;
        }
        return response(true);
      }) as typeof fetch,
    });

    await expect(channel.resolvePromptKeyboard('chat', 'action-1', ['9'], false)).rejects.toThrow(
      /keyboard cleared instead/,
    );
    expect(calls.map((call) => call.body.reply_markup)).toEqual([
      { inline_keyboard: [[{ text: 'Denied ✗', disabled: {} }]] },
      { inline_keyboard: [] },
    ]);
  });

  /**
   * Phase 3 end to end: an unsupported media update must produce a visible
   * private-chat notice that is armed for transient deletion, and the cursor
   * must still advance (the rejection is the disposition — there is nothing to
   * retry forever).
   */
  it('answers an unsupported media type with an ephemeral notice', async () => {
    const abort = new AbortController();
    let delivered = false;
    const sent: Array<Record<string, unknown>> = [];
    const armed: Array<{ chatId: string; messageIds: string[]; kind: string }> = [];
    const setCursor = vi.fn(async () => undefined);
    const channel = new TelegramChannel({
      token: 'secret-token',
      getCursor: () => undefined,
      setCursor,
      fetch: (async (url: string | URL | Request, init?: RequestInit) => {
        const method = String(url).split('/').at(-1);
        if (method === 'setMyCommands') return response(true);
        if (method === 'sendMessage') {
          sent.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
          abort.abort();
          return response({ message_id: 12 });
        }
        if (method === 'getUpdates' && !delivered) {
          delivered = true;
          return response([
            {
              update_id: 95,
              message: {
                message_id: 8,
                date: 1_700_000_000,
                chat: { id: 99, type: 'private' },
                from: { id: 123 },
                live_photo: { file_id: 'live-1' },
              },
            },
          ]);
        }
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(new Error('aborted')), {
            once: true,
          });
        });
      }) as typeof fetch,
    });
    const seen: RemoteInboundEvent[] = [];
    channel.setEphemeralMessageHandler((chatId, messageIds, kind) => {
      armed.push({ chatId, messageIds, kind });
    });
    channel.onEvent(async (event) => {
      seen.push(event);
      return {
        kind: 'rejected',
        reason: "This media type isn't supported yet: live_photo.",
        ephemeral: true,
      };
    });

    await channel.start(abort.signal);
    await vi.waitFor(() => expect(sent).toHaveLength(1));
    expect(seen[0]).toMatchObject({ kind: 'unsupported_media', mediaType: 'live_photo' });
    expect(sent[0]).toMatchObject({
      chat_id: '99',
      // The apostrophe arrives HTML-escaped: the notice is sent with
      // parse_mode HTML, so any quote in a reason must be escaped or it would
      // break the markup.
      text: `${GAP}<blockquote>ℹ️ This media type isn&#39;t supported yet: live_photo.</blockquote>`,
      parse_mode: 'HTML',
    });
    expect(armed).toEqual([{ chatId: '99', messageIds: ['12'], kind: 'transient' }]);
  });

  /**
   * The cursor must still advance for a rejected unsupported-media update: the
   * notice is the final disposition, so redelivering it would re-notify forever.
   */
  it('advances the cursor past a rejected unsupported media update', async () => {
    const abort = new AbortController();
    let polls = 0;
    const setCursor = vi.fn(async () => undefined);
    const channel = new TelegramChannel({
      token: 'secret-token',
      getCursor: () => undefined,
      setCursor,
      fetch: (async (url: string | URL | Request, init?: RequestInit) => {
        const method = String(url).split('/').at(-1);
        if (method === 'setMyCommands') return response(true);
        if (method === 'sendMessage') return response({ message_id: 1 });
        if (method === 'getUpdates' && polls++ === 0) {
          return response([
            {
              update_id: 96,
              message: {
                message_id: 9,
                date: 1_700_000_000,
                chat: { id: 99, type: 'private' },
                from: { id: 123 },
                sticker: { file_id: 'sticker-1' },
              },
            },
          ]);
        }
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(new Error('aborted')), {
            once: true,
          });
        });
      }) as typeof fetch,
    });
    channel.onEvent(async () => ({
      kind: 'rejected',
      reason: "This media type isn't supported yet: sticker.",
      ephemeral: true,
    }));

    await channel.start(abort.signal);
    await vi.waitFor(() => expect(setCursor).toHaveBeenCalledWith('telegram:update-offset', '97'));
    abort.abort();
  });

  it('sends, edits, and deletes paginated selection messages', async () => {
    const calls: Array<{ method: string; body: Record<string, unknown> }> = [];
    const channel = new TelegramChannel({
      token: 'secret-token',
      getCursor: () => undefined,
      setCursor: async () => undefined,
      fetch: (async (url: string | URL | Request, init?: RequestInit) => {
        calls.push({
          method: String(url).split('/').at(-1)!,
          body: JSON.parse(String(init?.body)) as Record<string, unknown>,
        });
        return response({ message_id: 42 });
      }) as typeof fetch,
    });
    const controls = {
      kind: 'conversations' as const,
      token: 'abcdefghijkl',
      page: 1,
      pageCount: 3,
    };

    await channel.selectionPages.send('chat', 'page two', controls);
    await channel.selectionPages.edit('chat', '42', 'page three', { ...controls, page: 2 });
    await channel.selectionPages.close('chat', '42');

    expect(calls.map((call) => call.method)).toEqual([
      'sendMessage',
      'editMessageText',
      'deleteMessage',
    ]);
    expect(calls[0]!.body).toMatchObject({
      chat_id: 'chat',
      text: `${GAP}page two`,
      reply_markup: {
        inline_keyboard: [
          [
            { text: '‹ Prev', callback_data: 's:abcdefghijkl:c:0' },
            { text: '2 / 3', callback_data: 's:abcdefghijkl:c:z' },
            { text: 'Next ›', callback_data: 's:abcdefghijkl:c:2' },
          ],
          [{ text: '✕ Close', callback_data: 's:abcdefghijkl:c:x' }],
        ],
      },
    });
    expect(calls[1]!.body).toMatchObject({ message_id: 42, text: `${GAP}page three` });
    expect(calls[2]!.body).toEqual({ chat_id: 'chat', message_id: 42 });
  });

  it('deletes a message via the public deleteMessage affordance', async () => {
    const calls: Array<{ method: string; body: Record<string, unknown> }> = [];
    const channel = new TelegramChannel({
      token: 'secret-token',
      getCursor: () => undefined,
      setCursor: async () => undefined,
      fetch: (async (url: string | URL | Request, init?: RequestInit) => {
        const method = String(url).split('/').at(-1)!;
        calls.push({ method, body: JSON.parse(String(init?.body)) as Record<string, unknown> });
        return response({ ok: true });
      }) as typeof fetch,
    });

    await channel.deleteMessage('chat', '42');
    expect(calls).toEqual([{ method: 'deleteMessage', body: { chat_id: 'chat', message_id: 42 } }]);
  });

  it('encodes and strictly parses selection callbacks within Telegram limits', () => {
    const keyboard = telegramSelectionKeyboard({
      kind: 'models',
      token: 'abcdefghijkl',
      page: 0,
      pageCount: 2,
      pickIndexes: [0, 1],
    });
    const pick = keyboard.inline_keyboard[0]![0]!.callback_data;
    const next = keyboard.inline_keyboard[1]![2]!.callback_data;
    const close = keyboard.inline_keyboard[2]![0]!.callback_data;
    expect(parseTelegramSelectionCallback(pick)).toEqual({
      kind: 'models',
      token: 'abcdefghijkl',
      action: 'pick',
      index: 0,
    });
    expect(Buffer.byteLength(next, 'utf8')).toBeLessThanOrEqual(64);
    expect(parseTelegramSelectionCallback(next)).toEqual({
      kind: 'models',
      token: 'abcdefghijkl',
      action: 'show',
      page: 1,
    });
    expect(parseTelegramSelectionCallback(close)).toEqual({
      kind: 'models',
      token: 'abcdefghijkl',
      action: 'close',
    });
    expect(parseTelegramSelectionCallback('s:bad-token:m:1')).toBeUndefined();
    expect(parseTelegramSelectionCallback('a:approval')).toBeUndefined();
  });

  it('accepts two-digit selection pages so paging is not tied to the list cap (C7)', () => {
    expect(parseTelegramSelectionCallback('s:abcdefghijkl:m:9')).toEqual({
      kind: 'models',
      token: 'abcdefghijkl',
      action: 'show',
      page: 9,
    });
    expect(parseTelegramSelectionCallback('s:abcdefghijkl:m:10')).toEqual({
      kind: 'models',
      token: 'abcdefghijkl',
      action: 'show',
      page: 10,
    });
    // Three digits are out of range: the page alternative stops at two.
    expect(parseTelegramSelectionCallback('s:abcdefghijkl:m:100')).toBeUndefined();
  });

  it('renders profile choices as selectable Telegram buttons', async () => {
    const calls: Array<{ method: string; body: Record<string, unknown> }> = [];
    const channel = new TelegramChannel({
      token: 'secret-token',
      getCursor: () => undefined,
      setCursor: async () => undefined,
      fetch: (async (url: string | URL | Request, init?: RequestInit) => {
        calls.push({
          method: String(url).split('/').at(-1)!,
          body: JSON.parse(String(init?.body)) as Record<string, unknown>,
        });
        return response({ message_id: 42 });
      }) as typeof fetch,
    });
    const controls = { kind: 'models' as const, token: 'abcdefghijkl', page: 0, pageCount: 1 };

    await channel.selectionPages.sendChoices?.(
      'chat',
      'Choose profile',
      [
        { label: 'No profile', value: 0 },
        { label: '@audit', value: 1 },
      ],
      controls,
    );

    expect(calls[0]?.body).toMatchObject({
      text: `${GAP}Choose profile`,
      reply_markup: {
        inline_keyboard: [
          [{ text: 'No profile', callback_data: 's:abcdefghijkl:m:p0' }],
          [{ text: '@audit', callback_data: 's:abcdefghijkl:m:p1' }],
          [{ text: '✕ Close', callback_data: 's:abcdefghijkl:m:x' }],
        ],
      },
    });
    expect(parseTelegramSelectionCallback('s:abcdefghijkl:m:p1')).toEqual({
      kind: 'models',
      token: 'abcdefghijkl',
      action: 'select',
      choice: 1,
    });
  });

  it('round-trips every selection kind, so a workspace page is not stamped as models', () => {
    for (const kind of ['conversations', 'models', 'workspaces'] as const) {
      const keyboard = telegramSelectionKeyboard({
        kind,
        token: 'abcdefghijkl',
        page: 1,
        pageCount: 3,
      });
      for (const button of keyboard.inline_keyboard.flat()) {
        expect(Buffer.byteLength(button.callback_data, 'utf8')).toBeLessThanOrEqual(64);
        expect(parseTelegramSelectionCallback(button.callback_data)?.kind).toBe(kind);
      }
    }
  });

  it('converts a Telegram selection callback into a strict remote event', async () => {
    const abort = new AbortController();
    const setCursor = vi.fn(async () => undefined);
    let delivered = false;
    const channel = new TelegramChannel({
      token: 'secret-token',
      getCursor: () => undefined,
      setCursor,
      fetch: (async (url: string | URL | Request, init?: RequestInit) => {
        const method = String(url).split('/').at(-1);
        if (method === 'setMyCommands' || method === 'answerCallbackQuery') return response(true);
        if (method === 'getUpdates' && !delivered) {
          delivered = true;
          return response([
            {
              update_id: 77,
              callback_query: {
                id: 'callback-1',
                data: 's:abcdefghijkl:c:1',
                from: { id: 123 },
                message: { message_id: 42, chat: { id: 99, type: 'private' } },
              },
            },
          ]);
        }
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(new Error('aborted')), {
            once: true,
          });
        });
      }) as typeof fetch,
    });
    channel.onEvent(async (event) => {
      expect(event).toMatchObject({
        channel: 'telegram',
        kind: 'selection',
        providerMessageId: 'callback-1',
        senderId: '123',
        chatId: '99',
        selectionKind: 'conversations',
        selectionToken: 'abcdefghijkl',
        action: 'show',
        page: 1,
        messageId: '42',
      });
      abort.abort();
      return { kind: 'handled' };
    });

    await channel.start(abort.signal);
    await vi.waitFor(() => expect(setCursor).toHaveBeenCalledWith('telegram:update-offset', '78'));
  });

  /**
   * Before this mapping existed, a voice-only message matched none of the
   * text/document/photo conditions in `toEvent`, so it produced no event AND
   * still advanced the polling cursor -- the update was consumed and lost with
   * nothing logged. Silent drops are the worst failure shape available here.
   */
  it('maps a voice note to a voice event, with duration and reply id', async () => {
    const abort = new AbortController();
    let delivered = false;
    const seen: unknown[] = [];
    const channel = new TelegramChannel({
      token: 'secret-token',
      getCursor: () => undefined,
      setCursor: async () => undefined,
      fetch: (async (url: string | URL | Request, init?: RequestInit) => {
        const method = String(url).split('/').at(-1);
        if (method === 'setMyCommands') return response(true);
        if (method === 'getUpdates' && !delivered) {
          delivered = true;
          return response([
            {
              update_id: 91,
              message: {
                message_id: 5,
                date: 1_700_000_000,
                chat: { id: 99, type: 'private' },
                from: { id: 123 },
                voice: { file_id: 'voice-abc', duration: 3, mime_type: 'audio/ogg' },
                reply_to_message: { message_id: 4 },
              },
            },
          ]);
        }
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(new Error('aborted')), {
            once: true,
          });
        });
      }) as typeof fetch,
    });
    channel.onEvent(async (event) => {
      seen.push(event);
      abort.abort();
      return { kind: 'handled' };
    });

    await channel.start(abort.signal);
    await vi.waitFor(() => expect(seen).toHaveLength(1));
    expect(seen[0]).toMatchObject({
      channel: 'telegram',
      kind: 'voice',
      providerMessageId: '5',
      senderId: '123',
      chatId: '99',
      providerFileId: 'voice-abc',
      mediaType: 'audio/ogg',
      // Seconds on the wire, milliseconds on the event: the recording window
      // that correlates a spoken command is computed in ms (§22A R1-revised).
      durationMs: 3000,
      replyToMessageId: '4',
    });
  });

  /**
   * The reason a rejected voice note went nowhere has to reach the sender.
   *
   * `acknowledgeDisposition` used to run only for `text`, so every pre-transcription
   * rejection -- voice disabled in config, over the duration limit, oversize --
   * computed a perfectly good reason string and then dropped it. What the sender
   * experienced was a voice note vanishing into nothing, which is exactly what
   * Forge being offline looks like. A user who never wanted voice must be told
   * that, not left guessing.
   */
  it('tells the sender why a voice note was rejected', async () => {
    const abort = new AbortController();
    let delivered = false;
    const sent: Array<Record<string, unknown>> = [];
    const armed: Array<{ chatId: string; messageIds: string[]; kind: string }> = [];
    const channel = new TelegramChannel({
      token: 'secret-token',
      getCursor: () => undefined,
      setCursor: async () => undefined,
      fetch: (async (url: string | URL | Request, init?: RequestInit) => {
        const method = String(url).split('/').at(-1);
        if (method === 'setMyCommands') return response(true);
        if (method === 'sendMessage') {
          sent.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
          abort.abort();
          return response({ message_id: 7 });
        }
        if (method === 'getUpdates' && !delivered) {
          delivered = true;
          return response([
            {
              update_id: 92,
              message: {
                message_id: 6,
                date: 1_700_000_000,
                chat: { id: 99, type: 'private' },
                from: { id: 123 },
                voice: { file_id: 'voice-xyz', duration: 2, mime_type: 'audio/ogg' },
              },
            },
          ]);
        }
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(new Error('aborted')), {
            once: true,
          });
        });
      }) as typeof fetch,
    });
    channel.setEphemeralMessageHandler((chatId, messageIds, kind) => {
      armed.push({ chatId, messageIds, kind });
    });
    channel.onEvent(async () => ({
      kind: 'rejected',
      reason: 'voice input is disabled (set voice.enabled in config)',
      ephemeral: true,
    }));

    await channel.start(abort.signal);
    await vi.waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0]).toMatchObject({
      chat_id: '99',
      text: `${GAP}<blockquote>ℹ️ voice input is disabled (set voice.enabled in config)</blockquote>`,
      parse_mode: 'HTML',
    });
    expect(armed).toEqual([{ chatId: '99', messageIds: ['7'], kind: 'transient' }]);
  });

  /**
   * Host errors are thrown with the prefix already attached (ForgeHostFacade
   * throws "Forge: conversation could not be restored."), and the rejection
   * acknowledgement added a second one, so a failed `/chat` read back as
   * "Forge: Forge: conversation could not be restored."
   */
  it('does not double the Forge prefix on a reason that already carries one', async () => {
    const abort = new AbortController();
    let delivered = false;
    const sent: Array<Record<string, unknown>> = [];
    const channel = new TelegramChannel({
      token: 'secret-token',
      getCursor: () => undefined,
      setCursor: async () => undefined,
      fetch: (async (url: string | URL | Request, init?: RequestInit) => {
        const method = String(url).split('/').at(-1);
        if (method === 'setMyCommands') return response(true);
        if (method === 'sendMessage') {
          sent.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
          abort.abort();
          return response({ message_id: 8 });
        }
        if (method === 'getUpdates' && !delivered) {
          delivered = true;
          return response([
            {
              update_id: 93,
              message: {
                message_id: 9,
                date: 1_700_000_000,
                chat: { id: 99, type: 'private' },
                from: { id: 123 },
                text: '/chat d',
              },
            },
          ]);
        }
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(new Error('aborted')), {
            once: true,
          });
        });
      }) as typeof fetch,
    });
    channel.onEvent(async () => ({
      kind: 'rejected',
      reason: 'Forge: conversation could not be restored.',
    }));

    await channel.start(abort.signal);
    await vi.waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0]).toMatchObject({
      chat_id: '99',
      text: `${GAP}<blockquote>⚠️ conversation could not be restored.</blockquote>`,
      parse_mode: 'HTML',
    });
  });

  /**
   * `downloadAttachment` used to end `bytes.toString('utf8')` for anything that
   * was not an image or a PDF. Decoding arbitrary bytes as utf8 substitutes
   * U+FFFD for every invalid sequence, so the file arrived intact and left
   * corrupted -- with no error anywhere.
   */
  it('base64-encodes binary attachments instead of mangling them as utf8', async () => {
    const binary = Buffer.from([0x00, 0xff, 0xfe, 0x80, 0x7f]);
    const channel = new TelegramChannel({
      token: 'secret-token',
      getCursor: () => undefined,
      setCursor: async () => undefined,
      fetch: (async (url: string | URL | Request) => {
        if (String(url).endsWith('/getFile')) return response({ file_path: 'voice/a.oga' });
        return {
          ok: true,
          status: 200,
          // Buffer.from(array) is pool-allocated, so `.buffer` carries an
          // offset; copy it out or the test reads someone else's bytes.
          arrayBuffer: async () => new Uint8Array(binary).buffer,
        } as Response;
      }) as typeof fetch,
    });
    const result = await channel.downloadAttachment({
      name: 'a.oga',
      mediaType: 'audio/ogg',
      providerFileId: 'f1',
    });
    expect(Buffer.from(result.data!, 'base64')).toEqual(binary);
  });
});

describe('TelegramChannel retry bound', () => {
  it('gives up on an update that always throws instead of redelivering it forever', async () => {
    const abort = new AbortController();
    let cursor: string | undefined;
    let handled = 0;
    const sent: string[] = [];
    const update = {
      update_id: 7,
      message: {
        message_id: 1,
        chat: { id: 42, type: 'private' },
        from: { id: 42, is_bot: false },
        text: '/chat 1',
        date: 0,
      },
    };
    const channel = new TelegramChannel({
      token: 'secret-token',
      getCursor: () => cursor,
      setCursor: async (_key, value) => {
        cursor = value;
      },
      fetch: (async (url: string | URL | Request, init?: RequestInit) => {
        const method = String(url).split('/').at(-1)!;
        const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
        if (method === 'setMyCommands') return response(true);
        if (method === 'sendMessage') {
          sent.push(String(body.text));
          return response({ message_id: 99 });
        }
        if (method === 'getUpdates') {
          // Telegram redelivers until the offset moves past the update.
          if (Number(body.offset ?? 0) > update.update_id) {
            return new Promise<Response>((_resolve, reject) => {
              init?.signal?.addEventListener('abort', () => reject(new Error('aborted')), {
                once: true,
              });
            });
          }
          return response([update]);
        }
        return response(true);
      }) as typeof fetch,
    });

    channel.onEvent(async () => {
      handled += 1;
      throw new Error('conversation could not be restored');
    });
    await channel.start(abort.signal);
    await vi.waitFor(() => expect(cursor).toBe('8'));
    abort.abort();

    expect(handled).toBe(3);
    expect(sent.at(-1)).toContain('conversation could not be restored');
  });
});

/**
 * A Telegram photo album is delivered as separate `photo` updates sharing a
 * `media_group_id`. Without buffering, an album of N becomes N queued prompts.
 * These tests pin the merge: one batch of album photos is one multi-image event,
 * the cap is enforced with a notice, the offset advances per photo, and a
 * non-album message after an album is not dropped or reordered.
 */
describe('TelegramChannel photo albums', () => {
  function photoUpdate(
    updateId: number,
    messageId: number,
    fileId: string,
    groupId: string,
    text?: string,
  ) {
    return {
      update_id: updateId,
      message: {
        message_id: messageId,
        date: 1_700_000_000,
        chat: { id: 99, type: 'private' },
        from: { id: 123 },
        photo: [{ file_id: fileId, file_size: 100 }],
        ...(groupId ? { media_group_id: groupId } : {}),
        ...(text ? { text } : {}),
      },
    };
  }

  function textUpdate(updateId: number, messageId: number, text: string) {
    return {
      update_id: updateId,
      message: {
        message_id: messageId,
        date: 1_700_000_000,
        chat: { id: 99, type: 'private' },
        from: { id: 123 },
        text,
      },
    };
  }

  /**
   * A live photo inside an album, shaped the way Telegram actually sends it:
   * `live_photo` set AND `photo` set for backward compatibility, sharing the
   * album's `media_group_id`. That combination is what used to slip past the
   * unsupported-media branch, because the album coordinator is consulted first
   * and it keyed only off `photo`.
   */
  function livePhotoUpdate(updateId: number, messageId: number, groupId: string) {
    return {
      update_id: updateId,
      message: {
        message_id: messageId,
        date: 1_700_000_000,
        chat: { id: 99, type: 'private' },
        from: { id: 123 },
        live_photo: { file_id: `live-${messageId}` },
        photo: [{ file_id: `still-${messageId}`, file_size: 100 }],
        ...(groupId ? { media_group_id: groupId } : {}),
      },
    };
  }

  /**
   * Feeds `batches` one `getUpdates` result at a time (in order), returns one
   * empty result so a buffered album can settle, then hangs the long poll.
   * Captures the events the handler sees and every `sendMessage` body the
   * channel sends.
   */
  async function runAlbums(
    batches: unknown[][],
    handler: (event: RemoteInboundEvent) => Promise<RemoteInboundDisposition>,
  ) {
    const abort = new AbortController();
    let poll = 0;
    let returnedEmpty = false;
    const events: RemoteInboundEvent[] = [];
    const sent: Array<Record<string, unknown>> = [];
    const armed: Array<{ chatId: string; messageIds: string[]; kind: string }> = [];
    /** Ordered record of what happened, to prove disposition-before-cursor. */
    const log: string[] = [];
    const setCursor = vi.fn(async () => {
      log.push('setCursor');
    });
    const channel = new TelegramChannel({
      token: 'secret-token',
      getCursor: () => undefined,
      setCursor,
      fetch: (async (url: string | URL | Request, init?: RequestInit) => {
        const method = String(url).split('/').at(-1)!;
        if (method === 'setMyCommands') return response(true);
        if (method === 'sendMessage') {
          log.push('sendMessage');
          sent.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
          return response({ message_id: 1 });
        }
        if (method === 'getUpdates') {
          const batch = batches[poll++];
          if (batch !== undefined) return response(batch);
          if (!returnedEmpty) {
            returnedEmpty = true;
            return response([]);
          }
          return new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener('abort', () => reject(new Error('aborted')), {
              once: true,
            });
          });
        }
        return response(true);
      }) as typeof fetch,
    });
    channel.setEphemeralMessageHandler((chatId, messageIds, kind) => {
      armed.push({ chatId, messageIds, kind });
    });
    channel.onEvent(async (event) => {
      events.push(event);
      return handler(event);
    });
    await channel.start(abort.signal);
    return { abort, events, sent, setCursor, armed, log };
  }

  it('maps a single non-album photo to one event (existing behaviour)', async () => {
    const h = await runAlbums([[photoUpdate(1, 1, 'f1', '')]], async () => ({
      kind: 'accepted',
      requestId: 'r',
    }));
    await vi.waitFor(() => expect(h.events).toHaveLength(1));
    h.abort.abort();
    expect(h.events[0]).toMatchObject({
      kind: 'text',
      providerMessageId: '1',
      attachments: [{ name: 'telegram-photo.jpg', mediaType: 'image/jpeg', providerFileId: 'f1' }],
    });
  });

  it('merges a 2-photo album in one batch into a single event', async () => {
    const h = await runAlbums(
      [[photoUpdate(1, 1, 'f1', 'g1'), photoUpdate(2, 2, 'f2', 'g1')]],
      async () => ({ kind: 'accepted', requestId: 'r' }),
    );
    await vi.waitFor(() => expect(h.events).toHaveLength(1));
    h.abort.abort();
    expect(h.events[0]).toMatchObject({
      kind: 'text',
      providerMessageId: '1',
      attachments: [{ providerFileId: 'f1' }, { providerFileId: 'f2' }],
    });
  });

  /** `count` photos of one album, as one getUpdates batch. */
  function album(count: number): unknown[] {
    return Array.from({ length: count }, (_, i) => photoUpdate(i + 1, i + 1, `f${i + 1}`, 'g1'));
  }
  const fileIds = (count: number) =>
    Array.from({ length: count }, (_, i) => ({ providerFileId: `f${i + 1}` }));

  it('merges a 10-photo album, Telegram maximum, into one event with no overflow notice', async () => {
    const h = await runAlbums([album(10)], async () => ({ kind: 'accepted', requestId: 'r' }));
    await vi.waitFor(() => expect(h.events).toHaveLength(1));
    h.abort.abort();
    expect(h.events[0]).toMatchObject({ kind: 'text', attachments: fileIds(10) });
    expect(h.sent).toHaveLength(0);
  });

  it('caps an 11-photo group at 10 and tells the user the limit', async () => {
    const h = await runAlbums([album(11)], async () => ({ kind: 'accepted', requestId: 'r' }));
    await vi.waitFor(() => expect(h.events).toHaveLength(1));
    await vi.waitFor(() => expect(h.sent).toHaveLength(1));
    h.abort.abort();
    expect(h.events[0]).toMatchObject({ kind: 'text', attachments: fileIds(10) });
    expect(String(h.sent[0]!.text)).toContain('limited to 10 images');
    expect(String(h.sent[0]!.text)).toContain('10 MiB');
    expect(h.armed).toEqual([{ chatId: '99', messageIds: ['1'], kind: 'transient' }]);
  });

  it('does not arm an unmarked rejection acknowledgement', async () => {
    const h = await runAlbums([[textUpdate(1, 1, 'hello')]], async () => ({
      kind: 'rejected',
      reason: 'contact service explanation',
    }));
    await vi.waitFor(() => expect(h.sent).toHaveLength(1));
    h.abort.abort();
    expect(h.armed).toEqual([]);
  });

  it('flushes an album before a following text message in the same batch', async () => {
    const h = await runAlbums(
      [[photoUpdate(1, 1, 'f1', 'g1'), photoUpdate(2, 2, 'f2', 'g1'), textUpdate(3, 3, 'after')]],
      async () => ({ kind: 'accepted', requestId: 'r' }),
    );
    await vi.waitFor(() => expect(h.events).toHaveLength(2));
    h.abort.abort();
    expect(h.events[0]).toMatchObject({
      kind: 'text',
      text: '',
      attachments: [{ providerFileId: 'f1' }, { providerFileId: 'f2' }],
    });
    expect(h.events[1]).toMatchObject({ kind: 'text', text: 'after' });
  });

  it('emits two events, in order, for two different albums in one batch', async () => {
    const h = await runAlbums(
      [
        [
          photoUpdate(1, 1, 'f1', 'gA'),
          photoUpdate(2, 2, 'f2', 'gA'),
          photoUpdate(3, 3, 'f3', 'gB'),
        ],
      ],
      async () => ({ kind: 'accepted', requestId: 'r' }),
    );
    await vi.waitFor(() => expect(h.events).toHaveLength(2));
    h.abort.abort();
    expect(h.events[0]).toMatchObject({
      kind: 'text',
      providerMessageId: '1',
      attachments: [{ providerFileId: 'f1' }, { providerFileId: 'f2' }],
    });
    expect(h.events[1]).toMatchObject({
      kind: 'text',
      providerMessageId: '3',
      attachments: [{ providerFileId: 'f3' }],
    });
  });

  it('commits the album offset after the combined event is handled', async () => {
    const h = await runAlbums(
      [
        [
          photoUpdate(1, 1, 'f1', 'g1'),
          photoUpdate(2, 2, 'f2', 'g1'),
          photoUpdate(3, 3, 'f3', 'g1'),
        ],
      ],
      async () => ({ kind: 'accepted', requestId: 'r' }),
    );
    await vi.waitFor(() => expect(h.events).toHaveLength(1));
    h.abort.abort();
    // The cursor commits only after the combined event is handled.
    expect(h.setCursor).toHaveBeenCalledTimes(1);
    expect(h.setCursor).toHaveBeenLastCalledWith('telegram:update-offset', '4');
  });

  /**
   * Phase 3 blocker, through the real polling + album path rather than the
   * mapper alone. Telegram sends a live photo with `photo` set beside
   * `live_photo` for backward compatibility, and an album update is offered to
   * the album coordinator BEFORE it is mapped. If the coordinator accepted this
   * update, the live photo would be admitted as an ordinary still image and the
   * unsupported_media branch would never run — so a live photo sent alone would
   * get a notice while the same one sent in an album would silently succeed.
   */
  it('rejects an album live_photo as unsupported media instead of a photo attachment', async () => {
    const h = await runAlbums([[livePhotoUpdate(1, 1, 'g1')]], async (event) =>
      event.kind === 'unsupported_media'
        ? {
            kind: 'rejected' as const,
            reason: "This media type isn't supported yet: live_photo.",
            ephemeral: true,
          }
        : { kind: 'accepted' as const, requestId: 'r' },
    );
    await vi.waitFor(() => expect(h.events).toHaveLength(1));
    await vi.waitFor(() => expect(h.sent).toHaveLength(1));
    h.abort.abort();
    expect(h.events[0]).toMatchObject({ kind: 'unsupported_media', mediaType: 'live_photo' });
    // Not buffered as an album attachment: nothing reached the handler as text.
    expect(h.events.some((event) => event.kind === 'text')).toBe(false);
    expect(String(h.sent[0]!.text)).toContain('live_photo');
    expect(h.armed).toEqual([{ chatId: '99', messageIds: ['1'], kind: 'transient' }]);
    // Disposition before cursor: the notice went out before the offset advanced.
    expect(h.log).toEqual(['sendMessage', 'setCursor']);
    expect(h.setCursor).toHaveBeenLastCalledWith('telegram:update-offset', '2');
  });

  /**
   * Documented limit: a mixed album is not rejected as a whole. Ordinary photo
   * members keep working as attachments, and the live-photo member gets its own
   * notice. The album is therefore split around the unsupported member rather
   * than becoming one prompt with the live photo's still frame in it.
   */
  it('handles ordinary album photos while rejecting the live-photo member separately', async () => {
    const h = await runAlbums(
      [[photoUpdate(1, 1, 'f1', 'g1'), livePhotoUpdate(2, 2, 'g1'), photoUpdate(3, 3, 'f3', 'g1')]],
      async (event) =>
        event.kind === 'unsupported_media'
          ? {
              kind: 'rejected' as const,
              reason: "This media type isn't supported yet: live_photo.",
              ephemeral: true,
            }
          : { kind: 'accepted' as const, requestId: 'r' },
    );
    await vi.waitFor(() => expect(h.events).toHaveLength(3));
    h.abort.abort();
    expect(h.events[0]).toMatchObject({
      kind: 'text',
      providerMessageId: '1',
      attachments: [{ providerFileId: 'f1' }],
    });
    expect(h.events[1]).toMatchObject({ kind: 'unsupported_media', mediaType: 'live_photo' });
    expect(h.events[2]).toMatchObject({
      kind: 'text',
      providerMessageId: '3',
      attachments: [{ providerFileId: 'f3' }],
    });
    // Only the live-photo member produced a notice, and every update disposed
    // before its cursor commit.
    expect(h.sent).toHaveLength(1);
    expect(h.log).toEqual(['setCursor', 'sendMessage', 'setCursor', 'setCursor']);
  });

  it('merges an album split across poll batches', async () => {
    const h = await runAlbums(
      [
        [photoUpdate(1, 1, 'f1', 'g1'), photoUpdate(2, 2, 'f2', 'g1')],
        [photoUpdate(3, 3, 'f3', 'g1')],
      ],
      async () => ({ kind: 'accepted', requestId: 'r' }),
    );
    await vi.waitFor(() => expect(h.events).toHaveLength(1));
    h.abort.abort();
    expect(h.events[0]).toMatchObject({
      attachments: [{ providerFileId: 'f1' }, { providerFileId: 'f2' }, { providerFileId: 'f3' }],
    });
  });

  it('rejects an album after repeated handler failures before committing its cursor', async () => {
    const h = await runAlbums([[photoUpdate(1, 1, 'f1', 'g1')]], async () => ({
      kind: 'retry',
      reason: 'album handler failed',
    }));
    await vi.waitFor(() => expect(h.sent).toHaveLength(1));
    h.abort.abort();
    expect(h.events).toHaveLength(3);
    expect(h.sent[0]!.text).toContain('album handler failed');
    expect(h.setCursor).toHaveBeenLastCalledWith('telegram:update-offset', '2');
  });

  it('survives a cursor-commit failure: the album is delivered and the error is surfaced', async () => {
    const abort = new AbortController();
    const onError = vi.fn();
    const events: RemoteInboundEvent[] = [];
    let poll = 0;
    const channel = new TelegramChannel({
      token: 'secret-token',
      getCursor: () => undefined,
      // The durable cursor write fails. The album must still be handled and
      // acknowledged; the failure is reported, not thrown out of the poll loop.
      setCursor: async () => {
        throw new Error('cursor store unavailable');
      },
      onError,
      fetch: (async (url: string | URL | Request, init?: RequestInit) => {
        const method = String(url).split('/').at(-1)!;
        if (method === 'setMyCommands') return response(true);
        if (method === 'getUpdates') {
          // One batch with a single album photo, then an empty response so the
          // buffered album flushes, then hang the long poll.
          const batch = poll;
          poll += 1;
          if (batch === 0) return response([photoUpdate(1, 1, 'f1', 'g1')]);
          if (batch === 1) return response([]);
          return new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener('abort', () => reject(new Error('aborted')), {
              once: true,
            });
          });
        }
        return response(true);
      }) as typeof fetch,
    });
    channel.onEvent(async (event) => {
      events.push(event);
      return { kind: 'accepted', requestId: 'r' };
    });
    await channel.start(abort.signal);
    await vi.waitFor(() => expect(events).toHaveLength(1));
    abort.abort();
    // The album was delivered despite the cursor failure...
    expect(events[0]).toMatchObject({ attachments: [{ providerFileId: 'f1' }] });
    // ...and the failure was reported to onError rather than escaping.
    expect(onError).toHaveBeenCalled();
    expect(String(onError.mock.calls[0]![0])).toContain('cursor commit failed');
  });
});

describe('RemoteAttachmentStore size limits', () => {
  it('rejects an image over the 10 MiB per-image limit', async () => {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'forge-att-'));
    try {
      const store = new RemoteAttachmentStore(root);
      const oversize = Buffer.alloc(10 * 1024 * 1024 + 1);
      await expect(
        store.save('conv', 'req', [
          { name: 'big.jpg', mediaType: 'image/jpeg', data: oversize.toString('base64') },
        ]),
      ).rejects.toThrow('exceeds its 10 MiB limit');
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });
});

/** The turn's progress bubble on the real channel. */
describe('TelegramChannel — progress bubble', () => {
  const CHAT = '700000001';

  it('opens the status bubble as a plain message, never a draft', async () => {
    // A draft status re-typed itself on every edit and crawled; every bubble
    // is a plain message edited in place.
    const abort = new AbortController();
    const methods: string[] = [];
    const bodies: Record<string, unknown>[] = [];
    let nextMessageId = 1;
    const channel = new TelegramChannel({
      token: 'secret-token',
      getCursor: () => undefined,
      setCursor: async () => undefined,
      fetch: (async (url: string | URL | Request, init?: RequestInit) => {
        methods.push(String(url).split('/').at(-1)!);
        bodies.push(JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>);
        return response({ message_id: nextMessageId++ });
      }) as typeof fetch,
    });
    await channel.start(abort.signal);

    const bubble = await openProgressBubble(
      channel,
      CHAT,
      'Forge: working…',
      abort.signal,
      async () => true,
    );

    expect(bubble).toEqual({ kind: 'plain', messageId: expect.any(String) });
    expect(methods.filter((method) => method === 'sendMessage')).toHaveLength(1);
    expect(methods).not.toContain('sendRichMessageDraft');
    // Stop rides inline on the status, which is padded wide so the button is
    // too (0.17.69). The status stays the turn's one push notification.
    const statusBody = bodies.find((body) => String(body.text).includes('Forge: working…'))!;
    expect(statusBody.text).toBe(`${GAP}Forge: working…${'\u2800'.repeat(38 - 15)}`);
    expect(statusBody.reply_markup).toEqual({
      inline_keyboard: [[{ text: '⏹ Stop', callback_data: 'x' }]],
    });
    expect(statusBody).not.toHaveProperty('disable_notification');
    abort.abort();
  });

  it('never sends the retired Stop reply keyboard during a turn', async () => {
    // State x lifecycle ledger, CI row: the 0.17.67 reply keyboard sat where
    // the thumb lands while swiping. No send in a turn may carry it again.
    const abort = new AbortController();
    const bodies: Record<string, unknown>[] = [];
    let nextMessageId = 1;
    const channel = new TelegramChannel({
      token: 'secret-token',
      getCursor: () => undefined,
      setCursor: async () => undefined,
      fetch: (async (url: string | URL | Request, init?: RequestInit) => {
        bodies.push(JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>);
        return response(
          String(url).endsWith('/sendMessage') ? { message_id: nextMessageId++ } : true,
        );
      }) as typeof fetch,
    });
    await channel.start(abort.signal);
    const progress = new RemoteAgentProgress({
      channel,
      signal: abort.signal,
      canDeliver: () => true,
      maxMessageChars: 3_900,
      editIntervalMs: 0,
    });

    const bubble = await openProgressBubble(
      channel,
      CHAT,
      'Forge: working…',
      abort.signal,
      async () => true,
      'You (VS Code): inspect this',
    );
    if (bubble.kind !== 'plain') throw new Error('expected a plain bubble');
    progress.begin('c1', CHAT, bubble.messageId, 'host');
    progress.handle({ conversationId: 'c1', kind: 'narration', text: 'Looking now.' });
    await progress.finish('c1', 'Forge: completed.');

    expect(bodies.length).toBeGreaterThan(2);
    for (const body of bodies) {
      const markup = (body.reply_markup ?? {}) as Record<string, unknown>;
      expect(markup).not.toHaveProperty('keyboard');
      expect(markup).not.toHaveProperty('is_persistent');
    }
    const prompt = bodies.find((body) => body.text === `${GAP}You (VS Code): inspect this`);
    expect(prompt).toMatchObject({ disable_notification: true });
    expect(prompt).not.toHaveProperty('reply_markup');
    abort.abort();
  });

  it('removes a leftover 0.17.67 Stop key silently and deletes the carrier', async () => {
    const abort = new AbortController();
    const calls: Array<{ method: string; body: Record<string, unknown> }> = [];
    let nextMessageId = 1;
    const channel = new TelegramChannel({
      token: 'secret-token',
      getCursor: () => undefined,
      setCursor: async () => undefined,
      fetch: (async (url: string | URL | Request, init?: RequestInit) => {
        const method = String(url).split('/').at(-1)!;
        const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
        calls.push({ method, body });
        return response(method === 'sendMessage' ? { message_id: nextMessageId++ } : true);
      }) as typeof fetch,
    });
    await channel.start(abort.signal);

    await channel.removeProgressStopKeyboard(CHAT);

    const removal = calls.find((call) => call.method === 'sendMessage');
    expect(removal).toMatchObject({
      method: 'sendMessage',
      body: {
        text: '\u2063',
        disable_notification: true,
        reply_markup: { remove_keyboard: true },
      },
    });
    expect(calls).toContainEqual({
      method: 'deleteMessage',
      body: { chat_id: CHAT, message_id: Number(nextMessageId - 1) },
    });
    abort.abort();
  });

  it('keeps the Stop button on an edit only when asked, so the last edit drops it', async () => {
    // editMessageText without reply_markup removes the keyboard.
    const abort = new AbortController();
    const edits: Record<string, unknown>[] = [];
    const channel = new TelegramChannel({
      token: 'secret-token',
      getCursor: () => undefined,
      setCursor: async () => undefined,
      fetch: (async (url: string | URL | Request, init?: RequestInit) => {
        if (String(url).endsWith('/editMessageText')) {
          edits.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
        }
        return response(true);
      }) as typeof fetch,
    });
    await channel.start(abort.signal);

    await channel.editMessage(CHAT, '4', 'Forge: working… ⏱', { stopButton: true });
    await channel.editMessage(CHAT, '4', 'Forge: completed.');

    expect(edits[0]).toMatchObject({
      reply_markup: { inline_keyboard: [[{ callback_data: 'x' }]] },
    });
    expect(String(edits[0]!.text).endsWith('\u2800')).toBe(true);
    // The final edit drops Stop, and with it the padding.
    expect(edits[1]).not.toHaveProperty('reply_markup');
    expect(edits[1]!.text).toBe(`${GAP}Forge: completed.`);
    abort.abort();
  });

  it("reads a contact request's sender name from getChat, and gives up quietly", async () => {
    const calls: Array<{ method: string; body: Record<string, unknown> }> = [];
    const channel = new TelegramChannel({
      token: 'secret-token',
      getCursor: () => undefined,
      setCursor: async () => undefined,
      fetch: (async (url: string | URL | Request, init?: RequestInit) => {
        const method = String(url).split('/').at(-1)!;
        const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
        calls.push({ method, body });
        return response({ id: 20, type: 'private', first_name: 'Ann', username: 'annlee' });
      }) as typeof fetch,
    });

    await expect(channel.lookupContactSender('20')).resolves.toEqual({
      firstName: 'Ann',
      username: 'annlee',
    });
    expect(calls).toEqual([{ method: 'getChat', body: { chat_id: '20' } }]);

    // A chat the Bot API refuses to describe is a name nobody has, not a failed
    // `/contacts pending`: the request still gets listed, by id.
    const chatNotFound = {
      ok: false,
      status: 400,
      json: async () => ({ ok: false, description: 'Bad Request: chat not found' }),
    } as Response;
    const refusing = new TelegramChannel({
      token: 'secret-token',
      getCursor: () => undefined,
      setCursor: async () => undefined,
      fetch: (async () => chatNotFound) as typeof fetch,
    });
    await expect(refusing.lookupContactSender('999')).resolves.toBeUndefined();
  });
});
