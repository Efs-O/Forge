import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const state = {
  busHome: '',
  claudeDelivered: [] as string[],
  codexDelivered: [] as string[],
};

vi.mock('../../src/agentMesh/bus/agentBus', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/agentMesh/bus/agentBus')>();
  return {
    ...actual,
    busPaths: (home?: string) => actual.busPaths(home ?? state.busHome),
  };
});

vi.mock('../../src/agentMesh/bus/claudePeer', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/agentMesh/bus/claudePeer')>();
  return {
    ...actual,
    readClaudeSessions: () => [
      {
        pid: 12345,
        sessionId: '22222222-2222-4222-8222-222222222222',
        cwd: state.busHome,
        startedAt: 1,
        kind: 'interactive',
        entrypoint: 'cli',
      },
    ],
    sendPeerMessage: async (_session: unknown, _from: string, message: string) => {
      state.claudeDelivered.push(message);
      const match = /reply ([0-9a-f-]{36})/.exec(message);
      if (match) {
        const replyPath = path.join(
          state.busHome,
          '.forge',
          'agent-bus',
          'outbox',
          `${match[1]}-reply.md`,
        );
        await fs.mkdir(path.dirname(replyPath), { recursive: true });
        await fs.writeFile(replyPath, 'claude answer via exchange id', 'utf8');
      }
    },
  };
});

vi.mock('../../src/agentMesh/bus/codexDelivery', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/agentMesh/bus/codexDelivery')>();
  return {
    ...actual,
    queueToCodex: async (_cli: unknown, _threadId: string, message: string) => {
      state.codexDelivered.push(message);
      const match = /outbox[\\/]([0-9a-f-]{36})-reply\.md/.exec(message);
      if (match) {
        const replyPath = path.join(
          state.busHome,
          '.forge',
          'agent-bus',
          'outbox',
          `${match[1]}-reply.md`,
        );
        await fs.mkdir(path.dirname(replyPath), { recursive: true });
        await fs.writeFile(replyPath, 'codex answer via exchange id', 'utf8');
      }
    },
  };
});

import { makeAskAgentRuntime } from '../../src/agentMesh/links/askAgentRuntime';
import type { AgentLink } from '../../src/agentMesh/links/chatAgentLinks';
import type { ForgeConfig } from '../../src/config/types';

const EXCHANGE_ID = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
const SENDER_ID = '11111111-1111-4111-8111-111111111111';
const CLAUDE_TARGET_ID = '22222222-2222-4222-8222-222222222222';
const CODEX_TARGET_ID = '33333333-3333-4333-8333-333333333333';

function makeConfig(): ForgeConfig {
  return {
    agent_bus: { enabled: true },
    agent_links: {
      open_panel: 'every_ask',
      panel_live_timeout_ms: 5_000,
      codex_liveness_timeout_ms: 5_000,
      headless_timeout_ms: 60_000,
    },
  } as ForgeConfig;
}

describe('live direct-ask question id (A5)', () => {
  beforeEach(async () => {
    state.busHome = await fs.mkdtemp(path.join(os.tmpdir(), 'forge-a5-live-qid-'));
    state.claudeDelivered = [];
    state.codexDelivered = [];
  });

  afterEach(async () => {
    await fs.rm(state.busHome, { recursive: true, force: true });
  });

  it('uses the exchange id as the live Claude question id and reads the reply written under it', async () => {
    const runtime = makeAskAgentRuntime({ getConfig: makeConfig });
    const link: AgentLink = {
      kind: 'claude',
      sessionId: CLAUDE_TARGET_ID,
      cwd: state.busHome,
      title: 'Claude Target',
      origin: 'user-set',
      linkedAt: 1,
      lastUsedAt: 1,
    };
    const result = await runtime.sendLive(
      'claude',
      link,
      'Hello live Claude',
      new AbortController().signal,
      'ask',
      undefined,
      { kind: 'agent', agent: 'antigravity', sessionId: SENDER_ID, exchangeId: EXCHANGE_ID },
    );
    expect(state.claudeDelivered).toHaveLength(1);
    expect(state.claudeDelivered[0]).toContain(`reply ${EXCHANGE_ID}`);
    expect(result).toEqual({ status: 'completed', finalText: 'claude answer via exchange id' });
  });

  it('uses the exchange id as the live Codex question id and reads the reply written under it', async () => {
    const runtime = makeAskAgentRuntime({ getConfig: makeConfig });
    const link: AgentLink = {
      kind: 'codex',
      sessionId: CODEX_TARGET_ID,
      cwd: state.busHome,
      title: 'Codex Target',
      origin: 'user-set',
      linkedAt: 1,
      lastUsedAt: 1,
    };
    const result = await runtime.sendLive(
      'codex',
      link,
      'Hello live Codex',
      new AbortController().signal,
      'ask',
      undefined,
      { kind: 'agent', agent: 'antigravity', sessionId: SENDER_ID, exchangeId: EXCHANGE_ID },
    );
    expect(state.codexDelivered).toHaveLength(1);
    expect(state.codexDelivered[0]).toContain(`${EXCHANGE_ID}-reply.md`);
    expect(result).toEqual({ status: 'completed', finalText: 'codex answer via exchange id' });
  });
});
