import { describe, expect, it, vi } from 'vitest';
import {
  postTelegram,
  TelegramApiError,
  TelegramChatQueue,
} from '../../src/remote/telegramSendQueue';
import { TelegramChannel } from '../../src/remote/TelegramChannel';

function jsonResponse(body: unknown, status = 200): Response {
  return { ok: status >= 200 && status < 300, status, json: async () => body } as Response;
}

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => (resolve = r));
  return { promise, resolve };
}

describe('TelegramChatQueue', () => {
  it('keeps one chat in call order even when an earlier send is slow', async () => {
    const queue = new TelegramChatQueue();
    const done: string[] = [];
    const first = deferred<void>();

    const a = queue.run('chat', async () => {
      await first.promise;
      done.push('a');
    });
    const b = queue.run('chat', async () => {
      done.push('b');
    });

    // `b` is ready to run immediately and must still wait for `a`.
    await Promise.resolve();
    expect(done).toEqual([]);
    first.resolve();
    await Promise.all([a, b]);
    expect(done).toEqual(['a', 'b']);
  });

  it('does not let one chat block another, and clears its lane when idle', async () => {
    const queue = new TelegramChatQueue();
    const done: string[] = [];
    const blocked = deferred<void>();

    const slow = queue.run('chat-a', async () => {
      await blocked.promise;
      done.push('a');
    });
    await queue.run('chat-b', async () => {
      done.push('b');
    });

    expect(done).toEqual(['b']);
    blocked.resolve();
    await slow;
    expect(done).toEqual(['b', 'a']);
    // The lane clears itself a microtask after the caller's promise settles.
    await vi.waitFor(() => expect(queue.pendingChats).toBe(0));
  });

  it('does not poison a lane when a send fails', async () => {
    const queue = new TelegramChatQueue();
    const failed = queue.run('chat', async () => {
      throw new Error('offline');
    });
    await expect(failed).rejects.toThrow('offline');
    await expect(queue.run('chat', async () => 'next')).resolves.toBe('next');
  });

  it('runs an unqueued call without a chat immediately', async () => {
    const queue = new TelegramChatQueue();
    const blocked = deferred<void>();
    void queue.run('chat', () => blocked.promise);
    await expect(queue.run(undefined, async () => 'poll')).resolves.toBe('poll');
    blocked.resolve();
  });
});

