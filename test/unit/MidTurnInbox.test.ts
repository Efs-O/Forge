import { describe, expect, it } from 'vitest';
import { MidTurnInbox, type MidTurnTell } from '../../src/agent/MidTurnInbox';

describe('MidTurnInbox', () => {
  it('maps drained tells to sidebar chat messages with only present metadata', () => {
    const inbox = new (class extends MidTurnInbox {
      override drain(_conversationId: string): MidTurnTell[] {
        return [
          { id: 'with-metadata', text: 'visible tell', createdAt: 123, internal: true },
          { id: 'plain', text: 'plain tell' },
        ];
      }
    })();

    expect(inbox.drainResult('chat')).toEqual({
      messages: [
        { role: 'user', content: 'visible tell', createdAt: 123, midTurn: true, internal: true },
        { role: 'user', content: 'plain tell', midTurn: true },
      ],
    });
  });

  it('drains tells in arrival order and isolates conversations', () => {
    const inbox = new MidTurnInbox();
    inbox.add('one', { id: 'a', text: 'first' });
    inbox.add('one', { id: 'b', text: 'second' });
    inbox.add('two', { id: 'c', text: 'other' });

    expect(inbox.drain('one')).toEqual([
      { id: 'a', text: 'first', createdAt: expect.any(Number) },
      { id: 'b', text: 'second', createdAt: expect.any(Number) },
    ]);
    expect(inbox.drain('one')).toEqual([]);
    expect(inbox.takeUndelivered('two')).toEqual([
      { id: 'c', text: 'other', createdAt: expect.any(Number) },
    ]);
  });

  it('withdraws only the named tell, and refuses once a drain has taken it', () => {
    const inbox = new MidTurnInbox();
    inbox.add('one', { id: 'a', text: 'first' });
    inbox.add('one', { id: 'b', text: 'second' });

    expect(inbox.remove('one', 'a')).toBe(true);
    expect(inbox.remove('one', 'a')).toBe(false);
    expect(inbox.remove('two', 'b')).toBe(false);
    expect(inbox.drain('one')).toEqual([
      { id: 'b', text: 'second', createdAt: expect.any(Number) },
    ]);
    expect(inbox.remove('one', 'b')).toBe(false);
  });

  it('holds a send-now tell, and those queued with it, back from a tool-round drain', () => {
    const inbox = new MidTurnInbox();
    inbox.add('one', { id: 'a', text: 'first' });
    inbox.add('one', { id: 'b', text: 'second' });

    expect(inbox.markSendNow('one', 'b')).toBe(true);
    expect(inbox.markSendNow('two', 'b')).toBe(false);
    expect(inbox.drain('one')).toEqual([]);
    expect(inbox.takeUndelivered('one')).toEqual([
      { id: 'a', text: 'first', createdAt: expect.any(Number) },
      { id: 'b', text: 'second', sendNow: true, createdAt: expect.any(Number) },
    ]);
    expect(inbox.markSendNow('one', 'b')).toBe(false);
  });

  it('replaces a pending wake from the same worker in place', () => {
    const inbox = new MidTurnInbox();
    inbox.add('opener', {
      id: 'wake-1',
      text: 'first worker result',
      internal: true,
      origin: { kind: 'worker-wake', workerId: 'worker' },
    });
    inbox.add('opener', {
      id: 'other',
      text: 'another notice',
      internal: true,
    });
    inbox.add('opener', {
      id: 'wake-2',
      text: 'second worker result',
      internal: true,
      origin: { kind: 'worker-wake', workerId: 'worker' },
    });

    expect(inbox.takeUndelivered('opener')).toMatchObject([
      {
        id: 'wake-1',
        text: 'second worker result',
        internal: true,
        origin: { kind: 'worker-wake', workerId: 'worker' },
      },
      { id: 'other', text: 'another notice', internal: true },
    ]);
  });

  it('carries the tell origin to the stored message, so a mid-turn wake stays recognisable', () => {
    const inbox = new MidTurnInbox();
    inbox.add('one', {
      id: 'wake-1',
      text: '[Forge notice — not a message from the user] Background job exec-1 finished.',
      internal: true,
      origin: { kind: 'background-exit', jobId: 'exec-1' },
    });
    expect(inbox.drainResult('one').messages[0]).toMatchObject({
      role: 'user',
      midTurn: true,
      internal: true,
      origin: { kind: 'background-exit', jobId: 'exec-1' },
    });
  });

  it('reports a queued background-exit notice, and stops once it is drained', () => {
    const inbox = new MidTurnInbox();
    expect(inbox.hasPendingBackgroundExit('one')).toBe(false);
    inbox.add('one', { id: 'a', text: 'unrelated tell' });
    expect(inbox.hasPendingBackgroundExit('one')).toBe(false);
    inbox.add('one', {
      id: 'b',
      text: '[Forge notice — not a message from the user] Background job exec-1 finished.',
      internal: true,
      origin: { kind: 'background-exit', jobId: 'exec-1' },
    });
    expect(inbox.hasPendingBackgroundExit('one')).toBe(true);
    expect(inbox.hasPendingBackgroundExit('two')).toBe(false);
    inbox.drain('one');
    expect(inbox.hasPendingBackgroundExit('one')).toBe(false);
  });
});
