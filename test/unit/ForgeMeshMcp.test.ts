import { EventEmitter } from 'events';
import { PassThrough } from 'stream';
import type { ChildProcess } from 'child_process';
import { spawn } from 'child_process';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import {
  CompatibilityCallToolResultSchema,
  type RequestMeta,
} from '@modelcontextprotocol/sdk/types.js';
import { describe, expect, it, vi } from 'vitest';
import {
  callerIdentity,
  createForgeMeshServer,
  resultText,
  stillRunningText,
  waitingFooter,
} from '../../src/agentMesh/mcp/forgeMeshMcp';

type FakeResult = { code?: number; stdout?: string; stderr?: string; hold?: boolean };

async function mcpHarness(
  answer: (args: readonly string[]) => FakeResult,
  identity: { env?: NodeJS.ProcessEnv; meta?: RequestMeta } = {},
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>,
) {
  const children: ChildProcess[] = [];
  const spawnChild = ((_command: string, args: readonly string[]) => {
    const child = Object.assign(new EventEmitter(), {
      stdin: new PassThrough(),
      stdout: new PassThrough(),
      stderr: new PassThrough(),
      kill: vi.fn(() => {
        setImmediate(() => child.emit('close', null));
        return true;
      }),
    }) as unknown as ChildProcess;
    children.push(child);
    const response = answer(args);
    if (!response.hold) {
      setImmediate(() => {
        child.stdout?.push(response.stdout ?? '');
        child.stdout?.push(null);
        child.stderr?.push(response.stderr ?? '');
        child.stderr?.push(null);
        child.emit('close', response.code ?? 0);
      });
    }
    return child;
  }) as unknown as typeof spawn;
  const { server, close } = createForgeMeshServer({
    env: identity.env ?? { CLAUDE_CODE_SESSION_ID: 'claude-session' },
    cwd: process.cwd(),
    busScriptPath: 'fake-forge.sh',
    spawnChild,
    ...(sleep ? { sleep } : {}),
  });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'test-client', version: '1' });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  const call = (name: string, args: Record<string, unknown>, signal?: AbortSignal) =>
    client.callTool(
      { name, arguments: args, ...(identity.meta !== undefined ? { _meta: identity.meta } : {}) },
      CompatibilityCallToolResultSchema,
      signal ? { signal } : {},
    );
  return {
    call,
    children,
    close: async () => {
      close();
      await client.close();
      await server.close();
    },
  };
}

function resultTextFromMcp(result: unknown): string {
  if (
    typeof result !== 'object' ||
    result === null ||
    !('content' in result) ||
    !Array.isArray(result.content)
  )
    throw new Error('MCP tool result content was not an array.');
  const textBlocks: string[] = [];
  for (const item of result.content) {
    if (
      typeof item === 'object' &&
      item !== null &&
      'type' in item &&
      item.type === 'text' &&
      'text' in item &&
      typeof item.text === 'string'
    )
      textBlocks.push(item.text);
  }
  return textBlocks.join('\n');
}

