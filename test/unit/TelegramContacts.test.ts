import { afterEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { FakeRemoteChannel } from '../support/FakeRemoteChannel';
import { MemorySecrets } from '../support/memorySecrets';
import { RemoteAuditLog } from '../../src/remote/RemoteAuditLog';
import { generateTotp } from '../../src/remote/RemoteTotp';
import {
  TelegramUpdateSchema,
  telegramUpdateToEvent,
} from '../../src/remote/TelegramInboundMapping';
import { MAX_OPEN_PENDING_REQUESTS } from '../../src/remote/TelegramContactRequests';
import {
  approveAndBind,
  cleanupTelegramContactFixtures,
  createTelegramContactFixture,
  CONTACT_GROUP_ID,
  textEvent,
  waitForContactRunsToSettle,
} from '../support/telegramContactFixture';

afterEach(async () => {
  await cleanupTelegramContactFixtures();
});

const GROUP_ID = CONTACT_GROUP_ID;

/**
 * The audit trail as calls, not file rows. `RemoteAuditLog` carries private
 * state, so an object literal cannot be typed as it; a recording subclass keeps
 * the double honest without a cast.
 */
class RecordingAuditLog extends RemoteAuditLog {
  constructor() {
    super('unused-audit-log.json', new MemorySecrets());
  }

  record = vi.fn(async () => undefined);
}

describe('Telegram contact service', () => {
  it('keeps unknown users out and creates one pending request for /start', async () => {
    const value = await createTelegramContactFixture();
    await expect(value.service.handleNonOwner(textEvent('20', '/status'))).resolves.toMatchObject({
      kind: 'rejected',
    });
    await value.service.handleNonOwner(textEvent('20', '/start'));
    await value.service.handleNonOwner(textEvent('20', '/start-again'));
    expect(value.contacts.pending()).toHaveLength(1);
    expect(value.channel.sent.some((item) => item.chatId === '20')).toBe(true);
  });

  it.each(['/start@forgellm_bot', '/start hello', '/START'])(
    'accepts %j as a request for access',
    async (text) => {
      const value = await createTelegramContactFixture();
      await value.service.handleNonOwner(textEvent('20', text));
      expect(value.contacts.pending()).toHaveLength(1);
    },
  );

  it('tells a refused stranger how to ask for access, privately and in a group', async () => {
    const value = await createTelegramContactFixture();
    // Private: the reason is the one message (acknowledgeTelegramDisposition sends it).
    const privately = await value.service.handleNonOwner(textEvent('20', 'hello'));
    expect(privately).toMatchObject({
      kind: 'rejected',
      reason: expect.stringContaining('send /start'),
    });
    expect(privately).not.toHaveProperty('ephemeral');
    expect(value.contacts.pending()).toHaveLength(0);
    expect(value.channel.sent).toHaveLength(0);
    await value.service.handleGroup(textEvent('20', 'hello', GROUP_ID));
    expect(value.channel.sent.at(-1)?.text).toContain('send /start');
  });

  it('finds a contact approved with a trailing period, with or without accents', async () => {
    const value = await createTelegramContactFixture();
    await value.service.handleNonOwner(textEvent('20', '/start'));
    const pending = value.contacts.pending()[0]!;
    await value.service.handleOwnerCommand(
      textEvent('1', `/contact approve ${pending.id} Χαρά.`),
      value.channel,
    );
    expect(value.contacts.contacts(true)[0]!.displayName).toBe('Χαρά');
    for (const name of ['Χαρά', 'χαρα', 'ΧΑΡΑ.']) {
      await value.service.handleGroup(textEvent('1', `/contact link ${name}`, GROUP_ID));
      expect(value.contacts.pendingGroupLink(GROUP_ID)).toBeDefined();
    }
  });

  it('refuses a private owner command once, on the reply channel, with the id to use', async () => {
    const value = await createTelegramContactFixture();
    const reply = new FakeRemoteChannel('telegram');
    const before = value.channel.sent.length;
    const result = await value.service.handleOwnerCommand(
      textEvent('1', '/contact bind 737154da'),
      reply,
    );
    // Handled, not rejected: a rejected reason is re-sent by the acknowledgement
    // layer, outside the reply channel whose messages are deleted after a delay.
    expect(result).toEqual({ kind: 'handled' });
    expect(reply.sent).toHaveLength(1);
    expect(reply.sent[0]!.text).toContain('/contact link');
    expect(value.channel.sent).toHaveLength(before);
  });

  it('links one private group and answers the approved contact in that group', async () => {
    const value = await createTelegramContactFixture();
    await approveAndBind(value);
    const result = await value.service.handleGroup(textEvent('20', 'Πώς είσαι;', GROUP_ID));
    expect(result).toEqual({ kind: 'handled' });

    // Polled, not a fixed 50 ms sleep: that flaked under a loaded full suite.
    await vi.waitFor(() => {
      expect(value.channel.sent.filter((item) => item.chatId === GROUP_ID).at(-1)?.text).toBe(
        'Γεια σου!',
      );
      expect(value.contacts.thread(value.contacts.contacts(true)[0]!.id).at(-1)?.role).toBe(
        'assistant',
      );
    });
    await waitForContactRunsToSettle(value);
    expect(value.host.runContactPrompt).toHaveBeenCalledOnce();
    expect(value.host.runContactPrompt).toHaveBeenCalledWith(
      expect.stringContaining('Πώς είσαι;'),
      expect.stringContaining('shared private Telegram group'),
      { web: false },
    );
    expect(value.channel.inlineKeyboards).toHaveLength(0);
  });

  it('answers ordinary owner group messages and acknowledges explicit /owner requests in-group', async () => {
    const value = await createTelegramContactFixture();
    await approveAndBind(value);
    await expect(
      value.service.handleGroup(textEvent('1', 'Owner answer in the group', GROUP_ID)),
    ).resolves.toEqual({
      kind: 'handled',
    });
    await vi.waitFor(() => expect(value.host.runContactPrompt).toHaveBeenCalledOnce());
    await waitForContactRunsToSettle(value);
    expect(value.host.runContactPrompt).toHaveBeenCalledWith(
      expect.stringContaining('Owner answer in the group'),
      expect.stringContaining('shared private Telegram group'),
      { web: false },
    );

    await expect(
      value.service.handleGroup(textEvent('20', '/owner I need help', GROUP_ID)),
    ).resolves.toEqual({
      kind: 'handled',
    });
    expect(
      value.channel.sent.some((item) => item.chatId === '1' && item.text.includes('I need help')),
    ).toBe(false);
    expect(value.channel.sent.at(-1)?.text).toBe(
      'The Forge owner can see your message in this group.',
    );
  });

  it('does not allow an approved contact to use the private chat as a second channel', async () => {
    const value = await createTelegramContactFixture();
    await approveAndBind(value);
    await expect(
      value.service.handleNonOwner(textEvent('20', 'private question')),
    ).resolves.toMatchObject({
      kind: 'rejected',
    });
    expect(value.host.runContactPrompt).not.toHaveBeenCalled();
    expect(value.channel.sent.at(-1)?.text).toContain('private group');
  });

  /**
   * The owner, 2026-12-04: Forge said a request was waiting, `/contacts pending`
   * showed only an 8-character id, and that id opens no profile that hides
   * itself. Telegram hands the bot the sender's name on every message, and there
   * was no way to say no to one.
   */

  /** A `/start` shaped the way a real Telegram update is, sender included. */
  function inboundStart(
    from: Record<string, unknown>,
  ): NonNullable<ReturnType<typeof telegramUpdateToEvent>> {
    const event = telegramUpdateToEvent(
      TelegramUpdateSchema.parse({
        update_id: 1,
        message: {
          message_id: 10,
          date: 1_700_000_000,
          chat: { id: '20', type: 'private' },
          from: { id: '20', ...from },
          text: '/start',
        },
      }),
    );
    if (!event) throw new Error('a /start update must map to an inbound event');
    return event;
  }

  it('keeps the sender name the update carries and lists it in /contacts pending', async () => {
    const value = await createTelegramContactFixture();
    const request = inboundStart({ first_name: 'Ann', last_name: 'Lee', username: 'annlee' });
    expect(request).toMatchObject({
      kind: 'text',
      senderFirstName: 'Ann',
      senderLastName: 'Lee',
      senderUsername: 'annlee',
    });
    await value.service.handleNonOwner(request);
    const pending = value.contacts.pending()[0]!;
    expect(pending).toMatchObject({ firstName: 'Ann', lastName: 'Lee', username: 'annlee' });
    await value.service.handleOwnerCommand(textEvent('1', '/contacts pending'), value.channel);
    expect(value.channel.sent.at(-1)?.text).toBe(
      `Forge: pending contacts:\n- ${pending.id.slice(0, 8)} Ann Lee (@annlee)`,
    );
    // A request that already names its sender asks the transport nothing.
    expect(value.channel.contactSenderLookupChats).toEqual([]);
  });

  it('shows the new name when a pending sender renames themselves', async () => {
    const value = await createTelegramContactFixture();
    await value.service.handleNonOwner(inboundStart({ first_name: 'Ann', username: 'annlee' }));
    await value.service.handleNonOwner(inboundStart({ first_name: 'Ada' }));
    const record = value.contacts.pendingByTelegram('20', '20')!;
    expect(record.firstName).toBe('Ada');
    // Mirrors the newest message: an @username the sender dropped stops showing.
    expect(record.username).toBeUndefined();
    await value.service.handleOwnerCommand(textEvent('1', '/contacts pending'), value.channel);
    expect(value.channel.sent.at(-1)?.text).toBe(
      `Forge: pending contacts:\n- ${record.id.slice(0, 8)} Ada`,
    );
  });

  it('asks the transport for a name the request has none of, and saves what it answers', async () => {
    const value = await createTelegramContactFixture();
    value.channel.contactSenderNames = { '20': { firstName: 'Bo' } };
    await value.service.handleNonOwner(textEvent('20', '/start'));
    const pending = value.contacts.pending()[0]!;
    await value.service.handleOwnerCommand(textEvent('1', '/contacts pending'), value.channel);
    expect(value.channel.sent.at(-1)?.text).toBe(
      `Forge: pending contacts:\n- ${pending.id.slice(0, 8)} Bo`,
    );
    expect(value.channel.contactSenderLookupChats).toEqual(['20']);
    expect(value.contacts.pendingByTelegram('20', '20')).toMatchObject({ firstName: 'Bo' });
  });

  it('lists a request nobody can name as name unknown', async () => {
    const value = await createTelegramContactFixture();
    value.channel.contactSenderNames = {};
    await value.service.handleNonOwner(textEvent('20', '/start'));
    const pending = value.contacts.pending()[0]!;
    await value.service.handleOwnerCommand(textEvent('1', '/contacts pending'), value.channel);
    expect(value.channel.sent.at(-1)?.text).toBe(
      `Forge: pending contacts:\n- ${pending.id.slice(0, 8)} name unknown`,
    );
    expect(value.channel.contactSenderLookupChats).toEqual(['20']);
  });

  it('rejects a pending request, keeps that sender out, and still admits the next one', async () => {
    const audit = new RecordingAuditLog();
    const value = await createTelegramContactFixture({ audit });
    await value.service.handleNonOwner(inboundStart({ first_name: 'Ann' }));
    const pending = value.contacts.pending()[0]!;
    const reply = new FakeRemoteChannel('telegram');
    await value.service.handleOwnerCommand(
      textEvent('1', `/contact reject ${pending.id.slice(0, 8)}`),
      reply,
    );
    expect(reply.sent).toHaveLength(1);
    expect(reply.sent[0]!.text).toBe(`Forge: contact request ${pending.id.slice(0, 8)} rejected.`);
    expect(audit.record).toHaveBeenCalledWith(expect.anything(), 'contact_rejected');
    expect(value.contacts.pending()).toHaveLength(0);
    expect(value.contacts.pendingByTelegram('20', '20')!.status).toBe('rejected');

    // The declined sender messaging again must not re-notify the owner, must not
    // become pending again, and must not refresh a name the owner declined.
    const ownerNotices = value.channel.sent.filter((item) => item.chatId === '1').length;
    await value.service.handleNonOwner({
      ...textEvent('20', '/start', '20', 'asked-again'),
      senderFirstName: 'Renamed',
    });
    const after = value.contacts.pendingByTelegram('20', '20')!;
    expect(after.status).toBe('rejected');
    // The name a declined request holds is the one the owner declined: a later
    // message must not quietly refresh it, let alone re-open the request.
    expect(after.firstName).toBe('Ann');
    expect(value.contacts.pending()).toHaveLength(0);
    expect(value.channel.sent.filter((item) => item.chatId === '1')).toHaveLength(ownerNotices);

    // Approving the declined id is refused, and a stranger is still welcome.
    await value.service.handleOwnerCommand(
      textEvent('1', `/contact approve ${pending.id.slice(0, 8)} Ann`),
      reply,
    );
    expect(reply.sent.at(-1)!.text).toBe('usage: /contact approve <pending-id> <display-name>');
    expect(value.contacts.contacts(true)).toHaveLength(0);
    await value.service.handleNonOwner(textEvent('21', '/start'));
    expect(value.contacts.pending()).toHaveLength(1);
    const fresh = value.contacts.pending()[0]!;
    await value.service.handleOwnerCommand(
      textEvent('1', `/contact approve ${fresh.id.slice(0, 8)} Bo`),
      reply,
    );
    expect(value.contacts.contacts(true)[0]!.displayName).toBe('Bo');
  });

  it('refuses to reject an unknown id, and says so with the usage line', async () => {
    const value = await createTelegramContactFixture();
    await value.service.handleNonOwner(textEvent('20', '/start'));
    const reply = new FakeRemoteChannel('telegram');
    await value.service.handleOwnerCommand(textEvent('1', '/contact reject 737154da'), reply);
    expect(reply.sent).toHaveLength(1);
    expect(reply.sent[0]!.text).toBe('usage: /contact reject <pending-id>');
    expect(value.contacts.pending()).toHaveLength(1);
  });

  it('loads a pending request an older build wrote, which had no sender name', async () => {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'forge-contact-old-state-'));
    const now = Date.now();
    await fs.writeFile(
      path.join(directory, 'state.json'),
      JSON.stringify({
        version: 2,
        requests: [],
        outbox: [],
        bindings: [],
        cursors: {},
        contactPending: [
          {
            id: '11111111-1111-1111-1111-111111111111',
            telegramChatId: '20',
            telegramUserId: '20',
            createdAt: now,
            updatedAt: now,
            status: 'pending',
          },
        ],
      }),
      'utf8',
    );
    const value = await createTelegramContactFixture({ directory });
    const pending = value.contacts.pending();
    expect(pending).toHaveLength(1);
    expect(pending[0]).toMatchObject({ telegramUserId: '20', status: 'pending' });
    expect(pending[0]!.firstName).toBeUndefined();
    await value.service.handleOwnerCommand(textEvent('1', '/contacts pending'), value.channel);
    expect(value.channel.sent.at(-1)?.text).toBe(
      `Forge: pending contacts:\n- ${pending[0]!.id.slice(0, 8)} name unknown`,
    );
  });

  /**
   * A stranger's flood used to reach the group on every message: the notice was
   * sent per event, so one busy group could fill with the same sentence.
   */
  it('tells a stranger in a group once per chat per ten minutes', async () => {
    const value = await createTelegramContactFixture();
    const notices = () => value.channel.sent.filter((item) => item.chatId === GROUP_ID).length;
    vi.useFakeTimers();
    try {
      await value.service.handleGroup(textEvent('20', 'hello', GROUP_ID));
      expect(notices()).toBe(1);
      // 9:59 later the window has not passed, so the notice stays withheld.
      vi.advanceTimersByTime(9 * 60_000 + 59_000);
      await value.service.handleGroup(textEvent('21', 'again', GROUP_ID));
      expect(notices()).toBe(1);
      // One second more and the same chat hears it again.
      vi.advanceTimersByTime(1_000);
      await value.service.handleGroup(textEvent('22', 'and again', GROUP_ID));
      expect(notices()).toBe(2);
    } finally {
      vi.useRealTimers();
    }
  });

  /**
   * The owner is notified once per new Telegram user. Twenty strangers later,
   * `/contacts pending` held twenty rows and every further `/start` added a
   * notification nobody could work through.
   */
  it('caps open pending requests at 20 and summarises the overflow hourly', async () => {
    const audit = new RecordingAuditLog();
    const value = await createTelegramContactFixture({ audit });
    const summaries = () =>
      value.channel.sent.filter((item) => item.chatId === '1' && item.text.includes('dropped'));
    vi.useFakeTimers();
    try {
      for (let index = 0; index < MAX_OPEN_PENDING_REQUESTS; index++) {
        await value.service.handleNonOwner(
          textEvent(`2${String(index).padStart(2, '0')}`, '/start'),
        );
      }
      expect(value.contacts.pending()).toHaveLength(MAX_OPEN_PENDING_REQUESTS);
      expect(summaries()).toHaveLength(0);

      const dropped = await value.service.handleNonOwner(textEvent('99', '/start'));
      expect(dropped).toMatchObject({ kind: 'rejected' });
      expect(value.contacts.pending()).toHaveLength(MAX_OPEN_PENDING_REQUESTS);
      expect(audit.record).toHaveBeenCalledWith(expect.anything(), 'contact_pending_dropped');
      expect(summaries()).toHaveLength(1);
      expect(summaries()[0]!.text).toContain('1 more contact request was dropped');

      // 59:59 later the tally is still within the hour: no second summary.
      vi.advanceTimersByTime(59 * 60_000 + 59_000);
      await value.service.handleNonOwner(textEvent('98', '/start'));
      expect(summaries()).toHaveLength(1);
      expect(value.contacts.pending()).toHaveLength(MAX_OPEN_PENDING_REQUESTS);

      // At the hour the tally goes out again, carrying both dropped requests.
      vi.advanceTimersByTime(1_000);
      await value.service.handleNonOwner(textEvent('97', '/start'));
      expect(summaries()).toHaveLength(2);
      expect(summaries()[1]!.text).toContain('2 more contact requests were dropped');
      expect(value.contacts.pending()).toHaveLength(MAX_OPEN_PENDING_REQUESTS);
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps the cap from refusing a sender who already asked', async () => {
    const value = await createTelegramContactFixture();
    for (let index = 0; index < MAX_OPEN_PENDING_REQUESTS; index++) {
      await value.service.handleNonOwner(textEvent(`2${String(index).padStart(2, '0')}`, '/start'));
    }
    // The same sender asking again writes no row, so the cap must not refuse it.
    await expect(value.service.handleNonOwner(textEvent('200', '/start'))).resolves.toMatchObject({
      kind: 'handled',
    });
    expect(value.contacts.pending()).toHaveLength(MAX_OPEN_PENDING_REQUESTS);
  });

  /**
   * The owner's group messages drive the contact model and used to skip the
   * owner session entirely. They now need one when TOTP is enrolled; with no
   * enrolment there is no code to ask for, so nothing changes for that owner.
   */
  it('requires an authenticated owner session in a group only when TOTP is enrolled', async () => {
    const value = await createTelegramContactFixture();
    await approveAndBind(value);
    const now = Date.now();
    const secret = await value.auth.createTotpEnrollmentSecret('telegram');
    await value.auth.confirmTotpEnrollment('telegram', secret, generateTotp(secret, now).code, now);
    // Enrolled and not authenticated: the group message cannot drive the model.
    await expect(
      value.service.handleGroup(textEvent('1', 'Owner answer in the group', GROUP_ID)),
    ).resolves.toEqual({ kind: 'rejected', reason: 'owner session is not authenticated' });
    expect(value.channel.sent.at(-1)?.text).toBe(
      'Forge: authenticate with the owner privately first.',
    );
    expect(value.host.runContactPrompt).not.toHaveBeenCalled();

    // Authenticating privately opens the same owner in the group.
    await value.auth.gate(textEvent('1', generateTotp(secret, Date.now()).code));
    await expect(
      value.service.handleGroup(textEvent('1', 'Owner answer in the group', GROUP_ID)),
    ).resolves.toEqual({ kind: 'handled' });
    await vi.waitFor(() => expect(value.host.runContactPrompt).toHaveBeenCalledOnce());
    await waitForContactRunsToSettle(value);
  });

  it('reads the contact instructions from the home directory and tells the owner once about a workspace copy', async () => {
    const value = await createTelegramContactFixture();
    await approveAndBind(value);
    await fs.mkdir(path.join(value.home, '.forge'), { recursive: true });
    await fs.writeFile(
      path.join(value.home, '.forge', 'contact-instructions.md'),
      'Answer in three words.',
      'utf8',
    );
    await fs.mkdir(path.join(value.directory, '.forge'), { recursive: true });
    await fs.writeFile(
      path.join(value.directory, '.forge', 'contact-instructions.md'),
      'workspace words',
      'utf8',
    );
    await value.service.handleGroup(textEvent('20', 'Πώς είσαι;', GROUP_ID));
    await vi.waitFor(() => expect(value.host.runContactPrompt).toHaveBeenCalledOnce());
    expect(value.host.runContactPrompt).toHaveBeenCalledWith(
      expect.any(String),
      expect.stringContaining('Answer in three words.'),
      { web: false },
    );
    expect(value.host.runContactPrompt.mock.calls[0]?.[1]).not.toContain('workspace words');
    const notices = () =>
      value.channel.sent.filter(
        (item) => item.chatId === '1' && item.text.includes('workspace copy'),
      );
    expect(notices()).toHaveLength(1);

    // Once per window: a second burst does not tell the owner again.
    await value.service.handleGroup(textEvent('20', 'another question', GROUP_ID));
    await vi.waitFor(() => expect(value.host.runContactPrompt).toHaveBeenCalledTimes(2));
    expect(notices()).toHaveLength(1);
    await waitForContactRunsToSettle(value);
  });
});
