import { afterEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { startDirectAsk } from '../../src/agentMesh/links/directAgentAsk';
import { resetHeadlessSessionGuardForTests } from '../../src/agentMesh/links/headlessSessionGuard';
import {
  readVerdictArtifact,
  waitingVerdictsForSession,
} from '../../src/agentMesh/state/verdictArtifact';
import { readEvents } from '../../src/agentMesh/state/exchangeLog';
import { busPaths } from '../../src/agentMesh/bus/agentBus';
import type { AgentKind } from '../../src/agentMesh/links/chatAgentLinks';
import type { AskAgentRuntime } from '../../src/agentMesh/links/askAgentService';
import type { ForgeConfig } from '../../src/config/types';

const AGENTS: readonly AgentKind[] = ['claude', 'codex', 'copilot', 'antigravity'];
const dirs: string[] = [];

afterEach(async () => {
  resetHeadlessSessionGuardForTests();
  for (const dir of dirs.splice(0)) {
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

function makeConfig(): ForgeConfig {
  return {
    agent_bus: {
      enabled: true,
      antigravity_ide_store: 'antigravity-ide-test',
    },
    agent_links: {
      headless_timeout_ms: 45 * 60_000,
      codex_liveness_timeout_ms: 5_000,
    },
  } as ForgeConfig;
}

describe('direct agent pairs matrix', () => {
  for (const fromAgent of AGENTS) {
    for (const toAgent of AGENTS) {
      for (const recipientLive of [true, false]) {
        for (const senderLive of [true, false]) {
          const stores: readonly ('cli' | 'ide')[] =
            toAgent === 'antigravity' && !recipientLive ? ['cli', 'ide'] : ['cli'];
          for (const store of stores) {
            it(`${fromAgent} -> ${toAgent} (recipientLive=${recipientLive}, senderLive=${senderLive}, store=${store})`, async () => {
              const root = await fs.mkdtemp(path.join(os.tmpdir(), 'forge-direct-pair-'));
              const targetFolder = path.join(root, 'target-folder');
              const busRoot = path.join(root, 'bus');
              await fs.mkdir(targetFolder, { recursive: true });
              await fs.mkdir(busRoot, { recursive: true });
              dirs.push(root);

              const senderId = `10000000-0000-4000-8000-${String(AGENTS.indexOf(fromAgent)).padStart(12, '0')}`;
              const targetId = `20000000-0000-4000-8000-${String(AGENTS.indexOf(toAgent)).padStart(12, '0')}`;
              const ideStore = store === 'ide';
              const sendLive = vi.fn<AskAgentRuntime['sendLive']>(async () => ({
                status: 'completed' as const,
                finalText: `live-reply-from-${toAgent}`,
              }));
              const runHeadless = vi.fn<AskAgentRuntime['runHeadless']>(async ({ onSessionId }) => {
                onSessionId(targetId);
                return {
                  status: 'completed' as const,
                  finalText: `headless-reply-from-${toAgent}`,
                };
              });
              const runtime: AskAgentRuntime = {
                openPanel: vi.fn(async () => 'unavailable' as const),
                isLive: vi.fn(async (_agent, link) => {
                  if (link.sessionId === targetId) return recipientLive;
                  if (link.sessionId === senderId) return senderLive;
                  return false;
                }),
                hasLocalTranscript: vi.fn(() => true),
                sendLive,
                runHeadless,
              };

              const result = await startDirectAsk(
                {
                  getConfig: makeConfig,
                  root: busRoot,
                  workspace: root,
                  runtime,
                  findInStore: async () => ({
                    sessionId: targetId,
                    cwd: targetFolder,
                    title: `${toAgent} target`,
                    ...(ideStore ? { ideStore: true } : {}),
                  }),
                  ideIdleDeps: {
                    now: () => 100_000,
                    sleep: async () => undefined,
                    readFileMtimes: async () => [],
                  },
                },
                { kind: fromAgent, sessionId: senderId },
                { agent: toAgent, sessionId: targetId },
                `hello from ${fromAgent}`,
              );

              expect(result.ok).toBe(true);
              if (!result.ok) throw new Error(result.error);
              expect(result.deliveredTo).toBe(`${toAgent}:${targetId}`);
              expect(result.note).toContain('no Undo');

              await vi.waitFor(
                () => {
                  const verdict = readEvents(path.join(busRoot, 'exchanges.jsonl')).find(
                    (row) => row.exchangeId === result.exchangeId && row.type === 'verdict',
                  );
                  expect(verdict).toBeDefined();
                },
                { timeout: 10_000 },
              );

              if (recipientLive) {
                expect(runHeadless).not.toHaveBeenCalled();
                expect(sendLive).toHaveBeenCalled();
                const firstCall = sendLive.mock.calls[0];
                expect(firstCall[0]).toBe(toAgent);
                expect(firstCall[1].sessionId).toBe(targetId);
                expect(firstCall[1].cwd).toBe(targetFolder);
                expect(firstCall[2]).toContain(senderId);
                expect(firstCall[6]).toEqual({
                  kind: 'agent',
                  agent: fromAgent,
                  sessionId: senderId,
                  exchangeId: result.exchangeId,
                });
              } else {
                expect(runHeadless).toHaveBeenCalledTimes(1);
                const call = runHeadless.mock.calls[0][0];
                expect(call.agent).toBe(toAgent);
                expect(call.link.sessionId).toBe(targetId);
                expect(call.link.cwd).toBe(targetFolder);
                expect(call.prompt).toContain(senderId);
                expect(call.appDataDir).toBe(ideStore ? 'antigravity-ide-test' : undefined);
              }

              const storedVerdict = readVerdictArtifact(
                { ...busPaths(root), root: busRoot },
                result.exchangeId,
                fromAgent,
                senderId,
              );
              if (ideStore) {
                expect(storedVerdict).toContain('Reload the Antigravity window');
              }

              const waiting = waitingVerdictsForSession(busRoot, senderId);
              if (senderLive) {
                await vi.waitFor(
                  () => {
                    const delivered = readEvents(path.join(busRoot, 'exchanges.jsonl')).find(
                      (row) =>
                        row.exchangeId === result.exchangeId &&
                        row.eventId === `recovery-verdict-${result.exchangeId}`,
                    );
                    expect(delivered).toBeDefined();
                  },
                  { timeout: 10_000 },
                );
                expect(waitingVerdictsForSession(busRoot, senderId)).toEqual([]);
                const replyCall = sendLive.mock.calls.find((call) => call[4] === 'reply');
                expect(replyCall?.[0]).toBe(fromAgent);
                expect(replyCall?.[1].sessionId).toBe(senderId);
              } else {
                expect(waiting.map((w) => w.exchangeId)).toEqual([result.exchangeId]);
              }
            });
          }
        }
      }
    }
  }
});