describe('Forge mesh MCP tool protocol', () => {
  it('uses the Claude process identity from its environment', () => {
    expect(callerIdentity({ CLAUDE_CODE_SESSION_ID: 'claude-session' }, {})).toMatchObject({
      kind: 'claude',
      sessionId: 'claude-session',
    });
  });

  it('uses Codex turn metadata when no Claude identity is present', () => {
    expect(
      callerIdentity({}, { 'x-codex-turn-metadata': { session_id: 'codex-session' } }),
    ).toMatchObject({
      kind: 'codex',
      sessionId: 'codex-session',
    });
  });

  it('pins the refusal and the next step as one complete response', () => {
    expect(
      resultText({
        code: 1,
        stdout: '',
        stderr:
          "You are not linked to a Forge chat; message Forge with say first.\nforge.sh: Forge's endpoint did not accept it (see above).",
      }),
    ).toBe(
      'You are not linked to a Forge chat; message Forge with say first.\nNext: forge_ask target:"forge" once, which links this session to a Forge chat.',
    );
  });

  it('pins the running exchange response', () => {
    expect(stillRunningText('exchange-1')).toBe(
      'Still running (exchange exchange-1). Call forge_check with this id.',
    );
  });

  it('puts successful stderr notices under the Waiting for you footer', () => {
    expect(waitingFooter('forge.sh: an answer is waiting for you from chat "Review".')).toBe(
      '\n\nWaiting for you:\nforge.sh: an answer is waiting for you from chat "Review".',
    );
  });

  it('runs forge_ask through forge.sh, reads and acknowledges the answer', async () => {
    const calls: string[] = [];
    const mcp = await mcpHarness(
      (args) => {
        calls.push(args[1] ?? '');
        if (args[1] === 'say') return { stdout: '{"exchangeId":"exchange-1"}' };
        if (args[1] === 'exchange') return { stdout: '{"state":"completed","hasVerdict":true}' };
        if (args[1] === 'read-verdict') return { stdout: 'Forge answer' };
        return { stdout: 'acknowledged' };
      },
      {},
      async () => undefined,
    );
    try {
      const result = resultTextFromMcp(
        await mcp.call('forge_ask', { target: 'forge', message: 'hello' }),
      );
      expect(result).toBe('Forge answer');
      expect(calls).toEqual(['say', 'exchange', 'read-verdict', 'ack-verdict']);
    } finally {
      await mcp.close();
    }
  });

  it('says a gone answer is no longer retained instead of re-reading it (BL-057)', async () => {
    const calls: string[] = [];
    const mcp = await mcpHarness(
      (args) => {
        calls.push(args[1] ?? '');
        if (args[1] === 'exchange')
          return { stdout: '{"state":"completed","hasVerdict":false,"verdictGone":true}' };
        if (args[1] === 'read-verdict') return { stdout: 'should never be read again' };
        return { stdout: 'ack' };
      },
      {},
      async () => undefined,
    );
    try {
      const result = resultTextFromMcp(
        await mcp.call('forge_check', { exchange_id: 'exchange-ack' }),
      );
      expect(result).toBe(
        'Completed (exchange exchange-ack): its answer is no longer retained (already acknowledged, or expired unread after 24 h).',
      );
      expect(calls).toEqual(['exchange']);
    } finally {
      await mcp.close();
    }
  });

  it('returns the exchange id at the 270 second ceiling without acknowledging', async () => {
    let now = 0;
    const calls: string[] = [];
    const mcp = await mcpHarness(
      (args) => {
        calls.push(args[1] ?? '');
        return args[1] === 'say'
          ? { stdout: '{"exchangeId":"exchange-slow"}' }
          : { stdout: '{"state":"running"}' };
      },
      {},
      async () => {
        now += 270_000;
      },
    );
    const dateNow = vi.spyOn(Date, 'now').mockImplementation(() => now);
    try {
      const result = resultTextFromMcp(
        await mcp.call('forge_ask', { target: 'forge', message: 'slow' }),
      );
      expect(result).toBe(stillRunningText('exchange-slow'));
      expect(now).toBe(270_000);
      expect(calls).not.toContain('ack-verdict');
    } finally {
      dateNow.mockRestore();
      await mcp.close();
    }
  });

  it.each([
    { hasVerdict: false, expected: 'Failed: completed — turn failed (model failed)' },
    {
      hasVerdict: true,
      expected: 'Failed: completed — turn failed (model failed)\n\nForge failure body',
    },
  ])('returns failed exchanges with hasVerdict=$hasVerdict', async ({ hasVerdict, expected }) => {
    const calls: string[] = [];
    const mcp = await mcpHarness(
      (args) => {
        calls.push(args[1] ?? '');
        if (args[1] === 'say') return { stdout: '{"exchangeId":"exchange-fail"}' };
        if (args[1] === 'exchange')
          return {
            stdout: JSON.stringify({
              state: 'failed',
              failureState: 'completed',
              detail: 'turn failed (model failed)',
              hasVerdict,
            }),
          };
        if (args[1] === 'read-verdict') return { stdout: 'Forge failure body' };
        return { stdout: 'ack' };
      },
      {},
      async () => undefined,
    );
    try {
      expect(
        resultTextFromMcp(await mcp.call('forge_ask', { target: 'forge', message: 'fail' })),
      ).toBe(expected);
      expect(calls).toEqual(
        hasVerdict ? ['say', 'exchange', 'read-verdict', 'ack-verdict'] : ['say', 'exchange'],
      );
    } finally {
      await mcp.close();
    }
  });

  it('refuses missing identity and chat on non-forge targets before spawning', async () => {
    const mcp = await mcpHarness(() => ({ stdout: '' }), { env: {} });
    try {
      expect(
        resultTextFromMcp(await mcp.call('forge_ask', { target: 'forge', message: 'hello' })),
      ).toContain('no caller session identity');
      expect(mcp.children).toHaveLength(0);
    } finally {
      await mcp.close();
    }
    const withIdentity = await mcpHarness(() => ({ stdout: '' }));
    try {
      expect(
        resultTextFromMcp(
          await withIdentity.call('forge_ask', {
            target: 'codex',
            message: 'hello',
            chat: 'chat-1',
          }),
        ),
      ).toBe('chat applies to target forge only');
      expect(withIdentity.children).toHaveLength(0);
    } finally {
      await withIdentity.close();
    }
  });

  it.each([
    { target: 'forge', firstVerb: 'say' },
    { target: 'codex', firstVerb: 'send' },
  ])(
    'turns the initial $firstVerb stderr notice into the Waiting for you footer',
    async ({ target, firstVerb }) => {
      const mcp = await mcpHarness(
        (args) =>
          args[1] === firstVerb
            ? {
                stdout: '{"exchangeId":"exchange-notice"}',
                stderr: 'Forge: answer is waiting in another chat.',
              }
            : args[1] === 'exchange'
              ? { stdout: '{"state":"completed","hasVerdict":true}' }
              : { stdout: 'Answer' },
        {},
        async () => undefined,
      );
      try {
        expect(resultTextFromMcp(await mcp.call('forge_ask', { target, message: 'hello' }))).toBe(
          'Answer\n\nWaiting for you:\nForge: answer is waiting in another chat.',
        );
      } finally {
        await mcp.close();
      }
    },
  );

  it('kills the active child when the MCP call is aborted', async () => {
    const mcp = await mcpHarness(() => ({ hold: true }));
    const controller = new AbortController();
    const result = mcp.call(
      'forge_ask',
      { target: 'forge', message: 'interrupt me' },
      controller.signal,
    );
    await new Promise((resolve) => setImmediate(resolve));
    controller.abort();
    await expect(result).rejects.toThrow('AbortError');
    expect(mcp.children[0]?.kill).toHaveBeenCalled();
    await mcp.close();
  });

  it('uses forge_check with and without an exchange id', async () => {
    const calls: string[] = [];
    const mcp = await mcpHarness((args) => {
      calls.push(args[1] ?? '');
      return args[1] === 'exchange' ? { stdout: '{"state":"running"}' } : { stdout: 'chat status' };
    });
    try {
      expect(
        resultTextFromMcp(await mcp.call('forge_check', { exchange_id: 'exchange-check' })),
      ).toContain('Still running');
      expect(resultTextFromMcp(await mcp.call('forge_check', {}))).toBe('chat status');
      expect(calls).toEqual(['exchange', 'status']);
    } finally {
      await mcp.close();
    }
  });
});
