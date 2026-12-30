import { afterEach, describe, expect, it, vi } from 'vitest';
import { TelegramAlbumCoordinator } from '../../src/remote/TelegramAlbumBuffer';
import { pollTelegramUpdates } from '../../src/remote/TelegramPolling';
import { TelegramApiError } from '../../src/remote/telegramSendQueue';
import { getLogger } from '../../src/util/logger';

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

/** One private-chat text update, the shape `getUpdates` answers with. */
function textUpdate(updateId: number, text: string): Record<string, unknown> {
  return {
    update_id: updateId,
    message: {
      message_id: updateId,
      date: 1_700_000_000,
      chat: { id: 99, type: 'private' },
      from: { id: 7 },
      text,
    },
  };
}

function albums(): TelegramAlbumCoordinator {
  return new TelegramAlbumCoordinator({
    handle: async () => ({ kind: 'handled' }),
    acknowledge: async () => undefined,
    commitCursor: async () => undefined,
    onOverflow: async () => undefined,
  });
}

/**
 * Advances the fake clock until the loop has stopped itself, so a backoff is
 * waited out in virtual time and never with a real `setTimeout`.
 */
async function driveToStop(run: Promise<void>, abort: AbortController): Promise<void> {
  for (let pass = 0; pass < 6 && !abort.signal.aborted; pass++) {
    await vi.advanceTimersByTimeAsync(60_000);
  }
  await run;
}

describe('Telegram polling update log', () => {
  it('logs one sanitized line per update and reports a slow acknowledgement', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_700_000_000_000);
    const info = vi.spyOn(getLogger(), 'info').mockImplementation(() => undefined);
    const abort = new AbortController();
    const updates = [
      {
        update_id: 1,
        message: {
          message_id: 1,
          date: 1_700_000_000,
          chat: { id: 99, type: 'private' },
          from: { id: 7 },
          text: '/status@forge_bot secret message',
        },
      },
      {
        update_id: 2,
        callback_query: {
          id: 'callback-secret',
          data: 'x:private-id',
          from: { id: 7 },
          message: { message_id: 2, chat: { id: 99, type: 'private' } },
        },
      },
      {
        update_id: 3,
        callback_query: {
          id: 'callback-secret-2',
          data: 'h:x',
          from: { id: 7 },
          message: { message_id: 3, chat: { id: 99, type: 'private' } },
        },
      },
    ];
    const handled: string[] = [];
    let cursorWrites = 0;
    const albums = new TelegramAlbumCoordinator({
      handle: async () => ({ kind: 'handled' }),
      acknowledge: async () => undefined,
      commitCursor: async () => undefined,
      onOverflow: async () => undefined,
    });
    await pollTelegramUpdates(abort.signal, {
      call: async (method) => (method === 'getUpdates' ? updates : undefined),
      getCursor: () => undefined,
      setCursor: async () => {
        cursorWrites += 1;
        if (cursorWrites === updates.length) abort.abort();
      },
      getHandler: () => async (event) => {
        if (event.kind === 'text') handled.push(event.text);
        return { kind: 'handled' };
      },
      acknowledge: async () => {
        // fake timers: the file already runs on a fake clock, so the 3 s
        // delivery is virtual time advanced by the test, not a real wait.
        const delay = new Promise<void>((resolve) => setTimeout(resolve, 3_000));
        await vi.advanceTimersByTimeAsync(3_000);
        await delay;
      },
      albumCoordinator: albums,
    });
    expect(handled).toEqual(['/status secret message']);
    expect(info).toHaveBeenCalledTimes(4);
    expect(info.mock.calls[0]?.[0]).toContain('acknowledgement for update 1 took 3000 ms');
    expect(info.mock.calls[1]?.[0]).toContain('update 1 cmd /status lag=0 -> handled');
    expect(info.mock.calls[2]?.[0]).toContain('update 2 callback x lag=n/a -> handled');
    expect(info.mock.calls[3]?.[0]).toContain('update 3 callback h lag=n/a -> handled');
    const logs = info.mock.calls.map(([line]) => line).join('\n');
    expect(logs).not.toContain('secret message');
    expect(logs).not.toContain('private-id');
    expect(logs).not.toContain('callback-secret');
  });

  it('persists and drains the switching update before opening the workspace, then will not replay it', async () => {
    const info = vi.spyOn(getLogger(), 'info').mockImplementation(() => undefined);
    const order: string[] = [];
    const abort = new AbortController();
    const update = {
      update_id: 41,
      message: {
        message_id: 9,
        date: 1_700_000_000,
        chat: { id: 99, type: 'private' },
        from: { id: 7 },
        text: '/workspace acemar',
      },
    };
    let delivered = false;
    const albums = new TelegramAlbumCoordinator({
      handle: async () => ({ kind: 'handled' }),
      acknowledge: async () => undefined,
      commitCursor: async () => undefined,
      onOverflow: async () => undefined,
    });
    await pollTelegramUpdates(abort.signal, {
      call: async (method) => {
        if (method !== 'getUpdates') return undefined;
        if (delivered) {
          abort.abort();
          return [];
        }
        delivered = true;
        return [update];
      },
      getCursor: () => undefined,
      setCursor: async (_key, value) => {
        order.push(`cursor:${value}`);
      },
      getHandler: () => async () => ({
        kind: 'handled',
        afterHandled: async () => {
          order.push('drained-mutation-tail');
          order.push('openWorkspace');
        },
      }),
      acknowledge: async () => undefined,
      albumCoordinator: albums,
    });
    order.unshift('handler-returned');
    expect(info.mock.calls.map(([line]) => line).join('\n')).toContain('update 41 cmd /workspace');
    expect(order).toEqual([
      'handler-returned',
      'cursor:42',
      'drained-mutation-tail',
      'openWorkspace',
    ]);

    const replayAbort = new AbortController();
    const handler = vi.fn(async () => ({ kind: 'handled' as const }));
    const replayAlbums = new TelegramAlbumCoordinator({
      handle: async () => ({ kind: 'handled' }),
      acknowledge: async () => undefined,
      commitCursor: async () => undefined,
      onOverflow: async () => undefined,
    });
    await pollTelegramUpdates(replayAbort.signal, {
      call: async (method, body) => {
        if (method === 'getUpdates') {
          expect(body.offset).toBe(42);
          replayAbort.abort();
          return [];
        }
        return undefined;
      },
      getCursor: () => '42',
      setCursor: async () => undefined,
      getHandler: () => handler,
      acknowledge: async () => undefined,
      albumCoordinator: replayAlbums,
    });
    expect(handler).not.toHaveBeenCalled();
  });
});

