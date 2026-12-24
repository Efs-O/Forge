/**
 * The `ask_agent` route into a linked Antigravity IDE chat
 * (`src/agentMesh/links/antigravityIdeAsk.ts`), driven through the real ask
 * handler so the routing decision — IDE link versus the four-route ladder — is
 * part of what is pinned.
 *
 * The argv itself (`--app_data_dir <store> --resume <id>`) is pinned at the
 * adapter level in `AntigravityCliAdapter.test.ts`; what is pinned here is the
 * store value that reached `runHeadless`, the rules around the link, and the one
 * writer per IDE conversation.
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
vi.mock('fs', { spy: true });
import { resetHeadlessSessionGuardForTests } from '../../src/agentMesh/links/headlessSessionGuard';
import { runAntigravityIdeAsk } from '../../src/agentMesh/links/antigravityIdeAsk';
import {
  makeAskAgentHandler,
  type AskAgentRuntime,
} from '../../src/agentMesh/links/askAgentService';
import {
  renderAskAgentResult,
  renderAskReplyMessage,
} from '../../src/agentMesh/links/askAgentResult';
import { rebuildIndex, type AgentLink } from '../../src/agentMesh/links/chatAgentLinks';
import { AgentBusConfigSchema } from '../../src/config/agentBusSchema';
import type { ForgeConfig } from '../../src/config/types';
import type { ConversationRuntime } from '../../src/sidebar/conversation/sessionTypes';
import type { CheckpointSession } from '../../src/checkpoint/CheckpointStack';

const CHAT_ID = '12d37c90-6da6-4c1c-853c-13487b137fca';
const IDE_SESSION = 'aa579f7d-5118-4e03-be95-4e53b37f3fb5';
const OTHER_SESSION = '00000000-0000-4000-8000-000000000001';

/** The link the owner made from the IDE: `origin` is never `forge-created`. */
function ideLink(sessionId = IDE_SESSION): AgentLink {
  return {
    kind: 'antigravity',
    sessionId,
    cwd: 'C:/repo',
    title: 'IDE · Rivers chat',
    linkedAt: 1,
    lastUsedAt: 1,
    origin: 'first-inbound',
  };
}

const tempDirs: string[] = [];

