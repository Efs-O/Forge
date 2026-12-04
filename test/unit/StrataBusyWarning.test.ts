import { describe, expect, it, vi, type Mock } from 'vitest';
import type { ModelConfig } from '../../src/config/types';
import { startStrataBusyWarning } from '../../src/sidebar/turn/strataBusyWarning';
import type { HostToWebview } from '../../src/sidebar/messageBridge';

const strataModel: ModelConfig = {
  name: 'strata',
  provider: 'openai-compatible',
  endpoint: 'http://127.0.0.1:8092',
  model: 'iq2_xs',
  unload_path: '/unload',
};

// The engine this model's requests go to, and another Strata engine: a chat
// is counted as load here only when its `engineOf` answers with the first.
const thisEngine = 'http://127.0.0.1:8092';
const otherEngine = 'http://127.0.0.1:8091';

function status(inFlight: number, capacity = 2, model = 'iq2_xs'): Response {
  return new Response(
    JSON.stringify({
      service: 'strata',
      model,
      loaded: true,
      concurrency: { serving: capacity },
      activity: { in_flight: inFlight },
    }),
    { status: 200 },
  );
}

/** A macrotask boundary instead of a 0 ms timer: the hint is decided on the
 *  status request's promise chain (`startStrataBusyWarning` schedules no timers
 *  of its own), and Node drains every pending microtask before the next
 *  macrotask, so this proves an absent hint instead of guessing how long it
 *  needs. */
