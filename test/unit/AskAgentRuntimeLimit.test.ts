import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { makeAskAgentRuntime } from '../../src/agentMesh/links/askAgentRuntime';
import { codexThreadIsLive } from '../../src/agentMesh/links/codexThreadLiveness';
import type { CliAgentDriver } from '../../src/cliAgents/CliAgentDriver';
import { AgentLinksConfigSchema } from '../../src/config/agentBusSchema';
import type { ForgeConfig } from '../../src/config/types';
import type { AgentLink } from '../../src/agentMesh/links/chatAgentLinks';

vi.mock('../../src/agentMesh/bus/agentBus', () => ({
  busPaths: () => ({
    root: '/bus',
    inbox: '/bus/inbox',
    outbox: '/bus/outbox',
    endpoint: '/bus/endpoint',
    script: '/bus/forge.sh',
  }),
  clearExchange: vi.fn(),
  ensureBus: vi.fn(),
  newBusId: () => 'fg-test-exchange',
  replyFile: (_paths: unknown, id: string) => `/bus/outbox/${id}-reply.md`,
  waitForReply: vi.fn(async () => undefined),
  withdrawQuestion: vi.fn(),
  writeQuestion: vi.fn(),
}));
vi.mock('../../src/agentMesh/bus/codexDelivery', () => ({
  codexMessage: vi.fn(() => 'message'),
  queueToCodex: vi.fn(async () => undefined),
}));
vi.mock('../../src/agentMesh/links/codexThreadLiveness', () => ({
  codexThreadIsLive: vi.fn(),
}));

const codexLink: AgentLink = {
  kind: 'codex',
  sessionId: '01a1ab00-0000-4000-8000-000000000000',
  cwd: 'C:/repo',
  title: 'Forge · Codex',
  linkedAt: 1,
  lastUsedAt: 1,
  origin: 'forge-created',
};

function codexConfig(configOverrides: Record<string, unknown> = {}): ForgeConfig {
  return {
    agent_bus: { enabled: true, codex_cli: process.execPath },
    agent_links: AgentLinksConfigSchema.parse(configOverrides),
  } as ForgeConfig;
}

function codexRuntime(config: ForgeConfig) {
  return makeAskAgentRuntime({
    getConfig: () => config,
    driver: { run: vi.fn() } as unknown as CliAgentDriver,
  });
}

beforeEach(() => {
  vi.mocked(codexThreadIsLive).mockReset();
});
afterEach(() => {
  vi.useRealTimers();
});

function headlessRun(
  waitLimitMs?: number,
  agentLinks: Record<string, unknown> = {},
  result: Awaited<ReturnType<CliAgentDriver['run']>> = { status: 'completed', finalText: 'ok' },
) {
  const run = vi.fn(async () => result);
  const runtime = makeAskAgentRuntime({
    // An existing absolute path, so the CLI resolver accepts it as is.
    getConfig: () =>
      ({
        agent_bus: { enabled: true, claude_cli: process.execPath },
        agent_links: AgentLinksConfigSchema.parse(agentLinks),
      }) as ForgeConfig,
    driver: { run } as unknown as CliAgentDriver,
    ...(waitLimitMs ? { waitLimitMs } : {}),
  });
  return { run, runtime };
}

