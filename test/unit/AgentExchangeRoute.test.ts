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
    expect(() => mapExchangeState('future-terminal', false)).toThrow('unmapped terminal exchange state: future-terminal');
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
      { seq: 1, eventId: 'accepted-1', ts: 1, exchangeId: id, workspace: '/workspace', from: 'claude', senderSessionId: sessionId, type: 'state', state: 'accepted' },
      { seq: 2, eventId: `verdict-${id}`, ts: 2, exchangeId: id, workspace: '/workspace', from: 'claude', senderSessionId: sessionId, type: 'verdict', state: 'completed', detail: 'turn failed (model failed); retained for read-verdict' },
    ];
    fs.writeFileSync(logPath, `${rows.map((row) => JSON.stringify(row)).join('\n')}\n`);
    const call = async (query: string) => {
      let status = 0;
      let body = '';
      const res = {
        writeHead: (code: number) => { status = code; },
        end: (text: string) => { body = text; },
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
      expect((await call(`id=${id}&from=codex&kind=codex&sessionId=${sessionId}`)).status).toBe(404);
      expect((await call(`id=${id}&from=claude&kind=claude&sessionId=00000000-0000-4000-8000-000000000202`)).status).toBe(404);
      expect((await call('id=unknown&from=claude')).status).toBe(404);
      expect((await call(`id=${id}&from=claude&kind=codex&sessionId=${sessionId}`)).status).toBe(400);

      expect((await call(`id=${id}&from=claude&kind=claude&sessionId=${sessionId}`)).body['state']).toBe('failed');
      fs.mkdirSync(path.dirname(verdictArtifactPath(root, id)), { recursive: true });
      fs.writeFileSync(verdictArtifactPath(root, id), 'Forge failed: model failed');
      const withArtifact = await call(`id=${id}&from=claude&kind=claude&sessionId=${sessionId}`);
      expect(withArtifact.body).toMatchObject({ state: 'failed', failureState: 'completed', hasVerdict: true });
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
