/**
 * Telegram's command menus, scoped so nobody is offered a command their chat
 * cannot answer, and the help sections that name them.
 * (see docs/plans/telegram-audit-fixes-2026-12-30.md C1-C7 and R-C1/R-C5)
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import {
  TELEGRAM_GROUP_COMMANDS,
  TELEGRAM_OWNER_COMMANDS,
  TELEGRAM_PRIVATE_COMMANDS,
  telegramCommandRegistrations,
  telegramOwnerChatDelete,
} from '../../src/remote/telegramCommandMenu';
import { TelegramChannel } from '../../src/remote/TelegramChannel';
import { REMOTE_HELP_SECTIONS, renderRemoteHelpMenu } from '../../src/remote/remoteHelpText';
import { handleRemoteSessionCommand } from '../../src/remote/RemoteSessionCommands';
import { handledCommands } from '../support/remoteCommandMap';
import { FakeRemoteChannel } from '../support/FakeRemoteChannel';
import type { RemoteChannel, RemoteInboundEvent } from '../../src/remote/types';
import type { TelegramCommandScope } from '../../src/remote/telegramCommandMenu';
import type { RemoteCommandContext } from '../../src/remote/RemoteCommandHandler';

const OWNER_OWNER = '4242';

function source(file: string): string {
  return readFileSync(join(process.cwd(), file), 'utf8');
}

/** The scopes Telegram is told about, in the order the channel sends them. */
function scopesOf(ownerChatId: number | undefined): TelegramCommandScope[] {
  return telegramCommandRegistrations(ownerChatId).map((entry) => entry.body.scope);
}

describe('Telegram command menu scopes', () => {
  it('registers the two stranger scopes and clears the default one', () => {
    expect(scopesOf(undefined)).toEqual([
      { type: 'all_private_chats' },
      { type: 'all_group_chats' },
      { type: 'default' },
    ]);
    expect(telegramCommandRegistrations(undefined).map((entry) => entry.method)).toEqual([
      'setMyCommands',
      'setMyCommands',
      'deleteMyCommands',
    ]);
  });

  it('adds the owner chat scope once a chat is paired', () => {
    expect(scopesOf(Number(OWNER_OWNER))).toEqual([
      { type: 'all_private_chats' },
      { type: 'all_group_chats' },
      { type: 'default' },
      { type: 'chat', chat_id: Number(OWNER_OWNER) },
    ]);
    const owner = telegramCommandRegistrations(Number(OWNER_OWNER)).at(-1);
    expect(owner?.body.commands).toEqual(TELEGRAM_OWNER_COMMANDS);
  });

  it('drops one owner chat menu when the pairing is lost', () => {
    expect(telegramOwnerChatDelete(Number(OWNER_OWNER))).toEqual({
      method: 'deleteMyCommands',
      body: { scope: { type: 'chat', chat_id: Number(OWNER_OWNER) } },
    });
  });

  it('leads the owner list with the everyday commands', () => {
    expect(TELEGRAM_OWNER_COMMANDS.map((entry) => entry.command)).toEqual([
      'help',
      'status',
      'chats',
      'chat',
      'new',
      'model',
      'stop',
      'queue',
      'view',
      ...TELEGRAM_OWNER_COMMANDS.slice(9).map((entry) => entry.command),
    ]);
    expect(new Set(TELEGRAM_OWNER_COMMANDS.map((entry) => entry.command)).size).toBe(
      TELEGRAM_OWNER_COMMANDS.length,
    );
  });

  it('offers every owner command a handler answers', () => {
    const handled = handledCommands();
    expect(
      [...TELEGRAM_OWNER_COMMANDS.map((entry) => `/${entry.command}`)].filter(
        (command) => !handled.has(command),
      ),
    ).toEqual([]);
  });

  it('describes every menu entry starting with a verb', () => {
    for (const entry of [
      ...TELEGRAM_OWNER_COMMANDS,
      ...TELEGRAM_PRIVATE_COMMANDS,
      ...TELEGRAM_GROUP_COMMANDS,
    ]) {
      expect(entry.description, entry.command).toMatch(
        /^(?:Show|List|Switch|Start|Open|Stop|Set|Report|Drop|Echo|Mute|Continue|Number|Replay|Pass|Answer|Ask|Send|Prepare|Approve|Free|Check|Suspend|Wake|Compact|Act|End|Summarise|Pair|Restart|Lock|Reload)\b/u,
      );
    }
  });
});

/**
 * The two stranger scopes are lists of what the handlers really answer, so a
 * handler that starts answering another command fails here instead of showing a
 * menu entry that does nothing.
 */
