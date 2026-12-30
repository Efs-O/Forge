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
import type { RemoteCommandContext } from '../../src/remote/RemoteCommandHandler';

const OWNER_OWNER = '4242';

function source(file: string): string {
  return readFileSync(join(process.cwd(), file), 'utf8');
}

/** The scopes Telegram is told about, in the order the channel sends them. */
function scopesOf(ownerChatId: number | undefined): Array<Record<string, unknown>> {
  return telegramCommandRegistrations(ownerChatId).map(
    (entry) => entry.body.scope as Record<string, unknown>,
  );
}

describe('Telegram command menu scopes', () => {
  it('registers the two stranger scopes and clears the default one', () => {
    expect(scopesOf(undefined)).toEqual([
      { scope: 'all_private_chats' },
      { scope: 'all_group_chats' },
      { scope: 'default' },
    ]);
    expect(telegramCommandRegistrations(undefined).map((entry) => entry.method)).toEqual([
      'setMyCommands',
      'setMyCommands',
      'deleteMyCommands',
    ]);
  });

  it('adds the owner chat scope once a chat is paired', () => {
    expect(scopesOf(Number(OWNER_OWNER))).toEqual([
      { scope: 'all_private_chats' },
      { scope: 'all_group_chats' },
      { scope: 'default' },
      { scope: 'chat', chat_id: Number(OWNER_OWNER) },
    ]);
    const owner = telegramCommandRegistrations(Number(OWNER_OWNER)).at(-1);
    expect(owner?.body.commands).toEqual(TELEGRAM_OWNER_COMMANDS);
  });

  it('drops one owner chat menu when the pairing is lost', () => {
    expect(telegramOwnerChatDelete(Number(OWNER_OWNER))).toEqual({
      method: 'deleteMyCommands',
      body: { scope: { scope: 'chat', chat_id: Number(OWNER_OWNER) } },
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
  /** A recording transport: menu calls answer, the long poll waits for abort. */
  function recordingChannel(
    options: {
      getOwnerId?: () => Promise<string | undefined>;
      onOwnerChanged?: (listener: () => void) => () => void;
    },
    calls: Array<{ method: string; body: Record<string, unknown> }>,
  ): TelegramChannel {
    return new TelegramChannel({
      token: 'secret-token',
      getCursor: () => undefined,
      setCursor: async () => undefined,
      ...options,
      fetch: (async (url: string | URL | Request, init?: RequestInit) => {
        const method = String(url).split('/').at(-1)!;
        calls.push({ method, body: JSON.parse(String(init?.body)) as Record<string, unknown> });
        if (method === 'setMyCommands' || method === 'deleteMyCommands') {
          return {
            ok: true,
            status: 200,
            json: async () => ({ ok: true, result: true }),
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
    const isOwnerChat = (body: Record<string, unknown>): boolean => {
      const scope = body.scope as { scope?: string; chat_id?: number };
      return scope.scope === 'chat' && scope.chat_id === Number(OWNER_OWNER);
    };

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

  it('names a paired owner id that is not a chat id instead of hiding it', async () => {
    const abort = new AbortController();
    const errors: string[] = [];
    const calls: Array<{ method: string; body: Record<string, unknown> }> = [];
    const channel = recordingChannel({ getOwnerId: async () => 'not-a-number' }, calls);
    (channel as unknown as { options: { onError?: (message: string) => void } }).options.onError = (
      message,
    ) => errors.push(message);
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
    const sendHelp = vi.fn<NonNullable<RemoteChannel['sendHelp']>>(async () => undefined);
    const context = {
      channel: { ...channel, sendHelp } as unknown as RemoteChannel,
      signal: new AbortController().signal,
    } as unknown as RemoteCommandContext;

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