describe('postTelegram', () => {
  /** A connection that dropped silently: the request never answers on its own. */
  const hangingFetch = (async (_url: string | URL | Request, init?: RequestInit) =>
    new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => reject(init.signal?.reason));
    })) as typeof fetch;

  it('gives up on a call that never answers instead of waiting forever', async () => {
    // 2026-10-05: a dead socket held getUpdates for four minutes, so no
    // message -- Stop included -- reached Forge.
    await expect(
      postTelegram(hangingFetch, 'token', 'getUpdates', { timeout: 25 }, undefined, {
        timeoutMs: 20,
      }),
    ).rejects.toThrow('getUpdates got no answer in 0.02 s');
  });

  it('reports a caller abort as the abort, not as a lost connection', async () => {
    const abort = new AbortController();
    const call = postTelegram(hangingFetch, 'token', 'sendMessage', { chat_id: '1' }, abort.signal);
    abort.abort(new Error('window closing'));
    await expect(call).rejects.toThrow('window closing');
  });

  it('waits the interval Telegram names on a 429, then delivers the same message', async () => {
    vi.useFakeTimers();
    try {
      const bodies: string[] = [];
      let attempts = 0;
      const fetchImpl = (async (_url: string, init?: RequestInit) => {
        bodies.push(String(init?.body));
        attempts += 1;
        return attempts === 1
          ? jsonResponse(
              { ok: false, description: 'Too Many Requests', parameters: { retry_after: 5 } },
              429,
            )
          : jsonResponse({ ok: true, result: { message_id: 7 } });
      }) as typeof fetch;

      const call = postTelegram(fetchImpl, 'token', 'sendMessage', { chat_id: '1', text: 'hi' });
      await vi.advanceTimersByTimeAsync(4_999);
      expect(attempts).toBe(1);
      await vi.advanceTimersByTimeAsync(1);
      await expect(call).resolves.toEqual({ message_id: 7 });
      // Retried in place, so the message is neither lost nor re-ordered.
      expect(bodies).toHaveLength(2);
      expect(JSON.parse(bodies[1]!)).toEqual({ chat_id: '1', text: 'hi' });
    } finally {
      vi.useRealTimers();
    }
  });

  it('gives up with the HTTP status once the bounded retries are spent', async () => {
    vi.useFakeTimers();
    try {
      const fetchImpl = (async () =>
        jsonResponse({ ok: false, parameters: { retry_after: 1 } }, 429)) as typeof fetch;
      const call = postTelegram(fetchImpl, 'token', 'sendMessage', { chat_id: '1' });
      const assertion = expect(call).rejects.toThrow('Telegram Bot API HTTP 429.');
      await vi.advanceTimersByTimeAsync(10_000);
      await assertion;
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('postTelegram refusals', () => {
  /** A refusal that answers the same way every time, so one call is one attempt. */
  const refusing = (status: number, description: string): typeof fetch =>
    (async () =>
      jsonResponse({ ok: false, error_code: status, description }, status)) as typeof fetch;

  /** The refusal a call produced, as a value: `undefined` when it succeeded. */
  async function capturedRefusal(
    fetchImpl: typeof fetch,
    method = 'sendMessage',
  ): Promise<unknown> {
    try {
      await postTelegram(fetchImpl, 'token', method, { chat_id: '1' });
      return undefined;
    } catch (err) {
      return err;
    }
  }

  /** The same refusal, narrowed to the typed error instead of cast to it. */
  async function apiRefusal(
    fetchImpl: typeof fetch,
    method = 'sendMessage',
  ): Promise<TelegramApiError> {
    const failure = await capturedRefusal(fetchImpl, method);
    if (!(failure instanceof TelegramApiError)) {
      throw new Error(`expected a TelegramApiError, got ${String(failure)}`);
    }
    return failure;
  }

  it('carries the status and Telegram description in a typed error', async () => {
    const description = 'Bad Request: caption is too long';
    const failure = await apiRefusal(refusing(400, description), 'sendPhoto');
    expect(failure.status).toBe(400);
    expect(failure.description).toBe(description);
    // The reason stays in the message, so a log line and `/status` show it.
    expect(failure.message).toContain(description);
    expect(await capturedRefusal(refusing(403, 'Forbidden: bot was blocked'))).toBeInstanceOf(
      TelegramApiError,
    );
  });

  it('hides the bot token a refusal repeats back', async () => {
    const token = 'AAHdqTcvCH1vGWJxfSeof5DsDla5BIS0';
    const failure = await apiRefusal(
      refusing(401, `Unauthorized: bot123456789:${token} is not a valid access token`),
      'getMe',
    );
    expect(failure.status).toBe(401);
    expect(failure.description).toContain('bot123456789:<token>');
    expect(failure.description).not.toContain(token);
    expect(failure.message).not.toContain(token);
  });

  it('caps the reason at 200 characters without splitting a pair', async () => {
    const failure = await apiRefusal(refusing(400, `${'x'.repeat(198)}😀${'y'.repeat(120)}`));
    // The cap counts code points, so the pair survives whole and the cut lands
    // inside the run of `y` that follows it.
    expect(failure.description).toBe(`${'x'.repeat(198)}😀${'y'}`);
    expect([...failure.description]).toHaveLength(200);
  });

  it('leaves a refusal without a reason at the bare HTTP status', async () => {
    const failure = await apiRefusal(refusing(502, ''), 'getUpdates');
    expect(failure.description).toBe('');
    expect(failure.message).toBe('Telegram Bot API HTTP 502.');
  });
});

describe('TelegramChannel ordering', () => {
  /** The gap every Telegram bubble opens with; see `telegramBubbleGap.ts`. */
  const GAP = '\u2800\n';

  it('sends to one chat in call order even when the first request is slow', async () => {
    const started: string[] = [];
    const finished: string[] = [];
    const first = deferred<void>();
    const channel = new TelegramChannel({
      token: 'token',
      getCursor: () => undefined,
      setCursor: async () => undefined,
      fetch: (async (_url: string, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body)) as { text?: string };
        // Order is what this test pins, so the gap is stripped here rather than
        // written into every assertion below.
        const text = String(body.text ?? '').replace(GAP, '');
        started.push(text);
        if (text === 'older') await first.promise;
        finished.push(text);
        return jsonResponse({ ok: true, result: { message_id: 1 } });
      }) as typeof fetch,
    });

    const older = channel.send('chat', 'older');
    const newer = channel.send('chat', 'newer');
    await Promise.resolve();
    // The newer send must not even reach the network until the older one lands.
    expect(started).toEqual(['older']);
    first.resolve();
    await Promise.all([older, newer]);
    expect(finished).toEqual(['older', 'newer']);
  });
});