function settleWarning(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

/** A chat's engine, as the turn services answer it: undefined when its model
 *  cannot be resolved, so the caller must not count it. */
function engines(map: Record<string, string | undefined>) {
  return (conversationId: string) => map[conversationId];
}

function run(
  fetchImpl: typeof fetch,
  streamingIds: ReadonlySet<string> = new Set(),
  model: ModelConfig = strataModel,
  engineOf?: (conversationId: string) => string | undefined,
): { fetch: Mock<typeof globalThis.fetch>; post: ReturnType<typeof vi.fn> } {
  const fetch = vi.fn<typeof globalThis.fetch>(fetchImpl);
  const post = vi.fn<(message: HostToWebview) => void>();
  startStrataBusyWarning(model, 'current', streamingIds, post, undefined, fetch, engineOf);
  return { fetch, post };
}

describe('Strata busy turn warning', () => {
  it('posts one warning with the current in-flight and serving-limit numbers', async () => {
    const { post } = run(vi.fn(async () => status(2)));
    await vi.waitFor(() => expect(post).toHaveBeenCalledOnce());
    expect(post).toHaveBeenCalledWith({
      type: 'notice',
      severity: 'warning',
      conversationId: 'current',
      message:
        'Strata is already serving 2 chat(s), its limit at full speed is 2. This chat will share the engine, and every running chat will slow down.',
    });
  });

  it('does not warn below capacity when no other conversation is streaming', async () => {
    const { fetch, post } = run(vi.fn(async () => status(1)));
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledOnce());
    await settleWarning();
    expect(post).not.toHaveBeenCalled();
  });

  it('counts other conversations streaming in this window when status is lower', async () => {
    // The two chats on another engine are no longer counted, so the hint
    // depends on its own engine's status alone (see the case below); these
    // two are on this engine, which is what the case has always meant.
    const { post } = run(
      vi.fn(async () => status(0)),
      new Set(['current', 'other-a', 'other-b']),
      strataModel,
      engines({ 'other-a': thisEngine, 'other-b': thisEngine }),
    );
    await vi.waitFor(() => expect(post).toHaveBeenCalledOnce());
    expect(post.mock.calls[0]![0]).toMatchObject({
      type: 'notice',
      message: expect.stringContaining('serving 2 chat(s)'),
    });
  });

  it('does not warn when the other streaming chats run on another engine', async () => {
    // The owner's complaint: this chat sits on the idle engine on 8092,
    // capacity 1, status 0, and the two other streaming chats are on 8091.
    const { fetch, post } = run(
      vi.fn(async () => status(0, 1)),
      new Set(['current', 'other-a', 'other-b']),
      strataModel,
      engines({ 'other-a': otherEngine, 'other-b': otherEngine }),
    );
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledOnce());
    await settleWarning();
    expect(post).not.toHaveBeenCalled();
  });

  it('warns when another streaming chat shares this engine and status shows no load', async () => {
    const { post } = run(
      vi.fn(async () => status(0, 1)),
      new Set(['current', 'other-a']),
      strataModel,
      engines({ 'other-a': thisEngine }),
    );
    await vi.waitFor(() => expect(post).toHaveBeenCalledOnce());
    expect(post).toHaveBeenCalledWith({
      type: 'notice',
      severity: 'warning',
      conversationId: 'current',
      message:
        'Strata is already serving 1 chat(s), its limit at full speed is 1. This chat will share the engine, and every running chat will slow down.',
    });
  });

  it('warns from the in-flight count when no other chat is on this engine', async () => {
    const { post } = run(
      vi.fn(async () => status(1, 1)),
      new Set(['current']),
      strataModel,
    );
    await vi.waitFor(() => expect(post).toHaveBeenCalledOnce());
    expect(post).toHaveBeenCalledWith({
      type: 'notice',
      severity: 'warning',
      conversationId: 'current',
      message:
        'Strata is already serving 1 chat(s), its limit at full speed is 1. This chat will share the engine, and every running chat will slow down.',
    });
  });

  it('does not count a streaming chat whose model cannot be resolved', async () => {
    const { fetch, post } = run(
      vi.fn(async () => status(0, 1)),
      new Set(['current', 'other-x']),
      strataModel,
      engines({}),
    );
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledOnce());
    await settleWarning();
    expect(post).not.toHaveBeenCalled();
  });

  it('compares engines by origin, so an endpoint written with a trailing slash is this engine', async () => {
    const { post } = run(
      vi.fn(async () => status(0, 1)),
      new Set(['current', 'other-a']),
      { ...strataModel, endpoint: 'http://127.0.0.1:8092/' },
      engines({ 'other-a': thisEngine }),
    );
    await vi.waitFor(() => expect(post).toHaveBeenCalledOnce());
    expect(post.mock.calls[0]![0]).toMatchObject({
      type: 'notice',
      message: expect.stringContaining('serving 1 chat(s)'),
    });
  });

  it('does not warn when no engine lookup is wired at all', async () => {
    // Nothing can say another chat shares this engine, so the hint falls back
    // to this engine's own status alone rather than guessing from chat counts.
    const { post } = run(
      vi.fn(async () => status(0, 1)),
      new Set(['current', 'other-a', 'other-b']),
    );
    await settleWarning();
    expect(post).not.toHaveBeenCalled();
  });

  it('does not fetch for a model without the managed Strata unload path', async () => {
    const nonStrata = { ...strataModel, unload_path: undefined };
    const { fetch, post } = run(
      vi.fn(async () => status(2)),
      new Set(),
      nonStrata,
    );
    expect(fetch).not.toHaveBeenCalled();
    expect(post).not.toHaveBeenCalled();
  });

  it('does not fetch status from a remote managed endpoint', async () => {
    const remoteModel = { ...strataModel, endpoint: 'https://models.example.test' };
    const { fetch, post } = run(
      vi.fn(async () => status(2)),
      new Set(),
      remoteModel,
    );
    expect(fetch).not.toHaveBeenCalled();
    expect(post).not.toHaveBeenCalled();
  });

  it.each([
    ['rejects', vi.fn<typeof fetch>().mockRejectedValue(new Error('offline'))],
    [
      'times out',
      vi.fn<typeof fetch>().mockRejectedValue(new DOMException('timeout', 'TimeoutError')),
    ],
    ['reports a different model', vi.fn(async () => status(2, 2, 'other-model'))],
    ['returns an invalid schema', vi.fn(async () => new Response('{}', { status: 200 }))],
  ])('continues without a notice when the status read %s', async (_case, fetchImpl) => {
    const { fetch, post } = run(fetchImpl as typeof fetch);
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledOnce());
    await settleWarning();
    expect(post).not.toHaveBeenCalled();
  });

  it('starts the check once for the turn, outside the model-request loop', async () => {
    const { fetch, post } = run(vi.fn(async () => status(2)));
    // runModelTurn calls this helper once before entering the loop, regardless
    // of how many tool rounds (and model requests) that loop performs.
    await vi.waitFor(() => expect(post).toHaveBeenCalledOnce());
    expect(fetch).toHaveBeenCalledOnce();
  });
});