describe('Telegram stranger command lists', () => {
  const HANDLED_BY = [
    { command: 'start', file: 'src/remote/TelegramContactService.ts', needle: '/start' },
    { command: 'pair', file: 'src/remote/RemoteAuth.ts', needle: '/pair' },
    { command: 'owner', file: 'src/remote/TelegramGroupContacts.ts', needle: "=== 'owner'" },
  ];

  it('lists exactly the commands a non-owner private chat is answered for', () => {
    expect(TELEGRAM_PRIVATE_COMMANDS.map((entry) => entry.command)).toEqual(['pair', 'start']);
    for (const entry of HANDLED_BY.filter((item) => item.command !== 'owner')) {
      expect(source(entry.file), entry.command).toContain(entry.needle);
    }
  });

  it('lists exactly the commands a non-owner in a group is answered for', () => {
    expect(TELEGRAM_GROUP_COMMANDS.map((entry) => entry.command)).toEqual(['owner']);
    const group = HANDLED_BY.find((item) => item.command === 'owner');
    expect(source(group?.file ?? ''), 'owner').toContain(group?.needle ?? '');
  });

  it('keeps no owner command in either stranger list', () => {
    const owner = new Set(TELEGRAM_OWNER_COMMANDS.map((entry) => entry.command));
    expect(TELEGRAM_PRIVATE_COMMANDS.filter((entry) => owner.has(entry.command))).toEqual([]);
    expect(TELEGRAM_GROUP_COMMANDS.filter((entry) => owner.has(entry.command))).toEqual([]);
  });
});