/**
 * A throw inside one batch must cost that batch its retry, never the poller.
 * (see docs/plans/telegram-audit-fixes-2026-12-30.md A1 / R-A1)
 */
describe('Telegram polling keeps running through a failed batch', () => {
  it('retries the same update after a failed cursor write', async () => {
    vi.useFakeTimers();
    const abort = new AbortController();
    const errors: string[] = [];
    const offsets: number[] = [];
    let cursorWrites = 0;
    let handled = 0;
    const run = pollTelegramUpdates(abort.signal, {
      call: async (method, body) => {
        if (method !== 'getUpdates') return undefined;
        offsets.push(Number(body.offset ?? 0));
        if (offsets.length >= 3) {
          abort.abort();
          return [];
        }
        return [textUpdate(11, 'keep going')];
      },
      getCursor: () => undefined,
      setCursor: async (_key, value) => {
        cursorWrites += 1;
        // The first write fails, so the offset stays where it was.
        if (cursorWrites === 1) throw new Error('remote state disk is full');
        expect(value).toBe('12');
      },
      getHandler: () => async () => {
        handled += 1;
        return { kind: 'handled' };
      },
      acknowledge: async () => undefined,
      albumCoordinator: albums(),
      onError: (message) => errors.push(message),
    });
    await driveToStop(run, abort);

    // Update 11 came back on the second pass: the failed write did not skip it.
    // The offset is the next update id, so a successful write asks for 12.
    expect(offsets).toEqual([0, 0, 12]);
    expect(handled).toBe(2);
    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain('remote state disk is full');
  });

  it('reports a failing update tail once and does not run the update again', async () => {
    vi.useFakeTimers();
    const abort = new AbortController();
    const errors: string[] = [];
    const offsets: number[] = [];
    let tails = 0;
    const run = pollTelegramUpdates(abort.signal, {
      call: async (method, body) => {
        if (method !== 'getUpdates') return undefined;
        offsets.push(Number(body.offset ?? 0));
        if (offsets.length >= 2) {
          abort.abort();
          return [];
        }
        return [textUpdate(21, 'drain the queue')];
      },
      getCursor: () => undefined,
      setCursor: async () => undefined,
      getHandler: () => async () => ({
        kind: 'handled' as const,
        afterHandled: async () => {
          tails += 1;
          throw new Error('the mutation tail could not write');
        },
      }),
      acknowledge: async () => undefined,
      albumCoordinator: albums(),
      onError: (message) => errors.push(message),
    });
    await driveToStop(run, abort);

    // The cursor moved, so the update is never replayed and its tail runs once.
    expect(offsets).toEqual([0, 22]);
    expect(tails).toBe(1);
    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain('the mutation tail could not write');
  });

  it('keeps polling when the album coordinator throws', async () => {
    vi.useFakeTimers();
    const abort = new AbortController();
    const errors: string[] = [];
    const offsets: number[] = [];
    let handled = 0;
    const coordinator = albums();
    const accept = vi.spyOn(coordinator, 'accept');
    accept.mockRejectedValueOnce(new Error('the album buffer is corrupt'));
    const run = pollTelegramUpdates(abort.signal, {
      call: async (method, body) => {
        if (method !== 'getUpdates') return undefined;
        offsets.push(Number(body.offset ?? 0));
        if (offsets.length >= 3) {
          abort.abort();
          return [];
        }
        return [textUpdate(31, 'one photo')];
      },
      getCursor: () => undefined,
      setCursor: async () => undefined,
      getHandler: () => async () => {
        handled += 1;
        return { kind: 'handled' };
      },
      acknowledge: async () => undefined,
      albumCoordinator: coordinator,
      onError: (message) => errors.push(message),
    });
    await driveToStop(run, abort);

    expect(offsets).toEqual([0, 0, 32]);
    expect(handled).toBe(1);
    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain('the album buffer is corrupt');
  });
});

