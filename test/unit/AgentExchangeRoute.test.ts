import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { describe, expect, it } from 'vitest';
import { handleAgentExchange, mapExchangeState } from '../../src/backend/agentExchangeRoute';
import { TERMINAL_STATES } from '../../src/agentMesh/state/deliveryState';
import type { BusPaths } from '../../src/agentMesh/bus/agentBus';
import { verdictArtifactPath } from '../../src/agentMesh/state/verdictArtifact';

describe('agent exchange state mapping', () => {
  it('maps every terminal state without reporting it as running', () => {
    for (const state of TERMINAL_STATES) {
      expect(mapExchangeState(state, false)).toBe('failed');
    }
  });

  it('requires a retained verdict to report completion', () => {
    expect(mapExchangeState('completed', true)).toBe('completed');
    expect(mapExchangeState('recovered', true)).toBe('completed');
    expect(mapExchangeState(undefined, false)).toBe('running');
  });

  it('refuses unmapped terminal states rather than hiding them as running', () => {
    expect(() => mapExchangeState('future-terminal', false)).toThrow(
      'unmapped terminal exchange state: future-terminal',
    );
  });
});

describe('GET /agent/exchange', () => {
  it('requires a matching sender identity and a retained verdict file', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-agent-exchange-route-'));
    const paths: BusPaths = { root, inbox: '', outbox: '', endpoint: '', script: '' };
    const id = 'exchange-test-1';
    const sessionId = '00000000-0000-4000-8000-000000000101';
    const logPath = path.join(root, 'exchanges.jsonl');
    const rows = [
      {
        seq: 1,
        eventId: 'accepted-1',
        ts: 1,
        exchangeId: id,
        workspace: '/workspace',
        from: 'claude',
        senderSessionId: sessionId,
        type: 'state',
        state: 'accepted',
      },
      {
        seq: 2,
        eventId: `verdict-${id}`,
        ts: 2,
        exchangeId: id,
        workspace: '/workspace',
        from: 'claude',
        senderSessionId: sessionId,
        type: 'verdict',
        state: 'completed',
        detail: 'turn failed (model failed); retained for read-verdict',
      },
    ];
    fs.writeFileSync(logPath, `${rows.map((row) => JSON.stringify(row)).join('\n')}\n`);
    const call = async (query: string) => {
      let status = 0;
      let body = '';
      const res = {
        writeHead: (code: number) => {
          status = code;
        },
        end: (text: string) => {
          body = text;
        },
      } as unknown as import('http').ServerResponse;
      await handleAgentExchange(
        { method: 'GET' } as import('http').IncomingMessage,
        res,
        new URL(`http://localhost/agent/exchange?${query}`),
        paths,
      );
      return { status, body: JSON.parse(body) as Record<string, unknown> };
    };
    try {
      expect((await call(`id=${id}&from=codex&kind=codex&sessionId=${sessionId}`)).status).toBe(
        404,
      );
      expect(
        (
          await call(
            `id=${id}&from=claude&kind=claude&sessionId=00000000-0000-4000-8000-000000000202`,
          )
        ).status,
      ).toBe(404);
      expect((await call('id=unknown&from=claude')).status).toBe(404);
      expect((await call(`id=${id}&from=claude&kind=codex&sessionId=${sessionId}`)).status).toBe(
        400,
      );

      expect(
        (await call(`id=${id}&from=claude&kind=claude&sessionId=${sessionId}`)).body['state'],
      ).toBe('failed');
      fs.mkdirSync(path.dirname(verdictArtifactPath(root, id)), { recursive: true });
      fs.writeFileSync(verdictArtifactPath(root, id), 'Forge failed: model failed');
      const withArtifact = await call(`id=${id}&from=claude&kind=claude&sessionId=${sessionId}`);
      expect(withArtifact.body).toMatchObject({
        state: 'failed',
        failureState: 'completed',
        hasVerdict: true,
      });
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('reports a completed exchange as completed after its verdict was acknowledged (BL-057)', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-agent-exchange-ack-'));
    const paths: BusPaths = { root, inbox: '', outbox: '', endpoint: '', script: '' };
    const id = 'exchange-acked-1';
    const sessionId = '00000000-0000-4000-8000-000000000101';
    const rows = [
      {
        seq: 1,
        eventId: 'accepted-1',
        ts: 1,
        exchangeId: id,
        workspace: '/workspace',
        from: 'claude',
        senderSessionId: sessionId,
        type: 'state',
        state: 'accepted',
      },
      {
        seq: 2,
        eventId: `verdict-${id}`,
        ts: 2,
        exchangeId: id,
        workspace: '/workspace',
        from: 'claude',
        senderSessionId: sessionId,
        type: 'verdict',
        state: 'completed',
        detail: 'answer retained for read-verdict',
      },
    ];
    fs.writeFileSync(
      path.join(root, 'exchanges.jsonl'),
      `${rows.map((row) => JSON.stringify(row)).join('\n')}\n`,
    );
    const query = `id=${id}&from=claude&kind=claude&sessionId=${sessionId}`;
    const call = async () => {
      let status = 0;
      let body = '';
      const res = {
        writeHead: (code: number) => {
          status = code;
        },
        end: (text: string) => {
          body = text;
        },
      } as unknown as import('http').ServerResponse;
      await handleAgentExchange(
        { method: 'GET' } as import('http').IncomingMessage,
        res,
        new URL(`http://localhost/agent/exchange?${query}`),
        paths,
      );
      return { status, body: JSON.parse(body) as Record<string, unknown> };
    };
    try {
      // The answer is still on disk: completion, and the text can be fetched.
      fs.mkdirSync(path.dirname(verdictArtifactPath(root, id)), { recursive: true });
      fs.writeFileSync(verdictArtifactPath(root, id), 'the answer');
      expect(await call()).toMatchObject({
        status: 200,
        body: { state: 'completed', hasVerdict: true },
      });
      // Acknowledgment deletes the file and writes no row of its own. A caller
      // that re-checks its own id must not be told the exchange failed, and the
      // flag names the answer gone without claiming which way it went: the
      // maintenance sweep removes an unread answer the same way (BL-059).
      fs.rmSync(verdictArtifactPath(root, id));
      expect(await call()).toMatchObject({
        status: 200,
        body: { state: 'completed', hasVerdict: false, verdictGone: true },
      });
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('keeps a recovered exchange completed and a turn-failed one failed when neither file is left (BL-057)', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-agent-exchange-gone-'));
    const paths: BusPaths = { root, inbox: '', outbox: '', endpoint: '', script: '' };
    const sessionId = '00000000-0000-4000-8000-000000000101';
    const rows = (id: string, state: string, detail: string) => [
      {
        seq: 1,
        eventId: `accepted-${id}`,
        ts: 1,
        exchangeId: id,
        workspace: '/workspace',
        from: 'claude',
        senderSessionId: sessionId,
        type: 'state',
        state: 'accepted',
      },
      {
        seq: 2,
        eventId: `verdict-${id}`,
        ts: 2,
        exchangeId: id,
        workspace: '/workspace',
        from: 'claude',
        senderSessionId: sessionId,
        type: 'verdict',
        state,
        detail,
      },
    ];
    const all = [
      ...rows('exchange-recovered-1', 'recovered', 'recovery reply retained for read-verdict'),
      ...rows(
        'exchange-turnfailed-1',
        'completed',
        'turn failed (model failed); retained for read-verdict',
      ),
    ];
    fs.writeFileSync(
      path.join(root, 'exchanges.jsonl'),
      `${all.map((row) => JSON.stringify(row)).join('\n')}\n`,
    );
    const call = async (id: string) => {
      let status = 0;
      let body = '';
      const res = {
        writeHead: (code: number) => {
          status = code;
        },
        end: (text: string) => {
          body = text;
        },
      } as unknown as import('http').ServerResponse;
      await handleAgentExchange(
        { method: 'GET' } as import('http').IncomingMessage,
        res,
        new URL(
          `http://localhost/agent/exchange?id=${id}&from=claude&kind=claude&sessionId=${sessionId}`,
        ),
        paths,
      );
      return { status, body: JSON.parse(body) as Record<string, unknown> };
    };
    try {
      // Neither exchange has an artifact on disk. A recovered answer that went
      // is still a completed exchange; a turn that failed its own model run is
      // still failed, gone flag or not.
      expect(await call('exchange-recovered-1')).toMatchObject({
        status: 200,
        body: { state: 'completed', hasVerdict: false, verdictGone: true },
      });
      expect(await call('exchange-turnfailed-1')).toMatchObject({
        status: 200,
        body: { state: 'failed', failureState: 'completed', hasVerdict: false, verdictGone: true },
      });
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