/** The channel registers what the menu owner returns, and reacts to pairing. */
describe('TelegramChannel command menus', () => {
  /** A recording transport: menu calls answer with `menuReply`, and the long poll
   *  answers with an empty batch so the loop can be seen still running. */
  function recordingChannel(
    options: {
      getOwnerId?: () => Promise<string | undefined>;
      onOwnerChanged?: (listener: () => void) => () => void;
      onError?: (message: string) => void;
      /** The answer for one menu method; absent means every menu call succeeds. */
      menuReply?: (method: string) => { ok: boolean; description: string };
      /** Fires for every `getUpdates` the poll loop makes. */
      onPoll?: () => void;
    },
    calls: Array<{ method: string; body: Record<string, unknown> }>,
  ): TelegramChannel {
    return new TelegramChannel({
      token: 'secret-token',
      getCursor: () => undefined,
      setCursor: async () => undefined,
      ...(options.getOwnerId ? { getOwnerId: options.getOwnerId } : {}),
      ...(options.onOwnerChanged ? { onOwnerChanged: options.onOwnerChanged } : {}),
      ...(options.onError ? { onError: options.onError } : {}),
      fetch: (async (url: string | URL | Request, init?: RequestInit) => {
        const method = String(url).split('/').at(-1)!;
        calls.push({ method, body: JSON.parse(String(init?.body)) as Record<string, unknown> });
        if (method === 'setMyCommands' || method === 'deleteMyCommands') {
          const answer = options.menuReply?.(method) ?? { ok: true, description: '' };
          return {
            ok: answer.ok,
            status: answer.ok ? 200 : 400,
            json: async () =>
              answer.ok
                ? { ok: true, result: true }
                : { ok: false, description: answer.description },
          } as Response;
        }
        if (method === 'getUpdates') {
          options.onPoll?.();
          // A short wait, so a poll that answers at once cannot spin the loop.
          await new Promise((resolve) => setTimeout(resolve, 5));
          return {
            ok: true,
            status: 200,
            json: async () => ({ ok: true, result: [] }),
          } as Response;
        }
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(new Error('aborted')), {
            once: true,
          });
        });
      }) as typeof fetch,
    });
  }

  /** The owner chat a menu call names, when it names one. Polling calls carry
   *  no scope at all and answer undefined. */
  function ownerChatIdOf(body: Record<string, unknown>): number | undefined {
    const scope = body.scope as { type?: string; chat_id?: number } | undefined;
    return scope?.type === 'chat' ? scope.chat_id : undefined;
  }

  it('registers the owner scope at start and removes it when pairing is lost', async () => {
    const abort = new AbortController();
    const calls: Array<{ method: string; body: Record<string, unknown> }> = [];
    let ownerId: string | undefined = OWNER_OWNER;
    let listener: (() => void) | undefined;
    const channel = recordingChannel(
      {
        getOwnerId: async () => ownerId,
        onOwnerChanged: (cb) => {
          listener = cb;
          return () => (listener = undefined);
        },
      },
      calls,
    );
    const menuCalls = () =>
      calls.filter((call) => call.method === 'setMyCommands' || call.method === 'deleteMyCommands');
    const isOwnerChat = (body: Record<string, unknown>): boolean =>
      ownerChatIdOf(body) === Number(OWNER_OWNER);

    await channel.start(abort.signal);
    await vi.waitFor(() =>
      expect(
        menuCalls().some((call) => call.method === 'setMyCommands' && isOwnerChat(call.body)),
      ).toBe(true),
    );

    // Unpaired: the old owner chat's menu is removed, not left behind.
    ownerId = undefined;
    listener?.();
    await vi.waitFor(() =>
      expect(
        menuCalls().some((call) => call.method === 'deleteMyCommands' && isOwnerChat(call.body)),
      ).toBe(true),
    );
    // The owner scope is set once and never re-set after the pairing is gone.
    expect(
      menuCalls().filter((call) => call.method === 'setMyCommands' && isOwnerChat(call.body)),
    ).toHaveLength(1);

    // The transport's signal ends the listener: a transport that is no longer
    // running registers no menu.
    abort.abort();
    const before = menuCalls().length;
    listener?.();
    await new Promise((resolve) => setImmediate(resolve));
    expect(menuCalls()).toHaveLength(before);
  });

  it('registers the owner menu when a chat pairs after start', async () => {
    const abort = new AbortController();
    const calls: Array<{ method: string; body: Record<string, unknown> }> = [];
    let ownerId: string | undefined = undefined;
    let listener: (() => void) | undefined;
    const channel = recordingChannel(
      {
        getOwnerId: async () => ownerId,
        onOwnerChanged: (cb) => {
          listener = cb;
          return () => (listener = undefined);
        },
      },
      calls,
    );
    await channel.start(abort.signal);
    // Unpaired: the two stranger scopes only, and no owner chat named.
    await vi.waitFor(() =>
      expect(calls.filter((call) => call.method === 'setMyCommands')).toHaveLength(2),
    );
    expect(calls.filter((call) => ownerChatIdOf(call.body) !== undefined)).toHaveLength(0);

    ownerId = OWNER_OWNER;
    listener?.();
    await vi.waitFor(() =>
      expect(calls.filter((call) => ownerChatIdOf(call.body) === Number(OWNER_OWNER))).toHaveLength(
        1,
      ),
    );
    abort.abort();
  });

  it('moves the owner menu to a new owner chat and drops the old one', async () => {
    const abort = new AbortController();
    const calls: Array<{ method: string; body: Record<string, unknown> }> = [];
    let ownerId: string | undefined = OWNER_OWNER;
    let listener: (() => void) | undefined;
    const channel = recordingChannel(
      {
        getOwnerId: async () => ownerId,
        onOwnerChanged: (cb) => {
          listener = cb;
          return () => (listener = undefined);
        },
      },
      calls,
    );
    await channel.start(abort.signal);
    await vi.waitFor(() =>
      expect(calls.filter((call) => ownerChatIdOf(call.body) === Number(OWNER_OWNER))).toHaveLength(
        1,
      ),
    );

    // A pairing that moved to another chat leaves the first one's full menu on
    // Telegram's side unless it is removed here.
    ownerId = '5678';
    listener?.();
    await vi.waitFor(() =>
      expect(
        calls.filter(
          (call) =>
            call.method === 'deleteMyCommands' && ownerChatIdOf(call.body) === Number(OWNER_OWNER),
        ),
      ).toHaveLength(1),
    );
    expect(
      calls.filter(
        (call) => call.method === 'setMyCommands' && ownerChatIdOf(call.body) === Number('5678'),
      ),
    ).toHaveLength(1);
    // The first owner chat is not registered again.
    expect(
      calls.filter(
        (call) =>
          call.method === 'setMyCommands' && ownerChatIdOf(call.body) === Number(OWNER_OWNER),
      ),
    ).toHaveLength(1);
    abort.abort();
  });

  it('reports a refused setMyCommands and keeps polling', async () => {
    const abort = new AbortController();
    const errors: string[] = [];
    const calls: Array<{ method: string; body: Record<string, unknown> }> = [];
    let polls = 0;
    let pollsAtFault = 0;
    const channel = recordingChannel(
      {
        getOwnerId: async () => OWNER_OWNER,
        onError: (message) => {
          errors.push(message);
          pollsAtFault = polls;
        },
        menuReply: (method) =>
          method === 'setMyCommands'
            ? { ok: false, description: 'Bad Request: private scope refused' }
            : { ok: true, description: '' },
        onPoll: () => {
          polls += 1;
        },
      },
      calls,
    );
    await channel.start(abort.signal);
    await vi.waitFor(() => expect(errors).toHaveLength(1));
    expect(errors[0]).toContain('private scope refused');
    // The menu fault is reported on its own path: the poll loop keeps running.
    await vi.waitFor(() => expect(polls).toBeGreaterThan(pollsAtFault));
    abort.abort();
  });

  it('reports a refused deleteMyCommands and keeps polling', async () => {
    const abort = new AbortController();
    const errors: string[] = [];
    const calls: Array<{ method: string; body: Record<string, unknown> }> = [];
    let polls = 0;
    let pollsAtFault = 0;
    const channel = recordingChannel(
      {
        getOwnerId: async () => OWNER_OWNER,
        onError: (message) => {
          errors.push(message);
          pollsAtFault = polls;
        },
        menuReply: (method) =>
          method === 'deleteMyCommands'
            ? { ok: false, description: 'Bad Request: default scope refused' }
            : { ok: true, description: '' },
        onPoll: () => {
          polls += 1;
        },
      },
      calls,
    );
    await channel.start(abort.signal);
    await vi.waitFor(() => expect(errors).toHaveLength(1));
    expect(errors[0]).toContain('default scope refused');
    await vi.waitFor(() => expect(polls).toBeGreaterThan(pollsAtFault));
    // The refusal stops the run where it landed: the owner menu after it is not
    // registered, and the next start tries the whole list again.
    expect(calls.filter((call) => ownerChatIdOf(call.body) === Number(OWNER_OWNER))).toHaveLength(
      0,
    );
    abort.abort();
  });

  it('names a paired owner id that is not a chat id instead of hiding it', async () => {
    const abort = new AbortController();
    const errors: string[] = [];
    const calls: Array<{ method: string; body: Record<string, unknown> }> = [];
    const channel = recordingChannel(
      { getOwnerId: async () => 'not-a-number', onError: (message) => errors.push(message) },
      calls,
    );
    await channel.start(abort.signal);
    await vi.waitFor(() => expect(errors).toHaveLength(1));
    expect(errors[0]).toContain('not-a-number');
    abort.abort();
  });
});