describe('ask_agent runtime wait limit', () => {
  const request = {
    agent: 'claude' as const,
    link: {
      kind: 'claude' as const,
      sessionId: '11111111-1111-4111-8111-111111111111',
      cwd: 'C:/repo',
      title: 'Forge · claude',
      linkedAt: 1,
      lastUsedAt: 1,
      origin: 'forge-created' as const,
    },
    prompt: 'review',
    sessionTitle: 'Forge · claude',
    signal: new AbortController().signal,
    onSessionId: vi.fn(),
  };

  it('passes the limit to the headless CLI run', async () => {
    const { run, runtime } = headlessRun(30 * 60_000);
    expect(await runtime.runHeadless(request)).toEqual({ status: 'completed', finalText: 'ok' });
    expect(run).toHaveBeenCalledWith(expect.objectContaining({ timeoutMs: 30 * 60_000 }));
  });

  it('gives the CLI run the agent_links.headless_timeout_ms default when no limit is set', async () => {
    const { run, runtime } = headlessRun();
    await runtime.runHeadless(request);
    expect(run).toHaveBeenCalledWith(expect.objectContaining({ timeoutMs: 2_700_000 }));
  });

  it('reads agent_links.headless_timeout_ms from the config', async () => {
    const { run, runtime } = headlessRun(undefined, { headless_timeout_ms: 1_234_000 });
    await runtime.runHeadless(request);
    expect(run).toHaveBeenCalledWith(expect.objectContaining({ timeoutMs: 1_234_000 }));
  });

  it('applies a config edit to the next run of the same runtime', async () => {
    let links: Record<string, unknown> = {};
    const run = vi.fn(async (_options: { timeoutMs?: number }) => ({
      status: 'completed' as const,
      finalText: 'ok',
    }));
    const runtime = makeAskAgentRuntime({
      getConfig: () =>
        ({
          agent_bus: { enabled: true, claude_cli: process.execPath },
          agent_links: AgentLinksConfigSchema.parse(links),
        }) as ForgeConfig,
      driver: { run } as unknown as CliAgentDriver,
    });
    await runtime.runHeadless(request);
    links = { headless_timeout_ms: 1_234_000 };
    await runtime.runHeadless(request);
    expect(run.mock.calls[0]?.[0]).toEqual(expect.objectContaining({ timeoutMs: 2_700_000 }));
    expect(run.mock.calls[1]?.[0]).toEqual(expect.objectContaining({ timeoutMs: 1_234_000 }));
  });

  it('lets a waitLimitMs given by the caller win over the config', async () => {
    const { run, runtime } = headlessRun(30 * 60_000, { headless_timeout_ms: 1_234_000 });
    await runtime.runHeadless(request);
    expect(run).toHaveBeenCalledWith(expect.objectContaining({ timeoutMs: 30 * 60_000 }));
  });

  it('names the setting when a headless run times out on the config limit', async () => {
    const { runtime } = headlessRun(
      undefined,
      {},
      {
        status: 'timed_out',
        finalText: '',
        error: 'claude CLI exceeded 2700000ms timeout.',
      },
    );
    const result = await runtime.runHeadless(request);
    expect(result.status).toBe('timed_out');
    expect(result.error).toBe(
      'claude CLI exceeded 2700000ms timeout (agent_links.headless_timeout_ms).',
    );
  });

  it('keeps the driver message when the caller set the limit', async () => {
    const { runtime } = headlessRun(
      30 * 60_000,
      {},
      {
        status: 'timed_out',
        finalText: '',
        error: 'claude CLI exceeded 1800000ms timeout.',
      },
    );
    const result = await runtime.runHeadless(request);
    expect(result.error).toBe('claude CLI exceeded 1800000ms timeout.');
  });

  it('uses the 15-second default so a stubbed 10-second Codex check counts as live', async () => {
    vi.useFakeTimers();
    vi.mocked(codexThreadIsLive).mockImplementation(
      () => new Promise<boolean>((resolve) => setTimeout(() => resolve(true), 10_000)),
    );
    const runtime = codexRuntime(codexConfig());
    const checking = runtime.isLive('codex', codexLink);
    vi.advanceTimersByTime(10_000);
    await expect(checking).resolves.toBe(true);
    expect(AgentLinksConfigSchema.parse({}).codex_liveness_timeout_ms).toBe(15_000);
    expect(codexThreadIsLive).toHaveBeenCalledWith(
      codexLink.sessionId,
      expect.objectContaining({ timeoutMs: 15_000 }),
    );
  });

  it('passes an agent_links Codex liveness timeout override to discovery', async () => {
    vi.mocked(codexThreadIsLive).mockResolvedValue(true);
    const runtime = codexRuntime(codexConfig({ codex_liveness_timeout_ms: 25_000 }));
    await expect(runtime.isLive('codex', codexLink)).resolves.toBe(true);
    expect(codexThreadIsLive).toHaveBeenCalledWith(
      codexLink.sessionId,
      expect.objectContaining({ timeoutMs: 25_000 }),
    );
  });

  it('names the Codex thread and exchange when a live ask times out', async () => {
    const runtime = makeAskAgentRuntime({
      getConfig: () => codexConfig(),
      driver: { run: vi.fn() } as unknown as CliAgentDriver,
      waitLimitMs: 1,
    });
    const result = await runtime.sendLive(
      'codex',
      codexLink,
      'review',
      new AbortController().signal,
    );
    expect(result.status).toBe('timed_out');
    expect(result.error).toBe(
      'The linked Codex thread 01a1ab00-0000-4000-8000-000000000000 did not reply before the wait limit (exchange fg-test-exchange).',
    );
  });
});