afterEach(() => {
  resetHeadlessSessionGuardForTests();
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function setup(busConfig: Record<string, unknown>, overrides: Partial<AskAgentRuntime> = {}) {
  const busRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-ide-ask-bus-'));
  tempDirs.push(busRoot);
  const conv: ConversationRuntime = {
    id: CHAT_ID,
    title: 'Design chat',
    createdAt: 1,
    updatedAt: 1,
    messages: [],
  };
  const runtime: AskAgentRuntime = {
    openPanel: vi.fn<AskAgentRuntime['openPanel']>(async () => 'opened'),
    isLive: vi.fn(async () => false),
    sendLive: vi.fn<AskAgentRuntime['sendLive']>(async () => ({
      status: 'completed',
      finalText: 'reply',
    })),
    runHeadless: vi.fn<AskAgentRuntime['runHeadless']>(async () => ({
      status: 'completed',
      finalText: 'resumed',
    })),
    ...overrides,
  };
  const checkpoint = {
    prepareWorkspace: vi.fn(async () => ({
      finish: async () => undefined,
      discard: async () => undefined,
    })),
  } as unknown as CheckpointSession;
  const persistConversation = vi.fn();
  const handler = makeAskAgentHandler({
    getConfig: () => ({ agent_bus: busConfig }) as ForgeConfig,
    runtime,
    getLinkConfig: () => ({
      open_panel: 'every_ask',
      panel_live_timeout_ms: 2,
      codex_liveness_timeout_ms: 2,
      headless_timeout_ms: 2_700_000,
    }),
    createSessionId: () => CHAT_ID,
    busRoot,
  });
  const ask = () =>
    handler(
      { agent: 'antigravity', message: 'Continue' },
      {
        conversation: conv,
        checkpoint,
        signal: new AbortController().signal,
        workspaceRoot: 'C:/repo',
        persistConversation,
      },
    );
  return { conv, runtime, ask, persistConversation };
}

/** A deep copy of the stored link, to compare against after the route ran. */
function snapshotOf(link: AgentLink | undefined): string {
  return JSON.stringify(link);
}

describe('ask_agent into a linked Antigravity IDE chat', () => {
  beforeEach(() => rebuildIndex([]));

  it('runs one headless turn against the store the owner configured', async () => {
    const seen: unknown[] = [];
    const state = setup(
      { enabled: true, antigravity_ide_store: 'antigravity-ide' },
      {
        runHeadless: vi.fn<AskAgentRuntime['runHeadless']>(async (options) => {
          seen.push({ appDataDir: options.appDataDir, sessionId: options.link.sessionId });
          options.onSessionId(IDE_SESSION);
          return { status: 'completed', finalText: 'PONG-P5' };
        }),
      },
    );
    state.conv.agentLinks = { antigravity: ideLink() };
    rebuildIndex([state.conv]);
    const result = await state.ask();
    expect(seen).toEqual([{ appDataDir: 'antigravity-ide', sessionId: IDE_SESSION }]);
    expect(result).toMatchObject({
      status: 'completed',
      finalText: 'PONG-P5',
      live: false,
      ownerChat: true,
    });
  });

  // A config written before this key existed (and a policy file that never
  // mentions it) must still reach the IDE store, so the route answers with the
  // schema default rather than with nothing.
  it('falls back to the schema default store when the config names none', async () => {
    expect(AgentBusConfigSchema.parse({})?.antigravity_ide_store).toBe('antigravity');
    const seen: unknown[] = [];
    const state = setup(
      { enabled: true },
      {
        runHeadless: vi.fn<AskAgentRuntime['runHeadless']>(async (options) => {
          seen.push(options.appDataDir);
          options.onSessionId(IDE_SESSION);
          return { status: 'completed', finalText: 'PONG-P5' };
        }),
      },
    );
    state.conv.agentLinks = { antigravity: ideLink() };
    await state.ask();
    expect(seen).toEqual(['antigravity']);
  });

  it('refuses a run that reported a different conversation, and leaves the link untouched', async () => {
    const state = setup(
      { enabled: true },
      {
        runHeadless: vi.fn<AskAgentRuntime['runHeadless']>(async (options) => {
          options.onSessionId(OTHER_SESSION);
          return { status: 'completed', finalText: 'resumed elsewhere' };
        }),
      },
    );
    state.conv.agentLinks = { antigravity: ideLink() };
    const before = snapshotOf(state.conv.agentLinks?.antigravity);
    const result = await state.ask();
    expect(result.status).toBe('failed');
    expect(result.error).toBe(
      'Antigravity resume returned a different conversation; nothing was written to the IDE chat and no link was changed.',
    );
    expect(snapshotOf(state.conv.agentLinks?.antigravity)).toBe(before);
    expect(state.persistConversation).not.toHaveBeenCalled();
  });

  it('fails like the run it got for any other failure, with the link identical after', async () => {
    const state = setup(
      { enabled: true },
      {
        runHeadless: vi.fn<AskAgentRuntime['runHeadless']>(async () => ({
          status: 'failed',
          finalText: '',
          error: 'antigravity CLI exited with code 1',
        })),
      },
    );
    state.conv.agentLinks = { antigravity: ideLink() };
    const before = snapshotOf(state.conv.agentLinks?.antigravity);
    const result = await state.ask();
    expect(result.status).toBe('failed');
    expect(result.error).toBe('antigravity CLI exited with code 1');
    expect(snapshotOf(state.conv.agentLinks?.antigravity)).toBe(before);
    expect(state.persistConversation).not.toHaveBeenCalled();
  });

  // The one-shot adapter hands the CLI's detail straight through as
  // `conversation "<id>" not found`, which names neither the store that was read
  // nor what the owner can do about it, so the route replaces it with text that
  // names both causes and says the link survived.
  it('names a conversation the store does not have, and leaves the link untouched', async () => {
    const state = setup(
      { enabled: true },
      {
        runHeadless: vi.fn<AskAgentRuntime['runHeadless']>(async () => ({
          status: 'failed' as const,
          finalText: '',
          error: `conversation "${IDE_SESSION}" not found`,
        })),
      },
    );
    state.conv.agentLinks = { antigravity: ideLink() };
    const before = snapshotOf(state.conv.agentLinks?.antigravity);
    const result = await state.ask();
    expect(result.status).toBe('failed');
    expect(result.error).toBe(
      `Antigravity IDE conversation ${IDE_SESSION} was not found in store "antigravity": ` +
        'it was deleted in the IDE, or agent_bus.antigravity_ide_store names the wrong store. ' +
        'The link was not changed; fix the store setting, or unlink this session in the chat ' +
        'header and ask again to start a fresh one.',
    );
    expect(snapshotOf(state.conv.agentLinks?.antigravity)).toBe(before);
    expect(state.persistConversation).not.toHaveBeenCalled();
  });

  // The store named in that text is the one the ask actually read, which for a
  // config that sets it is not the default: the whole point of the message is
  // that the setting may be what is wrong.
  it('names the configured store in the same text', async () => {
    const state = setup(
      { enabled: true, antigravity_ide_store: 'antigravity-ide' },
      {
        runHeadless: vi.fn<AskAgentRuntime['runHeadless']>(async () => ({
          status: 'failed' as const,
          finalText: '',
          error: `conversation "${IDE_SESSION}" not found`,
        })),
      },
    );
    state.conv.agentLinks = { antigravity: ideLink() };
    const result = await state.ask();
    expect(result.error).toContain('was not found in store "antigravity-ide"');
  });

  // Two details that read close to the gone pattern must still come back exactly
  // as the run reported them. `isGoneMessage` wants "session" or "thread" before
  // "not found", and this route's pattern wants a quoted conversation id, so
  // neither of these is a store the owner should be told to fix.
  it.each([`session "${OTHER_SESSION}" not found`, 'Conversation not found'])(
    'passes % through as the failure it is',
    async (detail) => {
      const state = setup(
        { enabled: true },
        {
          runHeadless: vi.fn<AskAgentRuntime['runHeadless']>(async () => ({
            status: 'failed' as const,
            finalText: '',
            error: detail,
          })),
        },
      );
      state.conv.agentLinks = { antigravity: ideLink() };
      const result = await state.ask();
      expect(result.status).toBe('failed');
      expect(result.error).toBe(detail);
      expect(result.notice).toBeUndefined();
    },
  );

  // The gone check sits below the status branches on purpose. A run that timed
  // out may still have printed the gone line, and what the owner needs there is
  // the half-turn warning, not a claim that the chat no longer exists.
  it('keeps the half-turn warning for a timed-out run whose detail quotes not found', async () => {
    const state = setup(
      { enabled: true },
      {
        runHeadless: vi.fn<AskAgentRuntime['runHeadless']>(async () => ({
          status: 'timed_out' as const,
          finalText: '',
          error: `conversation "${IDE_SESSION}" not found`,
        })),
      },
    );
    state.conv.agentLinks = { antigravity: ideLink() };
    const result = await state.ask();
    expect(result.status).toBe('timed_out');
    expect(result.notice).toContain('a half turn may already be in IDE chat');
    expect(result.notice).not.toContain('was not found in store');
  });

  it.each(['cancelled', 'timed_out'] as const)(
    'reports a %s ask with the same reload warning, and leaves the link untouched',
    async (status) => {
      const state = setup(
        { enabled: true },
        {
          runHeadless: vi.fn<AskAgentRuntime['runHeadless']>(async () => ({
            status,
            finalText: '',
            error: status === 'cancelled' ? 'Cancelled.' : 'antigravity CLI exceeded 2ms timeout.',
          })),
        },
      );
      state.conv.agentLinks = { antigravity: ideLink() };
      const before = snapshotOf(state.conv.agentLinks?.antigravity);
      const result = await state.ask();
      expect(result.status).toBe(status);
      expect(result.notice).toContain('a half turn may already be in IDE chat');
      expect(result.notice).toContain(
        'Reload the Antigravity window to see it, and do not type in that chat until you have: a turn typed there now can overwrite this one.',
      );
      expect(snapshotOf(state.conv.agentLinks?.antigravity)).toBe(before);
      expect(state.persistConversation).not.toHaveBeenCalled();
    },
  );

  it('refuses a second ask to the same IDE chat while one is answering, and frees it after', async () => {
    let release: () => void = () => undefined;
    let markStarted: () => void = () => undefined;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const started = new Promise<void>((resolve) => {
      markStarted = resolve;
    });
    let firstTurn = true;
    const state = setup(
      { enabled: true },
      {
        runHeadless: vi.fn<AskAgentRuntime['runHeadless']>(async () => {
          if (firstTurn) {
            firstTurn = false;
            markStarted();
            await held;
            return { status: 'completed', finalText: 'first answer' };
          }
          return { status: 'completed', finalText: 'second answer' };
        }),
      },
    );
    state.conv.agentLinks = { antigravity: ideLink() };
    rebuildIndex([state.conv]);
    const firstAsk = state.ask();
    await started; // the conversation is claimed by now
    const second = await state.ask();
    expect(second.status).toBe('failed');
    expect(second.error).toBe(
      `Antigravity IDE session ${IDE_SESSION} is already answering a Forge ask; try again when it finishes.`,
    );
    release();
    const first = await firstAsk;
    expect(first.finalText).toBe('first answer');
    // The claim is released when the first ask settles, so the chat is reachable
    // again: a third ask runs instead of reading as still busy.
    const third = await state.ask();
    expect(third.status).toBe('completed');
    expect(third.finalText).toBe('second answer');
  });

  it('frees the chat when the first ask throws', async () => {
    let markStarted: () => void = () => undefined;
    const started = new Promise<void>((resolve) => {
      markStarted = resolve;
    });
    let firstTurn = true;
    const state = setup(
      { enabled: true },
      {
        runHeadless: vi.fn<AskAgentRuntime['runHeadless']>(async () => {
          if (firstTurn) {
            firstTurn = false;
            markStarted();
            throw new Error('agy vanished mid-turn');
          }
          return { status: 'completed', finalText: 'next answer' };
        }),
      },
    );
    state.conv.agentLinks = { antigravity: ideLink() };
    const firstAsk = state.ask();
    await started;
    const first = await firstAsk;
    expect(first.status).toBe('failed');
    expect(first.error).toContain('agy vanished mid-turn');
    const next = await state.ask();
    expect(next.status).toBe('completed');
    expect(next.finalText).toBe('next answer');
  });

  it('returns a failed ask instead of throwing when claimHeadlessSession throws (D2)', async () => {
    const mkdirSpy = vi.spyOn(fs, 'mkdirSync').mockImplementationOnce(() => {
      throw new Error('ide lock mkdir EPERM');
    });
    const state = setup({ enabled: true });
    const link = ideLink();
    state.conv.agentLinks = { antigravity: link };
    const busRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-ide-claim-throw-'));
    tempDirs.push(busRoot);
    try {
      const result = await runAntigravityIdeAsk({
        request: { agent: 'antigravity', message: 'Continue' },
        context: {
          conversation: state.conv,
          checkpoint: {
            prepareWorkspace: vi.fn(async () => ({
              finish: async () => undefined,
              discard: async () => undefined,
            })),
          } as unknown as CheckpointSession,
          signal: new AbortController().signal,
          workspaceRoot: 'C:/repo',
          persistConversation: state.persistConversation,
        },
        options: {
          getConfig: () => ({ agent_bus: { enabled: true } }) as ForgeConfig,
          runtime: state.runtime,
          getLinkConfig: () => ({
            open_panel: 'every_ask',
            panel_live_timeout_ms: 2,
            codex_liveness_timeout_ms: 2,
            headless_timeout_ms: 2_700_000,
          }),
          createSessionId: () => CHAT_ID,
          busRoot,
        },
        linked: link,
        title: 'Design chat',
        prompt: 'Continue',
        markAccepted: vi.fn(),
      });
      expect(result.status).toBe('failed');
      expect(result.error).toContain('ide lock mkdir EPERM');
    } finally {
      mkdirSpy.mockRestore();
    }
  });
});

/** What the asking Forge chat actually reads, pinned whole. The notice and the
 *  reply are joined by the renderer with nothing in between, so neither a missing
 *  paragraph break nor a wrong claim about whose session answered shows up
 *  anywhere but here. */
describe('the text an Antigravity IDE ask renders as', () => {
  beforeEach(() => rebuildIndex([]));

  function askWith(run: AskAgentRuntime['runHeadless']) {
    const state = setup({ enabled: true }, { runHeadless: vi.fn(run) });
    state.conv.agentLinks = { antigravity: ideLink() };
    rebuildIndex([state.conv]);
    return state.ask();
  }

  it('a completed ask, as the tool result', async () => {
    const result = await askWith(async (options) => {
      options.onSessionId(IDE_SESSION);
      return { status: 'completed', finalText: 'PONG-P5\n' };
    });
    expect(renderAskAgentResult(result)).toBe(
      `Written to Antigravity IDE chat "IDE · Rivers chat" <${IDE_SESSION}>. Reload the Antigravity window to see it, and do not type in that chat until you have: a turn typed there now can overwrite this one.\n\n` +
        '**Asked Antigravity (IDE · Rivers chat):** Continue\n\n' +
        '**Antigravity says:**\n\n' +
        'PONG-P5',
    );
  });

  it('a completed ask, as the background reply message', async () => {
    const result = await askWith(async (options) => {
      options.onSessionId(IDE_SESSION);
      return { status: 'completed', finalText: 'PONG-P5\n' };
    });
    const rendered = renderAskReplyMessage('ex-7', result);
    expect(rendered).toBe(
      '**Antigravity replied** (ask_agent exchange ex-7: Continue)\n\n' +
        `Written to Antigravity IDE chat "IDE · Rivers chat" <${IDE_SESSION}>. Reload the Antigravity window to see it, and do not type in that chat until you have: a turn typed there now can overwrite this one.\n\n` +
        'PONG-P5',
    );
    // The turn went into the owner's own IDE chat through a one-shot run that has
    // already exited, so neither "a new background session" nor the live-session
    // edit warning may claim it.
    expect(rendered).not.toContain('a new background');
    expect(rendered).not.toContain('Edits this live session');
  });

  it('a cancelled ask keeps its warning and its status line apart', async () => {
    const result = await askWith(async () => ({
      status: 'cancelled' as const,
      finalText: '',
      error: 'Cancelled.',
    }));
    expect(renderAskAgentResult(result)).toBe(
      `The ask ended before Antigravity answered, but a half turn may already be in IDE chat "IDE · Rivers chat" <${IDE_SESSION}>. Reload the Antigravity window to see it, and do not type in that chat until you have: a turn typed there now can overwrite this one.\n\n` +
        'Stopped the Antigravity ask before it returned a reply.',
    );
  });

  it('a timed-out ask gets one break, not two', async () => {
    const result = await askWith(async () => ({
      status: 'timed_out' as const,
      finalText: '',
      error: 'antigravity CLI exceeded 2ms timeout.',
    }));
    expect(renderAskAgentResult(result)).toBe(
      `The ask ended before Antigravity answered, but a half turn may already be in IDE chat "IDE · Rivers chat" <${IDE_SESSION}>. Reload the Antigravity window to see it, and do not type in that chat until you have: a turn typed there now can overwrite this one.\n\n` +
        'Error: Antigravity could not answer: antigravity CLI exceeded 2ms timeout.',
    );
  });

  it('refuses a Forge ask into an IDE chat waiting on its own unfinished exchange (A8)', async () => {
    const fs = await import('node:fs/promises');
    const os = await import('node:os');
    const path = await import('node:path');
    const { appendEvent, exchangeLogPaths } = await import('../../src/agentMesh/state/exchangeLog');
    const busRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'forge-ide-ask-wait-'));
    try {
      const logPaths = exchangeLogPaths(busRoot);
      const now = 1_000_000;
      await appendEvent(logPaths, {
        eventId: 'ex-ide-wait',
        exchangeId: 'ex-ide-wait',
        ts: now - 1_000,
        workspace: 'C:/repo',
        from: 'antigravity',
        senderSessionId: IDE_SESSION,
        to: 'claude',
        type: 'direct',
        state: 'created',
      });
      const conv: ConversationRuntime = {
        id: CHAT_ID,
        title: 'Design chat',
        createdAt: 1,
        updatedAt: 1,
        messages: [],
        agentLinks: { antigravity: ideLink() },
      };
      rebuildIndex([conv]);
      const runHeadless = vi.fn<AskAgentRuntime['runHeadless']>(async () => ({
        status: 'completed',
        finalText: 'should not run',
      }));
      const runtime: AskAgentRuntime = {
        openPanel: vi.fn<AskAgentRuntime['openPanel']>(async () => 'opened'),
        isLive: vi.fn(async () => false),
        sendLive: vi.fn<AskAgentRuntime['sendLive']>(async () => ({
          status: 'completed',
          finalText: 'reply',
        })),
        runHeadless,
      };
      const checkpoint = {
        prepareWorkspace: vi.fn(async () => ({
          finish: async () => undefined,
          discard: async () => undefined,
        })),
      } as unknown as CheckpointSession;
      const handler = makeAskAgentHandler({
        getConfig: () => ({ agent_bus: { enabled: true } }) as ForgeConfig,
        runtime,
        getLinkConfig: () => ({
          open_panel: 'every_ask',
          panel_live_timeout_ms: 2,
          codex_liveness_timeout_ms: 2,
          headless_timeout_ms: 60_000,
        }),
        createSessionId: () => CHAT_ID,
        busRoot,
        ideIdleDeps: { now: () => now, readFileMtimes: async () => [] },
      });
      const result = await handler(
        { agent: 'antigravity', message: 'Continue' },
        {
          conversation: conv,
          checkpoint,
          signal: new AbortController().signal,
          workspaceRoot: 'C:/repo',
          persistConversation: vi.fn(),
        },
      );
      expect(result.status).toBe('failed');
      expect(result.error).toContain('ex-ide-wait');
      expect(result.error).toContain('to claude');
      expect(runHeadless).not.toHaveBeenCalled();
    } finally {
      await fs.rm(busRoot, { recursive: true, force: true });
    }
  });
});