/** C3: `/menu` opens the same grid `/help` opens. (C5: the section is "Security".) */
describe('Telegram help menu', () => {
  const event = {
    channel: 'telegram',
    kind: 'text',
    providerMessageId: 'menu-command',
    senderId: 'owner',
    chatId: 'chat',
    chatType: 'private',
    receivedAt: 1,
    text: '/menu',
  } as Extract<RemoteInboundEvent, { kind: 'text' }>;

  it('opens the help button grid for /menu', async () => {
    const channel = new FakeRemoteChannel('telegram');
    channel.declareHtmlSupport();
    // Assigning the instance member shadows the prototype method, so the spy
    // replaces the fake's own grid send without spreading the class away.
    const sendHelp = vi.fn<NonNullable<RemoteChannel['sendHelp']>>(async () => undefined);
    channel.sendHelp = sendHelp;
    // `/menu` reads the channel and the signal only; the rest of the window's
    // context is not needed to reach the handler, so the context names the two
    // fields it reads and asserts through the way routed-command tests widen
    // one (`RemoteModelSpeed.test.ts`).
    const read: Pick<RemoteCommandContext, 'channel' | 'signal'> = {
      channel,
      signal: new AbortController().signal,
    };
    const context = read as RemoteCommandContext;

    await handleRemoteSessionCommand('/menu', undefined, event, context);

    expect(sendHelp).toHaveBeenCalledOnce();
    expect(sendHelp.mock.calls[0]?.[1]).toContain('<b>Forge commands</b>');
  });

  it('keeps the security section under its old key and moves the commands out', () => {
    const security = REMOTE_HELP_SECTIONS.find((section) => section.key === 'window');
    expect(security?.title).toBe('Security');
    expect(security?.commands.map((command) => command.usage.split(' ')[0])).toEqual([
      '/approvals',
      '/clanker',
      '/lock',
      '/timeout',
    ]);
    const session = REMOTE_HELP_SECTIONS.find((section) => section.key === 'session');
    expect(session?.commands.map((command) => command.usage.split(' ')[0])).toContain('/compact');
    const machine = REMOTE_HELP_SECTIONS.find((section) => section.key === 'machine');
    expect(machine?.commands.map((command) => command.usage.split(' ')[0])).toEqual(
      expect.arrayContaining(['/ratelimit', '/reload']),
    );
  });

  it('reads each quick-menu command from the section that carries it', () => {
    const html = renderRemoteHelpMenu().html;
    // `/model` used to read the Models section's first command, which is
    // `/chatmode`, so the grid described the wrong command under the right name.
    const modelLine = html.split('\n').find((line) => line.includes('<code>/model</code>'));
    expect(modelLine).toContain('List models or pin one to this chat.');
    const chatsLine = html.split('\n').find((line) => line.includes('<code>/chats</code>'));
    expect(chatsLine).toContain('Number recent conversations.');
  });
});