/**
 * A refusal that will not fix itself is named once and, for a rejected token,
 * stops the poller. (see docs/plans/telegram-audit-fixes-2026-12-30.md B4 / R-B4)
 */
describe('Telegram polling standing refusals', () => {
  it('stops polling on a rejected token and says how to set it again', async () => {
    const abort = new AbortController();
    const errors: string[] = [];
    let polls = 0;
    await pollTelegramUpdates(abort.signal, {
      call: async (method) => {
        if (method !== 'getUpdates') return undefined;
        polls += 1;
        throw new TelegramApiError(401, 'Unauthorized');
      },
      getCursor: () => undefined,
      setCursor: async () => undefined,
      getHandler: () => async () => ({ kind: 'handled' }),
      acknowledge: async () => undefined,
      albumCoordinator: albums(),
      onError: (message) => errors.push(message),
    });
    expect(polls).toBe(1);
    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain('the bot token was rejected');
    expect(errors[0]).toContain('Pair Telegram');
  });

  it('names a conflicting poller and keeps retrying on the backoff', async () => {
    vi.useFakeTimers();
    const abort = new AbortController();
    const errors: string[] = [];
    let polls = 0;
    const run = pollTelegramUpdates(abort.signal, {
      call: async (method) => {
        if (method !== 'getUpdates') return undefined;
        polls += 1;
        if (polls >= 2) abort.abort();
        throw new TelegramApiError(409, 'Conflict: terminated by other getUpdates request');
      },
      getCursor: () => undefined,
      setCursor: async () => undefined,
      getHandler: () => async () => ({ kind: 'handled' }),
      acknowledge: async () => undefined,
      albumCoordinator: albums(),
      onError: (message) => errors.push(message),
    });
    await driveToStop(run, abort);
    expect(polls).toBe(2);
    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain('another poller or a webhook holds this bot');
    expect(errors[0]).toContain('terminated by other getUpdates request');
  });

  it('reports a webhook that holds the bot and never deletes it', async () => {
    vi.useFakeTimers();
    const abort = new AbortController();
    const errors: string[] = [];
    const methods: string[] = [];
    const run = pollTelegramUpdates(abort.signal, {
      call: async (method) => {
        methods.push(method);
        if (method === 'getWebhookInfo') return { url: 'https://example.test/forge' };
        if (method === 'getUpdates') {
          abort.abort();
          return [];
        }
        return undefined;
      },
      getCursor: () => undefined,
      setCursor: async () => undefined,
      getHandler: () => async () => ({ kind: 'handled' }),
      acknowledge: async () => undefined,
      albumCoordinator: albums(),
      onError: (message) => errors.push(message),
    });
    await driveToStop(run, abort);
    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain('https://example.test/forge');
    expect(methods).not.toContain('deleteWebhook');
  });

  it('stays quiet when no webhook is set', async () => {
    vi.useFakeTimers();
    const abort = new AbortController();
    const errors: string[] = [];
    const run = pollTelegramUpdates(abort.signal, {
      call: async (method) => {
        if (method === 'getWebhookInfo') return { url: '' };
        if (method === 'getUpdates') {
          abort.abort();
          return [];
        }
        return undefined;
      },
      getCursor: () => undefined,
      setCursor: async () => undefined,
      getHandler: () => async () => ({ kind: 'handled' }),
      acknowledge: async () => undefined,
      albumCoordinator: albums(),
      onError: (message) => errors.push(message),
    });
    await driveToStop(run, abort);
    expect(errors).toEqual([]);
  });
});
