import * as http from 'http';
import { randomBytes } from 'crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createTailnetListener } from '../../src/backend/TailnetListener';
import { forwardCloudRequest } from '../../src/llm/CloudRelayForward';
import { subscribeRequestCaptures } from '../../src/sessions/requestStats';
import type { CloudRelayTargetResolver } from '../../src/llm/CloudRelayForward';
import type { ModelConfig } from '../../src/config/types';
import { findFreeLoopbackPort, listenLoopback } from '../support/listenLoopback';

const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
const model: ModelConfig = { name: 'desktop-model', provider: 'openai-compatible' };
const secretInMemory = (): string => randomBytes(24).toString('hex');

async function listen(server: http.Server): Promise<number> {
  return listenLoopback(server);
}

describe('CloudRelayForward', () => {
  let relay: ReturnType<typeof createTailnetListener> | undefined;
  let upstream: http.Server | undefined;
  afterEach(async () => {
    relay?.dispose();
    relay = undefined;
    if (upstream?.listening) await new Promise<void>((resolve) => upstream?.close(() => resolve()));
    upstream = undefined;
    vi.clearAllMocks();
  });

  async function startRelay(
    upstreamPort: number,
    key: string,
    resolver?: CloudRelayTargetResolver,
  ) {
    const port = await findFreeLoopbackPort();
    relay = createTailnetListener({
      port,
      routes: ['POST /v1/chat/completions'],
      maxBodyBytes: 1024 * 1024,
      label: 'CloudRelayTest',
      log,
      onRequest: (req, res, route, body) =>
        forwardCloudRequest({
          req,
          res,
          body,
          model,
          route,
          upstreamPath: '/v1/chat/completions',
          resolveTarget:
            resolver ??
            (async () => ({ baseUrl: `http://127.0.0.1:${upstreamPort}`, apiKey: key })),
          shutdownSignal: new AbortController().signal,
          logLine: (line) => log.info(line),
        }),
    });
    const started = relay;
    // real socket: the relay binds its own port asynchronously, so wait for the
    // bind to land rather than counting 1 ms attempts and giving up silently.
    return vi.waitFor(
      () => {
        const port = started.boundAddress()?.port;
        if (!port) throw new Error('relay did not bind');
        return port;
      },
      { timeout: 5_000 },
    );
  }

  it('replaces Authorization, drops client credentials and X-* headers, rewrites model and streams bytes', async () => {
    const secret = secretInMemory();
    const laptopValue = secretInMemory();
    let receivedHeaders: http.IncomingHttpHeaders | undefined;
    let receivedBody = '';
    upstream = http.createServer((req, res) => {
      receivedHeaders = req.headers;
      req.setEncoding('utf8');
      req.on('data', (chunk: string) => (receivedBody += chunk));
      req.on('end', () => {
        res.writeHead(200, {
          'content-type': 'text/event-stream',
          'set-cookie': 'ignored=1',
          'x-upstream-only': 'ignored',
        });
        res.write('data: first\n\n');
        // real socket: the upstream splits its stream, so the relay has to pass
        // bytes through as they arrive instead of buffering the whole body.
        setTimeout(() => res.end('data: second\n\n'), 10);
      });
    });
    const upstreamPort = await listen(upstream);
    const relayPort = await startRelay(upstreamPort, secret);
    const response = await fetch(`http://127.0.0.1:${relayPort}/v1/chat/completions`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${laptopValue}`,
        cookie: `session=${laptopValue}`,
        'x-api-key': laptopValue,
        'x-forwarded-for': '192.0.2.1',
      },
      body: JSON.stringify({ model: 'laptop-alias', messages: [] }),
    });
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe('text/event-stream');
    expect(response.headers.get('set-cookie')).toBeNull();
    expect(response.headers.get('x-upstream-only')).toBeNull();
    expect(await response.text()).toBe('data: first\n\ndata: second\n\n');
    expect(receivedHeaders?.authorization).toBe(`Bearer ${secret}`);
    expect(receivedHeaders?.cookie).toBeUndefined();
    expect(receivedHeaders?.['x-api-key']).toBeUndefined();
    expect(receivedHeaders?.['x-forwarded-for']).toBeUndefined();
    expect(JSON.parse(receivedBody)).toMatchObject({ model: 'desktop-model', messages: [] });
    const relayLines = log.info.mock.calls
      .map(([line]) => String(line))
      .filter((line) => line.startsWith('[CloudRelay]'));
    expect(relayLines).toHaveLength(1);
    expect(relayLines[0]).not.toContain(secret);
  });

  it('redacts the resolved key from an upstream error body', async () => {
    const secret = secretInMemory();
    upstream = http.createServer((_req, res) => {
      res.writeHead(401, { 'content-type': 'application/json', 'x-private': 'drop' });
      res.end(JSON.stringify({ error: `provider echoed ${secret}` }));
    });
    const upstreamPort = await listen(upstream);
    const relayPort = await startRelay(upstreamPort, secret);
    const response = await fetch(`http://127.0.0.1:${relayPort}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'desktop-model' }),
    });
    const text = await response.text();
    expect(response.status).toBe(401);
    expect(text).toContain('[redacted]');
    expect(text).not.toContain(secret);
    expect(response.headers.get('x-private')).toBeNull();
  });

  it('forwards a lone surrogate in the laptop body as U+FFFD', async () => {
    const secret = secretInMemory();
    let receivedBody = '';
    upstream = http.createServer((req, res) => {
      req.setEncoding('utf8');
      req.on('data', (chunk: string) => (receivedBody += chunk));
      req.on('end', () => {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.end('data: [DONE]\n\n');
      });
    });
    const upstreamPort = await listen(upstream);
    const relayPort = await startRelay(upstreamPort, secret);
    // A literal `\ud83d` escape rides the wire to the relay: JSON.parse keeps
    // it as a lone surrogate — what the laptop history holds after a cut — and
    // the forwarded body must replace it before Strata sees the escape.
    const response = await fetch(`http://127.0.0.1:${relayPort}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{"model":"laptop-alias","messages":[{"role":"user","content":"x\\ud83d"}]}',
    });
    expect(response.status).toBe(200);
    expect(receivedBody).not.toContain('\\ud83d');
    expect(receivedBody).toContain('\uFFFD');
    expect(JSON.parse(receivedBody).model).toBe('desktop-model');
  });

  it('returns a resolver failure as 502 with the key name and no value', async () => {
    const secret = secretInMemory();
    let upstreamCalls = 0;
    upstream = http.createServer((_req, res) => {
      upstreamCalls += 1;
      res.end();
    });
    const upstreamPort = await listen(upstream);
    const relayPort = await startRelay(upstreamPort, secret, async () => {
      throw new Error('OpenRouter: no token in SecretStorage (key: test.secret.reference).');
    });
    const response = await fetch(`http://127.0.0.1:${relayPort}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'desktop-model' }),
    });
    const text = await response.text();
    expect(response.status).toBe(502);
    expect(text).toContain('test.secret.reference');
    expect(text).not.toContain(secret);
    expect(upstreamCalls).toBe(0);
  });

  it('aborts the upstream when the laptop disconnects mid-stream', async () => {
    const upstreamClosed = new Promise<void>((resolve) => {
      upstream = http.createServer((_req, res) => {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write('data: first\n\n');
        res.once('close', resolve);
        // real socket: a stand-in for a stream that never ends by itself; the
        // close handler below clears it, so it only holds the response open.
        const timer = setTimeout(() => res.end('data: last\n\n'), 30_000);
        res.once('close', () => clearTimeout(timer));
      });
    });
    const upstreamPort = await listen(upstream!);
    const relayPort = await startRelay(upstreamPort, secretInMemory());
    const controller = new AbortController();
    const response = await fetch(`http://127.0.0.1:${relayPort}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'desktop-model' }),
      signal: controller.signal,
    });
    const reader = response.body!.getReader();
    expect((await reader.read()).done).toBe(false);
    controller.abort();
    // kept: awaits the upstream's real close event; the 1 s arm is a deadline
    // guard for when the abort never reaches the upstream, not a sleep.
    await Promise.race([
      upstreamClosed,
      new Promise((_, reject) =>
        setTimeout(() => reject(new Error('upstream was not aborted')), 1000),
      ),
    ]);
  });

  // Monitor criterion 6: the desktop Monitor's capture bus must see nothing from a relayed
  // request. The laptop's own log line is the only record, so no cloud entry is made here.
  it('serves a relayed request with no request capture on the desktop', async () => {
    const captures = vi.fn();
    const unsubscribe = subscribeRequestCaptures(captures);
    try {
      upstream = http.createServer((req, res) => {
        req.resume();
        req.on('end', () => {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end('{"ok":true}');
        });
      });
      const upstreamPort = await listen(upstream);
      const relayPort = await startRelay(upstreamPort, secretInMemory());
      const response = await fetch(`http://127.0.0.1:${relayPort}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'laptop-alias', messages: [] }),
      });
      expect(response.status).toBe(200);
      expect(await response.text()).toBe('{"ok":true}');
      await vi.waitFor(() =>
        expect(log.info).toHaveBeenCalledWith(expect.stringContaining('[CloudRelay]')),
      );
      expect(captures).not.toHaveBeenCalled();
    } finally {
      unsubscribe();
    }
  });
});
