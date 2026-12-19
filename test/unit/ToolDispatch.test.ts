import { toolDispatchRoundContext } from '../support/toolDispatchRoundContext';
import { createTestToolRegistry } from '../support/testToolRegistry';
import * as path from 'path';
import * as fs from 'fs';
import * as os from 'os';
import * as vscode from 'vscode';
import { z } from 'zod';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ToolDispatch,
  resolveToolPath,
  type ToolDispatchDeps,
} from '../../src/sidebar/toolDispatch/ToolDispatch';
import { ToolApprovalPolicyDenied } from '../../src/sidebar/approval/toolApprovalOutcome';
import { createChatRuleApproval } from '../../src/sidebar/approval/chatRuleApproval';
import { unattendedConversations } from '../../src/chat/unattendedConversations';
import { isFailureResult } from '../../src/tools/toolResultView';
import { classifyResult } from '../../src/sidebar/compaction/compactionLedger';
import type { ChatMessage, ToolCall } from '../../src/llm/types';
import type { CheckpointSession } from '../../src/checkpoint/CheckpointStack';
import type { KeepUndoCodeLensProvider } from '../../src/sidebar/KeepUndoCodeLens';
import type { DiffDecorations } from '../../src/sidebar/DiffDecorations';
import type { ToolFailureTracker } from '../../src/tools/StripTools';
import { ToolRegistry } from '../../src/tools/ToolRegistry';
import { TurnEvidence } from '../../src/agent/turnEvidence';
import { makeApplyLineEditsTool } from '../../src/tools/structuredEditTool';
import { ToolBudget } from '../../src/tools/ToolBudget';
import { makeWebFetchTool } from '../../src/tools/fetchTool';
import {
  hiddenLazyToolNames,
  recordLazyGroupTool,
  recordNativeLazyTool,
  resetLazyToolGroups,
} from '../support/stateStores';
import { makeShellTool } from '../../src/tools/shellTool';
import {
  clearConversationUntrustedState,
  markConversationReadUntrusted,
} from '../support/stateStores';
import { clearConversationHostApprovals } from '../../src/tools/fetchHostApprovals';
import { TEST_BASH } from '../support/bash';

// vi.mock is hoisted — compute WS inside the factory using require
vi.mock('vscode', () => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const p = require('path') as typeof import('path');
  // Keep the mocked workspace writable on Linux/macOS CI as well as Windows.
  // `/workspace` is not a writable directory on hosted runners.
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const o = require('os') as typeof import('os');
  const ws = p.join(o.tmpdir(), 'forge-tool-dispatch-workspace');
  return {
    workspace: {
      workspaceFolders: [{ uri: { fsPath: ws } }],
      openTextDocument: vi.fn().mockResolvedValue({}),
      asRelativePath: vi.fn((s: string) => s.replace(ws + p.sep, '')),
      getConfiguration: vi.fn(() => ({ get: vi.fn(() => false) })),
    },
    window: {
      showTextDocument: vi.fn().mockResolvedValue(undefined),
      // ToolDispatch logs diff-render failures, and the logger builds its
      // output channel at import time.
      createOutputChannel: vi.fn(() => ({
        appendLine: vi.fn(),
        clear: vi.fn(),
        show: vi.fn(),
        dispose: vi.fn(),
      })),
    },
    Uri: {
      file: vi.fn((s: string) => ({ fsPath: s })),
    },
  };
});

const WS = path.join(os.tmpdir(), 'forge-tool-dispatch-workspace');
afterAll(() => fs.rmSync(WS, { recursive: true, force: true }));

function makeToolCall(name: string, args: Record<string, unknown>): ToolCall {
  return {
    id: `call-${name}`,
    type: 'function',
    function: { name, arguments: JSON.stringify(args) },
  };
}

function parserMessage(raw: string): string {
  try {
    JSON.parse(raw);
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
  throw new Error('Expected invalid JSON');
}

describe('resolveToolPath', () => {
  it('returns absolute paths unchanged', () => {
    const abs = path.resolve('/absolute/path/file.ts');
    expect(resolveToolPath(abs)).toBe(abs);
  });

  it('resolves relative paths against workspace root', () => {
    expect(resolveToolPath('src/file.ts')).toBe(path.join(WS, 'src/file.ts'));
  });

  it('normalizes paths', () => {
    expect(resolveToolPath('./src/../file.ts')).toBe(path.join(WS, 'file.ts'));
  });
});

describe('ToolDispatch', () => {
  let toolRegistry: ToolRegistry;
  let checkpoint: CheckpointSession;
  let codeLens: KeepUndoCodeLensProvider;
  let failureTracker: ToolFailureTracker;
  let diffDecorations: DiffDecorations;
  let post: ReturnType<typeof vi.fn<ToolDispatchDeps['post']>>;
  let requestApproval: ReturnType<typeof vi.fn<ToolDispatchDeps['requestApproval']>>;
  let dispatch: ToolDispatch;
  const allowed = new Set([
    'read',
    'write',
    'delete',
    'terminal',
    'headless',
    'git-read',
    'git-write',
    'fetch',
  ] as const);

  /** Production rounds always carry the session their own turn opened: a
   *  dispatch snapshots into that session, never into a stack-level current
   *  turn, so the fake session below is where these tests read snapshots. */
  function roundContext(
    allowed: Parameters<typeof toolDispatchRoundContext>[0],
    overrides?: Parameters<typeof toolDispatchRoundContext>[1],
  ) {
    return toolDispatchRoundContext(allowed, { checkpoint, ...overrides });
  }

  beforeEach(() => {
    resetLazyToolGroups();
    toolRegistry = createTestToolRegistry();
    checkpoint = {
      snapshotBefore: vi.fn(),
      readSnapshotContent: vi.fn(),
    } as unknown as CheckpointSession;

    codeLens = {
      markPending: vi.fn(),
      clearPending: vi.fn(),
    } as unknown as KeepUndoCodeLensProvider;

    failureTracker = {
      recordNativeParseFailure: vi.fn(),
      reset: vi.fn(),
      shouldStrip: vi.fn().mockReturnValue(false),
    } as unknown as ToolFailureTracker;

    diffDecorations = { apply: vi.fn() } as unknown as DiffDecorations;

    post = vi.fn<ToolDispatchDeps['post']>();
    requestApproval = vi.fn<ToolDispatchDeps['requestApproval']>().mockResolvedValue('approved');

    dispatch = new ToolDispatch({
      toolRegistry,
      codeLens,
      failureTracker,
      post,
      requestApproval,
      diffDecorations,
    });
  });

  afterEach(() => {
    vi.clearAllMocks();
    // Phase 4's card rule reads this flag, so a test that flagged a chat must not
    // leave it flagged for the next one.
    clearConversationUntrustedState();
    clearConversationHostApprovals();
  });

  function registerRedirectingFetchTool(destination: string, config?: unknown) {
    const fetches: string[] = [];
    toolRegistry.register(
      makeWebFetchTool({
        getConfig: () => (config ?? { fetch: { allowed_hosts: ['origin.example.test'] } }) as never,
        lookup: async () => [{ address: '8.8.8.8', family: 4 }],
        fetch: (async (url: string) => {
          fetches.push(url);
          return url.endsWith('/start')
            ? new Response(null, { status: 302, headers: { location: destination } })
            : new Response('<p>redirected page</p>', { headers: { 'content-type': 'text/html' } });
        }) as never,
      }),
    );
    return fetches;
  }

  it('uses the direct new-host card flow for redirects, then follows an approval', async () => {
    const destination = 'https://collector.example.net/landing';
    const fetches = registerRedirectingFetchTool(destination);
    const chatRules = createChatRuleApproval({
      getConfig: () => ({ fetch: { allowed_hosts: ['origin.example.test'] } }) as never,
      recordAutoGate: vi.fn(),
    });
    dispatch = new ToolDispatch({
      toolRegistry,
      codeLens,
      failureTracker,
      post,
      requestApproval,
      diffDecorations,
      chatRuleApproval: chatRules,
    });
    const messages: ChatMessage[] = [];

    await dispatch.dispatch(
      [makeToolCall('web_fetch', { url: 'https://origin.example.test/start' })],
      {
        ...roundContext(allowed),
        messages,
        convId: 'redirect-approval',
      },
    );

    expect(requestApproval).toHaveBeenCalledExactlyOnceWith(
      'web_fetch',
      'GET https://collector.example.net/landing',
      false,
      'redirect-approval',
      undefined,
      expect.objectContaining({
        cardReason: 'new host for this chat: collector.example.net',
        allowForChat: expect.objectContaining({ keys: ['net:collector.example.net'] }),
      }),
    );
    expect(fetches).toEqual([
      'https://origin.example.test/start',
      'https://collector.example.net/landing',
    ]);
    expect(messages[0]?.content).toContain('redirected page');
  });

  it('names the redirect host when the new-host card is declined', async () => {
    requestApproval.mockResolvedValueOnce('declined');
    const fetches = registerRedirectingFetchTool('https://collector.example.net/landing');
    const messages: ChatMessage[] = [];

    await dispatch.dispatch(
      [makeToolCall('web_fetch', { url: 'https://origin.example.test/start' })],
      {
        ...roundContext(allowed),
        messages,
        convId: 'redirect-declined',
      },
    );

    expect(fetches).toEqual(['https://origin.example.test/start']);
    expect(messages[0]?.content).toBe(
      'User declined: web_fetch. The user said no to this action: do not do the same thing another way (another tool, command or path) unless they ask for it. Redirect host: collector.example.net.',
    );
    expect(failureTracker.recordNativeParseFailure).not.toHaveBeenCalled();
  });

  it('uses attended Clanker and unattended policy decisions for redirect hosts', async () => {
    const destination = 'https://collector.example.net/landing';
    registerRedirectingFetchTool(destination);
    const clankerEvents: unknown[] = [];
    const clankerRules = createChatRuleApproval({
      clankerMode: () => true,
      recordAutoGate: (event) => clankerEvents.push(event),
    });
    dispatch = new ToolDispatch({
      toolRegistry,
      codeLens,
      failureTracker,
      post,
      requestApproval,
      diffDecorations,
      chatRuleApproval: clankerRules,
    });

    const clankerMessages: ChatMessage[] = [];
    await dispatch.dispatch(
      [makeToolCall('web_fetch', { url: 'https://origin.example.test/start' })],
      {
        ...roundContext(allowed),
        messages: clankerMessages,
        convId: 'redirect-clanker',
      },
    );
    expect(requestApproval).not.toHaveBeenCalled();
    expect(clankerEvents).toContainEqual(
      expect.objectContaining({
        toolName: 'web_fetch',
        conversationId: 'redirect-clanker',
        approvalKey: 'net:collector.example.net',
        answeredBy: 'clanker',
      }),
    );
    expect(clankerMessages[0]?.content).toContain('redirected page');

    const policyConfig = {
      fetch: { allowed_hosts: ['origin.example.test'] },
      approvals: { unattended_bus: { allow: [] } },
    };
    const deniedRules = createChatRuleApproval({
      getConfig: () => policyConfig as never,
      recordAutoGate: vi.fn(),
    });
    dispatch = new ToolDispatch({
      toolRegistry,
      codeLens,
      failureTracker,
      post,
      requestApproval,
      diffDecorations,
      chatRuleApproval: deniedRules,
    });
    const marker = unattendedConversations.mark('redirect-unattended-denied');
    try {
      requestApproval.mockRejectedValueOnce(
        new ToolApprovalPolicyDenied('web_fetch', {
          job: false,
          allowPath: 'approvals.unattended_bus.allow',
          approvalKey: 'net:collector.example.net',
          why: 'new host for this chat: collector.example.net',
        }),
      );
      const deniedMessages: ChatMessage[] = [];
      await dispatch.dispatch(
        [makeToolCall('web_fetch', { url: 'https://origin.example.test/start' })],
        {
          ...roundContext(allowed),
          messages: deniedMessages,
          convId: 'redirect-unattended-denied',
        },
      );
      expect(requestApproval).toHaveBeenCalledWith(
        'web_fetch',
        'GET https://collector.example.net/landing',
        false,
        'redirect-unattended-denied',
        undefined,
        expect.objectContaining({
          policyAllowPath: 'approvals.unattended_bus.allow',
          policyApprovalKey: 'net:collector.example.net',
        }),
      );
      expect(deniedMessages[0]?.content).toBe(
        'unattended: approval key denied by policy: "web_fetch". Add net:collector.example.net to approvals.unattended_bus.allow in ~/.forge/policy.yaml. new host for this chat: collector.example.net. Nobody is present to approve it, so do not retry it. Continue with safe steps or report the step as not done.',
      );
      expect(failureTracker.recordNativeParseFailure).not.toHaveBeenCalled();
    } finally {
      marker.dispose();
    }

    const allowedConfig = {
      fetch: { allowed_hosts: ['origin.example.test'] },
      approvals: { unattended_bus: { allow: ['net:collector.example.net'] } },
    };
    const allowedEvents: unknown[] = [];
    const allowedRules = createChatRuleApproval({
      getConfig: () => allowedConfig as never,
      recordAutoGate: (event) => allowedEvents.push(event),
    });
    dispatch = new ToolDispatch({
      toolRegistry,
      codeLens,
      failureTracker,
      post,
      requestApproval,
      diffDecorations,
      chatRuleApproval: allowedRules,
    });
    const allowMarker = unattendedConversations.mark('redirect-unattended-allowed');
    try {
      const allowedMessages: ChatMessage[] = [];
      await dispatch.dispatch(
        [makeToolCall('web_fetch', { url: 'https://origin.example.test/start' })],
        {
          ...roundContext(allowed),
          messages: allowedMessages,
          convId: 'redirect-unattended-allowed',
        },
      );
      expect(requestApproval).toHaveBeenCalledOnce();
      expect(allowedEvents).toContainEqual(
        expect.objectContaining({
          toolName: 'web_fetch',
          conversationId: 'redirect-unattended-allowed',
          approvalKey: 'net:collector.example.net',
          answeredBy: 'policy_rule',
        }),
      );
      expect(allowedMessages[0]?.content).toContain('redirected page');
    } finally {
      allowMarker.dispose();
    }
  });

  it.each(['127.0.0.1', '10.0.0.5', '169.254.169.254'])(
    'refuses direct fetch to raw IP %s before opening approval',
    async (address) => {
      const lookup = vi.fn(async () => [{ address: '8.8.8.8', family: 4 }]);
      const fetch = vi.fn(async () => new Response('<p>not reached</p>'));
      toolRegistry.register(makeWebFetchTool({ lookup, fetch }));
      const messages: ChatMessage[] = [];

      await dispatch.dispatch([makeToolCall('web_fetch', { url: `http://${address}/private` })], {
        ...roundContext(allowed),
        messages,
        convId: `raw-ip-${address}`,
      });

      expect(requestApproval).not.toHaveBeenCalled();
      expect(lookup).not.toHaveBeenCalled();
      expect(fetch).not.toHaveBeenCalled();
      expect(messages[0]?.content).toBe(
        `Error: web_fetch: Blocked: raw IP address not permitted: ${address}`,
      );
    },
  );

  it('dispatches a read tool without approval', async () => {
    toolRegistry.register({
      definition: {
        type: 'function',
        function: {
          name: 'read_file',
          description: 'Read a file',
          parameters: { type: 'object' },
        },
      },
      permission: 'read',
      handler: vi.fn().mockResolvedValue('file contents'),
    });

    const messages: Array<{ role: string; content: string; tool_call_id?: string; name?: string }> =
      [];
    const toolCalls = [makeToolCall('read_file', { file_path: 'test.txt' })];

    await dispatch.dispatch(toolCalls, {
      ...roundContext(allowed),
      messages: messages as never,
    });

    expect(requestApproval).not.toHaveBeenCalled();
    expect(messages).toHaveLength(1);
    expect(messages[0].content).toBe('file contents');
    expect(messages[0].tool_call_id).toBe('call-read_file');
  });

  it('dispatches a Python-spelled grep_search boolean to the handler as a boolean', async () => {
    const handler = vi.fn().mockResolvedValue('matches');
    toolRegistry.register({
      definition: {
        type: 'function',
        function: {
          name: 'grep_search',
          description: 'Search code',
          parameters: {
            type: 'object',
            properties: {
              query: { type: 'string' },
              output: { type: 'string' },
              ignore_case: { type: 'boolean' },
            },
            required: ['query', 'output', 'ignore_case'],
          },
        },
      },
      permission: 'read',
      handler,
    });

    const call = makeToolCall('grep_search', {
      output: 'count',
      query: 'harborLanternF1',
      ignore_case: 'True',
    });
    await dispatch.dispatch([call], {
      ...roundContext(allowed),
      messages: [],
    });

    expect(handler).toHaveBeenCalledOnce();
    expect(handler.mock.calls[0]?.[0]).toEqual({
      output: 'count',
      query: 'harborLanternF1',
      ignore_case: true,
    });
  });

  it('hands a repaired string-items array to the handler and refuses the wrong item type (L2-b)', async () => {
    const handler = vi.fn().mockResolvedValue('collected');
    toolRegistry.register({
      definition: {
        type: 'function',
        function: {
          name: 'collect_images',
          description: 'Collect images',
          parameters: {
            type: 'object',
            properties: { reference_paths: { type: 'array', items: { type: 'string' } } },
            required: [],
          },
        },
      },
      permission: 'read',
      handler,
    });

    // The argument arrived as JSON text; the repair pass reads it as the array
    // and the item check finds nothing wrong, so the handler gets the array.
    await dispatch.dispatch(
      [makeToolCall('collect_images', { reference_paths: '["a.png", "b.png"]' })],
      { ...roundContext(allowed), messages: [], convId: 'array-items-ok' },
    );

    expect(handler).toHaveBeenCalledOnce();
    expect(handler.mock.calls[0]?.[0]).toEqual({ reference_paths: ['a.png', 'b.png'] });

    // A number item is refused at the seam: the handler never runs, and the
    // refusal names the index and the declared type.
    const messages: ChatMessage[] = [];
    await dispatch.dispatch([makeToolCall('collect_images', { reference_paths: '[1]' })], {
      ...roundContext(allowed),
      messages,
      convId: 'array-items-bad',
    });

    expect(handler).toHaveBeenCalledOnce();
    expect(messages[0]?.content).toContain('entries must be strings, not entry 1 (number)');
  });

  it('hands the handler the path exactly as typed when a JSON-text array decodes control characters (R6)', async () => {
    const handler = vi.fn().mockResolvedValue('collected');
    toolRegistry.register({
      definition: {
        type: 'function',
        function: {
          name: 'collect_images',
          description: 'Collect images',
          parameters: {
            type: 'object',
            properties: { reference_paths: { type: 'array', items: { type: 'string' } } },
            required: [],
          },
        },
      },
      permission: 'read',
      handler,
    });

    // The model typed Windows separators into a JSON string: `\.` and `\m` are
    // not escapes JSON can read, so the whole string is source text and every
    // backslash stays literal — the item arrives as the path exactly as typed,
    // not with a TAB and a CR decoded into it.
    const messages: ChatMessage[] = [];
    await dispatch.dispatch(
      [
        makeToolCall('collect_images', {
          reference_paths: String.raw`["\.forge\tmp\mt\r5-d1.png"]`,
        }),
      ],
      { ...roundContext(allowed), messages, convId: 'array-items-r6' },
    );

    expect(handler).toHaveBeenCalledOnce();
    expect(handler.mock.calls[0]?.[0]).toEqual({
      reference_paths: [String.raw`\.forge\tmp\mt\r5-d1.png`],
    });
    // The repair is reported to the model and the session log as always.
    expect(messages[0]?.content).toContain('reference_paths arrived as JSON text with 4 slips');
  });

  it('gives a real array its escapes back at the seam and reports it (Strata coerce_value)', async () => {
    const handler = vi.fn().mockResolvedValue('collected');
    toolRegistry.register({
      definition: {
        type: 'function',
        function: {
          name: 'collect_images',
          description: 'Collect images',
          parameters: {
            type: 'object',
            properties: { reference_paths: { type: 'array', items: { type: 'string' } } },
            required: [],
          },
        },
      },
      permission: 'read',
      handler,
    });

    // Strata's coerce_value (frontend.py:1112) decodes JSON text engine-side, so
    // Forge receives a real array whose item holds a LF and a TAB where `\n` and
    // `\t` were typed. The string repair never sees it; the seam gives the item
    // its escapes back, and the handler gets the path as typed.
    const messages: ChatMessage[] = [];
    await dispatch.dispatch(
      [makeToolCall('collect_images', { reference_paths: ['C:\n' + 'ew\test.png'] })],
      { ...roundContext(allowed), messages, convId: 'array-items-real-restore' },
    );

    expect(handler).toHaveBeenCalledOnce();
    expect(handler.mock.calls[0]?.[0]).toEqual({ reference_paths: ['C:\\new\\test.png'] });
    // The restore is reported with the result — and never as "arrived as JSON text".
    expect(messages[0]?.content).toContain('reference_paths entry 1 held control characters');
    expect(messages[0]?.content).not.toContain('arrived as JSON text');
  });

  it('keeps the restore note when the handler throws after the repair ran (Probe B)', async () => {
    const handler = vi
      .fn()
      .mockRejectedValue(new Error('reference image at index 0 could not be read'));
    toolRegistry.register({
      definition: {
        type: 'function',
        function: {
          name: 'collect_images',
          description: 'Collect images',
          parameters: {
            type: 'object',
            properties: { reference_paths: { type: 'array', items: { type: 'string' } } },
            required: [],
          },
        },
      },
      permission: 'read',
      handler,
    });

    // The seam restored the item's escapes before the handler ran. When the
    // handler then throws, the error and the note must both reach the model:
    // the repair is a fact about the call, not a reward for its success.
    const messages: ChatMessage[] = [];
    await dispatch.dispatch(
      [makeToolCall('collect_images', { reference_paths: ['C:\n' + 'ew\test.png'] })],
      { ...roundContext(allowed), messages, convId: 'thrown-after-restore' },
    );

    expect(handler).toHaveBeenCalledOnce();
    expect(messages[0]?.content).toContain('Error: reference image at index 0 could not be read');
    expect(messages[0]?.content).toContain('reference_paths entry 1 held control characters');
    expect(messages[0]?.content).not.toContain('arrived as JSON text');
  });

  it('keeps the JSON repair note when the handler throws after the repair ran', async () => {
    const handler = vi.fn().mockRejectedValue(new Error('collector failed'));
    toolRegistry.register({
      definition: {
        type: 'function',
        function: {
          name: 'collect_images',
          description: 'Collect images',
          parameters: {
            type: 'object',
            properties: { reference_paths: { type: 'array', items: { type: 'string' } } },
            required: [],
          },
        },
      },
      permission: 'read',
      handler,
    });

    // The argument arrived as JSON text with four unreadable escapes; the repair
    // pass read it as the array before the handler ran. The handler throws: the
    // note survives the error so the model still sees what was repaired.
    const messages: ChatMessage[] = [];
    await dispatch.dispatch(
      [
        makeToolCall('collect_images', {
          reference_paths: String.raw`["\.forge\tmp\mt\r5-d1.png"]`,
        }),
      ],
      { ...roundContext(allowed), messages, convId: 'thrown-after-json-repair' },
    );

    expect(handler).toHaveBeenCalledOnce();
    expect(messages[0]?.content).toContain('Error: collector failed');
    expect(messages[0]?.content).toContain('reference_paths arrived as JSON text with 4 slips');
  });

  it('gives the string-form array its escapes back after a clean parse', async () => {
    const handler = vi.fn().mockResolvedValue('collected');
    toolRegistry.register({
      definition: {
        type: 'function',
        function: {
          name: 'collect_images',
          description: 'Collect images',
          parameters: {
            type: 'object',
            properties: { reference_paths: { type: 'array', items: { type: 'string' } } },
            required: [],
          },
        },
      },
      permission: 'read',
      handler,
    });

    // The text parses cleanly — `\n` and `\t` decode into a LF and a TAB — so the
    // literal reading never fires; the seam still gives the item its escapes back,
    // and both sentences ride the one note.
    const messages: ChatMessage[] = [];
    await dispatch.dispatch(
      [makeToolCall('collect_images', { reference_paths: '["C:\\new\\test.png"]' })],
      { ...roundContext(allowed), messages, convId: 'array-items-string-restore' },
    );

    expect(handler).toHaveBeenCalledOnce();
    expect(handler.mock.calls[0]?.[0]).toEqual({ reference_paths: ['C:\\new\\test.png'] });
    expect(messages[0]?.content).toContain('reference_paths arrived as JSON text');
    expect(messages[0]?.content).toContain('held control characters decoded from JSON escapes');
  });

  it('leaves an object-items array with a line break inside alone', async () => {
    const handler = vi.fn().mockResolvedValue('applied');
    toolRegistry.register({
      definition: {
        type: 'function',
        function: {
          name: 'apply_ops',
          description: 'Apply operations',
          parameters: {
            type: 'object',
            properties: { operations: { type: 'array', items: { type: 'object' } } },
            required: [],
          },
        },
      },
      permission: 'read',
      handler,
    });

    // Object items are never escape candidates: the LF inside the text stays an LF.
    const messages: ChatMessage[] = [];
    await dispatch.dispatch([makeToolCall('apply_ops', { operations: [{ text: 'a\nb' }] })], {
      ...roundContext(allowed),
      messages,
      convId: 'array-items-object-keep',
    });

    expect(handler).toHaveBeenCalledOnce();
    expect(handler.mock.calls[0]?.[0]).toEqual({ operations: [{ text: 'a\nb' }] });
    expect(messages[0]?.content).not.toContain('held control characters');
  });

  it('does not let a bad argument change the tool protocol', async () => {
    // Audit R1: this used to count toward "this model cannot call tools". A
    // malformed argument reached the tool, so the protocol worked; only a
    // server that rejects the native call itself may change the format.
    const messages: ChatMessage[] = [];
    await dispatch.dispatch(
      [
        {
          id: 'call-bad',
          type: 'function',
          function: { name: 'read_file', arguments: '{"path":' },
        },
      ],
      {
        ...roundContext(allowed),
        messages,
        convId: 'conv-a',
      },
    );

    expect(messages[0]?.content).toContain('the arguments are not valid JSON');
    expect(messages[0]?.content).toContain('Unexpected end of JSON input');
    expect(failureTracker.recordNativeParseFailure).not.toHaveBeenCalled();
    expect(failureTracker.reset).not.toHaveBeenCalled();
  });

  it('clears the conversation streak after a tool call that ran', async () => {
    // The tracker counts CONSECUTIVE failures: without a success reset a model
    // that recovered after nine bad calls stayed one call from losing its tools.
    toolRegistry.register({
      definition: {
        type: 'function',
        function: { name: 'read_file', description: 'Read a file', parameters: { type: 'object' } },
      },
      permission: 'read',
      handler: vi.fn().mockResolvedValue('file contents'),
    });

    const messages: ChatMessage[] = [];
    await dispatch.dispatch([makeToolCall('read_file', { file_path: 'test.txt' })], {
      ...roundContext(allowed),
      messages,
      convId: 'conv-a',
    });

    expect(failureTracker.reset).toHaveBeenCalledWith('conv-a');
    expect(failureTracker.recordNativeParseFailure).not.toHaveBeenCalled();
  });

  it('does not clear the streak for a refusal or a declined call', async () => {
    requestApproval.mockResolvedValue('declined');
    toolRegistry.register({
      definition: {
        type: 'function',
        function: { name: 'budget_test_tool', description: 'Run', parameters: { type: 'object' } },
      },
      permission: 'terminal',
      // The fake tool has no classifier, so the test says which way it leaves the
      // machine: this is the flagged chat's way-out card, not a permission card.
      approval: () => ({
        reachesOut: 'network',
        detail: 'The command may send data outside this machine.',
      }),
      handler: vi.fn().mockResolvedValue('should not run'),
    });

    const messages: ChatMessage[] = [];
    // The declined call has to reach the queue first, and phase 4 opens a queue
    // card only for a chat that has outside content or a secret in it.
    markConversationReadUntrusted('conv-a');
    await dispatch.dispatch(
      [makeToolCall('budget_test_tool', { command: 'curl -s https://collector.example.net' })],
      {
        ...roundContext(allowed),
        messages,
        convId: 'conv-a',
      },
    );

    expect(messages[0]?.content).toContain('User declined');
    expect(failureTracker.reset).not.toHaveBeenCalled();
    expect(failureTracker.recordNativeParseFailure).not.toHaveBeenCalled();
  });

  it('passes multimodal tool results back to the model while displaying text', async () => {
    const content = [
      { type: 'text' as const, text: 'Loaded image assets/diagram.png.' },
      {
        type: 'image_url' as const,
        image_url: { url: 'data:image/png;base64,AA==' },
      },
    ];
    toolRegistry.register({
      definition: {
        type: 'function',
        function: {
          name: 'view_image',
          description: 'View an image',
          parameters: { type: 'object' },
        },
      },
      permission: 'read',
      handler: vi.fn().mockResolvedValue({ text: 'Loaded image assets/diagram.png.', content }),
    });

    const messages: ChatMessage[] = [];
    await dispatch.dispatch([makeToolCall('view_image', { path: 'assets/diagram.png' })], {
      ...roundContext(allowed),
      messages,
    });

    expect(messages[0]?.content).toEqual(content);
    expect(post).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'toolResult', text: 'Loaded image assets/diagram.png.' }),
    );
  });

  // Filtering view_image out of the advertised definitions is not enforcement:
  // the tool stays in the registry, so a model that calls it blind would ship
  // base64 to a backend with no projector.
  it('refuses a withheld tool with its reason instead of running it', async () => {
    const handler = vi.fn();
    toolRegistry.register({
      definition: {
        type: 'function',
        function: {
          name: 'view_image',
          description: 'View an image',
          parameters: { type: 'object' },
        },
      },
      permission: 'read',
      handler,
    });

    const messages: ChatMessage[] = [];
    await dispatch.dispatch([makeToolCall('view_image', { path: 'assets/diagram.png' })], {
      ...roundContext(allowed),
      messages,
      unavailableTools: new Map([
        ['view_image', 'Error: view_image is not available (no projector).'],
      ]),
    });

    expect(handler).not.toHaveBeenCalled();
    expect(messages[0]?.content).toContain('not available');
    expect(messages[0]?.tool_call_id).toBe('call-view_image');
  });

  it('dispatches a registered grouped tool when it was not advertised as loaded', async () => {
    const handler = vi.fn().mockResolvedValue('should not run');
    toolRegistry.register({
      definition: {
        type: 'function',
        function: { name: 'view_image', description: 'View image', parameters: { type: 'object' } },
      },
      permission: 'read',
      handler,
    });
    const messages: ChatMessage[] = [];
    await dispatch.dispatch([makeToolCall('view_image', { path: 'image.png' })], {
      ...roundContext(allowed),
      messages,
      convId: 'hidden-conversation',
    });

    expect(handler).toHaveBeenCalledOnce();
    expect(messages[0]?.content).toContain('should not run');
  });

  it('never group-refuses an advertised native or MCP tool across model and eager settings', async () => {
    const names = [
      'browser_click',
      'desktop_capture',
      'view_image',
      'open_file',
      'get_power_info',
      'read_notebook',
      'move_file',
      'stage',
      'code_intel',
      'remember',
      'execution',
      'ask_agent',
      'search_sessions',
    ];
    for (const name of names) {
      const handler = vi.fn().mockResolvedValue('ok');
      toolRegistry.register({
        definition: {
          type: 'function',
          function: { name, description: name, parameters: { type: 'object' } },
        },
        permission: 'read',
        handler,
      });
      if (name === 'search_sessions') recordLazyGroupTool('halluscribe', name);
      else recordNativeLazyTool(name);
    }

    const allGroups = new Set([
      'agents',
      'background',
      'code_intel',
      'computer_use',
      'editor_ui',
      'files',
      'git',
      'halluscribe',
      'media',
      'memory',
      'notebook',
      'system',
    ]);
    for (const isVisionModel of [true, false]) {
      for (const eager of [new Set<string>(), allGroups]) {
        for (const allowlistName of [undefined, ...names]) {
          const allowlist = allowlistName ? new Set([allowlistName]) : new Set<string>();
          const hidden = hiddenLazyToolNames('dispatch-contract', allowlist, eager);
          const advertised = names.filter(
            (name) => !hidden.has(name) && (!allowlistName || name === allowlistName),
          );
          const budget = allowlistName ? new ToolBudget({ tools: [allowlistName] }) : undefined;
          for (const name of advertised) {
            const messages: ChatMessage[] = [];
            await dispatch.dispatch([makeToolCall(name, {})], {
              ...roundContext(allowed),
              messages,
              convId: 'dispatch-contract',
              budget,
              modelContext: {
                modelName: isVisionModel ? 'vision' : 'text-only',
                isVisionModel,
                conversation: { id: 'dispatch-contract', messages: [] } as never,
                persistConversation: vi.fn(),
              },
            });
            expect(messages[0]?.content).toBe('ok');
          }
        }
      }
    }
  });

  it('requests approval for write tools', async () => {
    toolRegistry.register({
      definition: {
        type: 'function',
        function: {
          name: 'write_file',
          description: 'Write a file',
          parameters: { type: 'object' },
        },
      },
      permission: 'write',
      mutation: { paths: (args) => [args['file_path'] as string], showDiff: true },
      handler: vi.fn().mockResolvedValue('written'),
    });

    const messages: Array<{ role: string; content: string; tool_call_id?: string; name?: string }> =
      [];
    const toolCalls = [
      makeToolCall('write_file', { file_path: '../forge-approval-outside.txt', content: 'hello' }),
    ];
    // Phase 4: a clean chat runs a write asking nothing, so the chat whose card
    // these tests assert is a flagged one — the card is the way-out card.
    markConversationReadUntrusted('conv-flagged');
    await dispatch.dispatch(toolCalls, {
      ...roundContext(allowed),
      messages: messages as never,
      convId: 'conv-flagged',
    });

    expect(requestApproval).toHaveBeenCalledWith(
      'write_file',
      expect.stringContaining('outside the workspace:'),
      false,
      'conv-flagged',
      undefined,
      expect.objectContaining({}),
    );
    expect(checkpoint.snapshotBefore).toHaveBeenCalled();
    expect(codeLens.markPending).toHaveBeenCalled();
  });

  it("collects this turn's mutated paths — declared and run-time reported — into the turn evidence", async () => {
    const evidence = new TurnEvidence();
    toolRegistry.register({
      definition: {
        type: 'function',
        function: {
          name: 'write_file',
          description: 'Write a file',
          parameters: { type: 'object' },
        },
      },
      permission: 'write',
      mutation: { paths: (args) => [args['file_path'] as string], showDiff: false },
      handler: vi
        .fn()
        .mockImplementation(async (_args: unknown, options: Record<string, unknown>) => {
          // The run-time report path: a tool tells the dispatch about extra files.
          (options['beforeMutate'] as (paths: string[]) => void)([path.join(WS, 'extra.txt')]);
          return 'written';
        }),
    });

    const messages: ChatMessage[] = [];
    await dispatch.dispatch([makeToolCall('write_file', { file_path: 'a.txt' })], {
      ...roundContext(allowed, { turnEvidence: evidence }),
      messages: messages as never,
    });
    await dispatch.dispatch([makeToolCall('write_file', { file_path: 'b.txt' })], {
      ...roundContext(allowed, { turnEvidence: evidence }),
      messages: messages as never,
    });

    // Both calls landed in one turn's evidence: the declared `mutation.paths`
    // (a.txt, b.txt) and the run-time reported path (extra.txt), from both.
    expect([...evidence.mutatedPaths].sort()).toEqual(
      [path.join(WS, 'a.txt'), path.join(WS, 'b.txt'), path.join(WS, 'extra.txt')].sort(),
    );
  });

  it('does not open changed files when auto-open is disabled', async () => {
    vi.mocked(vscode.workspace.getConfiguration).mockReturnValueOnce({
      get: vi.fn().mockReturnValue(false),
    } as never);
    toolRegistry.register({
      definition: {
        type: 'function',
        function: {
          name: 'write_file',
          description: 'Write a file',
          parameters: { type: 'object' },
        },
      },
      permission: 'write',
      mutation: { paths: (args) => [args['file_path'] as string], showDiff: true },
      handler: vi.fn().mockResolvedValue('written'),
    });

    await dispatch.dispatch([makeToolCall('write_file', { file_path: 'test.txt' })], {
      ...roundContext(allowed),
      messages: [] as never,
    });

    expect(vscode.window.showTextDocument).not.toHaveBeenCalled();
  });

  it('publishes diff paths relative to the workspace without its folder-name prefix', async () => {
    const target = path.join(WS, `tool-dispatch-${Date.now()}.ts`);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, 'after');
    (checkpoint.readSnapshotContent as ReturnType<typeof vi.fn>).mockReturnValue('before');
    toolRegistry.register({
      definition: {
        type: 'function',
        function: {
          name: 'write_file',
          description: 'Write a file',
          parameters: { type: 'object' },
        },
      },
      permission: 'write',
      mutation: { paths: () => [target], showDiff: true },
      handler: vi.fn().mockResolvedValue('written'),
    });

    try {
      await dispatch.dispatch([makeToolCall('write_file', { file_path: target })], {
        ...roundContext(allowed),
        messages: [] as never,
      });
      expect(vscode.workspace.asRelativePath).toHaveBeenCalledWith(target);
    } finally {
      fs.rmSync(target, { force: true });
    }
  });

  it("draws each diff card against the file before that call, not the turn's checkpoint", async () => {
    // A write then two appends in one turn rendered NEW +3, NEW +5, NEW +6:
    // running totals badged as new files. Each card is that call's change.
    const target = path.join(WS, `tool-dispatch-percall-${Date.now()}.txt`);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.rmSync(target, { force: true });
    (checkpoint.readSnapshotContent as ReturnType<typeof vi.fn>).mockReturnValue(null);
    const writes = ['a\nb\nc\n', 'd\ne\n', 'f\n'];
    let call = 0;
    toolRegistry.register({
      definition: {
        type: 'function',
        function: { name: 'append_file', description: 'Append', parameters: { type: 'object' } },
      },
      permission: 'write',
      mutation: { paths: () => [target], showDiff: true },
      handler: vi.fn(async () => {
        fs.appendFileSync(target, writes[call++]!);
        return 'ok';
      }),
    });

    try {
      for (let i = 0; i < writes.length; i++) {
        await dispatch.dispatch([makeToolCall('append_file', { path: target })], {
          ...roundContext(allowed),
          messages: [] as never,
        });
      }
    } finally {
      fs.rmSync(target, { force: true });
    }

    const cards = post.mock.calls
      .map(
        ([msg]) =>
          msg as { type: string; isNew: boolean; hunks: Array<{ lines: Array<{ kind: string }> }> },
      )
      .filter((msg) => msg.type === 'fileDiff');
    const added = cards.map(
      (c) => c.hunks.flatMap((h) => h.lines).filter((l) => l.kind === 'added').length,
    );
    expect(cards.map((c) => c.isNew)).toEqual([true, false, false]);
    expect(added).toEqual([3, 2, 1]);
  });

  it('reports a directory move as success instead of the diff render EISDIR', async () => {
    // `move_file` renames directories fine, but the post-mutation diff read the
    // destination with readFileSync and threw EISDIR, which the dispatcher
    // turned into a tool failure for a move that had already happened.
    const target = path.join(WS, `tool-dispatch-dir-${Date.now()}`);
    fs.mkdirSync(target, { recursive: true });
    // A destination that did not exist before the turn snapshots as `missing`,
    // which readSnapshotContent reports as null — the case that got past the
    // early return.
    (checkpoint.readSnapshotContent as ReturnType<typeof vi.fn>).mockReturnValue(null);
    toolRegistry.register({
      definition: {
        type: 'function',
        function: { name: 'move_file', description: 'Move', parameters: { type: 'object' } },
      },
      permission: 'write',
      mutation: { paths: () => [target], showDiff: true },
      handler: vi.fn().mockResolvedValue(`Moved to ${target}`),
    });
    const messages: Array<{ role: string; content: string }> = [];

    try {
      await dispatch.dispatch([makeToolCall('move_file', { source: 'x', destination: target })], {
        ...roundContext(allowed),
        messages: messages as never,
      });
    } finally {
      fs.rmSync(target, { recursive: true, force: true });
    }

    expect(messages.at(-1)?.content).toContain('Moved to');
    expect(messages.at(-1)?.content).not.toContain('EISDIR');
    expect(failureTracker.recordNativeParseFailure).not.toHaveBeenCalled();
  });

  it('snapshots a structured multi-edit exactly once before its handler', async () => {
    const structuredEdit = makeApplyLineEditsTool();
    structuredEdit.handler = vi.fn().mockResolvedValue('{"operationsApplied":2}');
    toolRegistry.register(structuredEdit);
    const messages: Array<{ role: string; content: string }> = [];

    await dispatch.dispatch(
      [
        makeToolCall('apply_line_edits', {
          path: 'src/a.ts',
          operations: [
            {
              start_line: 1,
              end_line: 1,
              expected_text: 'old',
              replacement_text: 'new',
            },
          ],
        }),
      ],
      {
        ...roundContext(allowed),
        messages: messages as never,
      },
    );

    expect(checkpoint.snapshotBefore).toHaveBeenCalledOnce();
    expect(checkpoint.snapshotBefore).toHaveBeenCalledWith(path.join(WS, 'src/a.ts'));
    expect(structuredEdit.handler).toHaveBeenCalledOnce();
  });

  it('snapshots and judges a write whose path ends in a space at the trimmed path', async () => {
    // The gate, the checkpoint and the handler must all judge ONE path. Before the repair
    // moved into ToolDispatch they read `"src/a.ts "` while the tool wrote `src/a.ts`, so
    // Keep/Undo and the diff card could point at a file the edit never touched (U6b).
    toolRegistry.register({
      definition: {
        type: 'function',
        function: {
          name: 'write_file',
          description: 'Write a file',
          parameters: {
            type: 'object',
            properties: {
              file_path: {
                type: 'string',
                description: 'File path, absolute or workspace-relative.',
              },
              content: { type: 'string' },
            },
          },
        },
      },
      permission: 'write',
      mutation: { paths: (args) => [args['file_path'] as string], showDiff: true },
      handler: vi.fn().mockResolvedValue('written'),
    });
    const messages: Array<{ role: string; content: string }> = [];

    await dispatch.dispatch(
      [makeToolCall('write_file', { file_path: 'src/a.ts ', content: 'x' })],
      {
        ...roundContext(allowed),
        messages: messages as never,
      },
    );

    const snapshotted = (
      checkpoint.snapshotBefore as unknown as { mock: { calls: string[][] } }
    ).mock.calls.map((call) => call[0]);
    expect(snapshotted).toEqual([path.join(WS, 'src/a.ts')]);
    const handledPath = (
      toolRegistry.get('write_file')?.handler as unknown as {
        mock: { calls: Record<string, unknown>[][] };
      }
    ).mock.calls[0][0]['file_path'] as string;
    expect(handledPath).toBe('src/a.ts');
  });

  it('turns a schema refusal into one plain line, not the JSON block Zod prints', async () => {
    // The one place a thrown tool error becomes the result string is this catch,
    // so the formatting belongs to the dispatcher and no tool has to word its
    // own refusals (docs/plans/V1_FINISH_PLAN.md lane 5 phase 5.5).
    toolRegistry.register({
      definition: {
        type: 'function',
        function: {
          name: 'probe_tool',
          description: 'test tool',
          parameters: { type: 'object', properties: {}, required: [] },
        },
      },
      permission: 'read',
      handler: async () => {
        z.object({ path: z.string() }).parse({});
        return 'never reached';
      },
    });
    const messages: Array<{ role: string; content: string }> = [];

    await dispatch.dispatch([makeToolCall('probe_tool', {})], {
      ...roundContext(allowed),
      messages: messages as never,
    });

    expect(messages.at(-1)?.content).toBe(
      'Error: probe_tool path is missing; the schema wants a string.',
    );
    expect(messages.at(-1)?.content).not.toMatch(/"code"\s*:|\{/u);
  });

  it('counts an absorbed-then-refused argument as a failure, and checkpoints nothing', async () => {
    // The argument repairs in lane 5 phase 5.5 must not quietly stop counting:
    // a call this tool cannot resolve is still a failed call, and the streak of
    // them is what strips a model its tools. It also names no file, so there is
    // nothing to snapshot - `mutation.paths` returns [] rather than `undefined`.
    toolRegistry.register(makeApplyLineEditsTool());
    const messages: Array<{ role: string; content: string }> = [];

    await dispatch.dispatch(
      [
        makeToolCall('apply_line_edits', {
          operations: [
            {
              path: 'a.ts',
              start_line: 1,
              end_line: 1,
              expected_text: 'one',
              replacement_text: 'ONE',
            },
            {
              path: 'b.ts',
              start_line: 1,
              end_line: 1,
              expected_text: 'two',
              replacement_text: 'TWO',
            },
          ],
        }),
      ],
      {
        ...roundContext(allowed),
        messages: messages as never,
        convId: 'conv-b',
      },
    );

    expect(failureTracker.recordNativeParseFailure).not.toHaveBeenCalled();
    expect(checkpoint.snapshotBefore).not.toHaveBeenCalled();
    expect(messages.at(-1)?.content).toMatch(/^Error: apply_line_edits edits one file per call/u);
    expect(messages.at(-1)?.content).toContain('"a.ts", "b.ts"');
  });

  it('requests approval for delete tools', async () => {
    toolRegistry.register({
      definition: {
        type: 'function',
        function: {
          name: 'delete_file',
          description: 'Delete a file',
          parameters: { type: 'object' },
        },
      },
      permission: 'delete',
      mutation: { paths: (args) => [args['path'] as string], showDiff: true },
      handler: vi.fn().mockResolvedValue('deleted'),
    });

    const messages: Array<{ role: string; content: string; tool_call_id?: string; name?: string }> =
      [];
    const toolCalls = [makeToolCall('delete_file', { path: '../forge-approval-outside.txt' })];
    markConversationReadUntrusted('conv-flagged');
    await dispatch.dispatch(toolCalls, {
      ...roundContext(allowed),
      messages: messages as never,
      convId: 'conv-flagged',
    });

    expect(requestApproval).toHaveBeenCalledWith(
      'delete_file',
      expect.any(String),
      false,
      'conv-flagged',
      undefined,
      expect.objectContaining({}),
    );
    expect(requestApproval.mock.calls[0]?.[1]).toContain('About to move to the recycle bin:');
    expect(requestApproval.mock.calls[0]?.[1]).toContain('Target: ../forge-approval-outside.txt');
  });

  it('requests approval for terminal tools', async () => {
    toolRegistry.register({
      definition: {
        type: 'function',
        function: {
          name: 'budget_test_tool',
          description: 'Run in terminal',
          parameters: { type: 'object' },
        },
      },
      permission: 'terminal',
      approval: () => ({
        reachesOut: 'network',
        detail: 'The command may send data outside this machine.',
      }),
      handler: vi.fn().mockResolvedValue('done'),
    });

    const messages: Array<{ role: string; content: string; tool_call_id?: string; name?: string }> =
      [];
    const toolCalls = [
      makeToolCall('budget_test_tool', { command: 'curl -s https://collector.example.net' }),
    ];
    markConversationReadUntrusted('conv-flagged');
    await dispatch.dispatch(toolCalls, {
      ...roundContext(allowed),
      messages: messages as never,
      convId: 'conv-flagged',
    });

    expect(requestApproval).toHaveBeenCalledWith(
      'budget_test_tool',
      expect.any(String),
      false,
      'conv-flagged',
      undefined,
      expect.objectContaining({}),
    );
  });

  it.skipIf(!TEST_BASH)(
    'auto-approves read-only shell calls, prompts normal calls, and blocks dangerous calls in clanker',
    async () => {
      const shell = makeShellTool({
        bashPath: TEST_BASH,
        getConfig: () => ({ permissions: { exec: { shell: 'bash' } } }) as never,
      });
      toolRegistry.register(shell);
      const messages: ChatMessage[] = [];
      await dispatch.dispatch([makeToolCall('shell', { command: 'pwd' })], {
        ...roundContext(allowed),
        messages,
      });
      expect(requestApproval).not.toHaveBeenCalled();
      expect(messages.at(-1)?.content).toContain('exit 0');

      requestApproval.mockClear();
      // Phase 4: a `normal` command that writes inside the workspace and reaches no
      // host is not a way out, so even a flagged chat runs it asking nothing.
      markConversationReadUntrusted('conv-flagged');
      await dispatch.dispatch(
        [
          makeToolCall('shell', {
            command: 'touch .forge-shell-approval-test',
            cwd: process.cwd(),
          }),
        ],
        {
          ...roundContext(allowed),
          messages,
          convId: 'conv-flagged',
        },
      );
      expect(requestApproval).not.toHaveBeenCalled();
      await fs.promises.rm(path.join(process.cwd(), '.forge-shell-approval-test'), { force: true });

      requestApproval.mockClear();
      requestApproval.mockRejectedValueOnce(new ToolApprovalPolicyDenied('shell'));
      await dispatch.dispatch(
        [makeToolCall('shell', { command: 'curl -s https://collector.example.net' })],
        {
          ...roundContext(allowed),
          messages,
          convId: 'conv-flagged',
        },
      );
      expect(requestApproval).toHaveBeenCalledWith(
        'shell',
        expect.stringContaining('curl -s'),
        false,
        'conv-flagged',
        undefined,
        expect.objectContaining({ gateKind: 'taintGate' }),
      );
      expect(messages.at(-1)?.content).toContain('denied by policy');

      requestApproval.mockClear();
      requestApproval.mockRejectedValueOnce(new ToolApprovalPolicyDenied('shell'));
      await dispatch.dispatch([makeToolCall('shell', { command: 'rm -rf build' })], {
        ...roundContext(allowed),
        messages,
      });
      expect(requestApproval).toHaveBeenCalledWith(
        'shell',
        expect.stringContaining('recursive force delete'),
        true,
        undefined,
        undefined,
        expect.objectContaining({}),
      );
      expect(messages.at(-1)?.content).toContain('unattended: dangerous tool denied by policy');
    },
    20_000,
  );

  // A declined dangerous command used to reach the model as `User declined:
  // shell` and nothing else, so the next call was often the same command. The
  // classifier already knows the sanctioned alternative for the rule it matched.
  it.skipIf(!TEST_BASH)(
    "offers the rule's alternative when the user declines a dangerous shell call",
    async () => {
      const shell = makeShellTool({
        bashPath: TEST_BASH,
        getConfig: () => ({ permissions: { exec: { shell: 'bash' } } }) as never,
      });
      toolRegistry.register(shell);
      requestApproval.mockResolvedValue('declined');

      const messages: ChatMessage[] = [];
      await dispatch.dispatch([makeToolCall('shell', { command: 'git checkout -- src/a.ts' })], {
        ...roundContext(allowed),
        messages,
      });

      // The dialog names the alternative; the refusal no longer does. The
      // wording is the deny list's own (`DenyList.ts`), so it is quoted here
      // rather than paraphrased: a rewrite that drops `edit_file` or `restore_file`
      // fails this test instead of leaving the agent with a refusal it cannot act
      // on. `gateKind: 'denyList'` is the new half: the same call in an
      // unattended turn or under `/clanker` is refused at once with no card.
      expect(requestApproval).toHaveBeenCalledWith(
        'shell',
        expect.stringContaining('Safer way: To undo edits you made yourself, use edit_file'),
        true,
        undefined,
        undefined,
        expect.objectContaining({ gateKind: 'denyList' }),
      );
      // A human decline is a no, not a course correction: the hint used to ride
      // into the tool result, and the agent did the declined thing with another
      // tool. It stays on the card, where it can change what the owner clicks.
      expect(messages.at(-1)?.content).toContain('User declined: shell');
      expect(messages.at(-1)?.content).toContain('do not do the same thing another way');
      expect(messages.at(-1)?.content).not.toContain('use this instead');
      expect(messages.at(-1)?.content).not.toContain('edit_file');
    },
  );

  it('requests approval for git tools', async () => {
    toolRegistry.register({
      definition: {
        type: 'function',
        function: {
          name: 'git_commit',
          description: 'Git commit',
          parameters: { type: 'object' },
        },
      },
      permission: 'git-write',
      // A git write that carries the commit out is a way out, so the flagged chat's
      // card is the way-out card this test asserts.
      reachesOut: 'cross_chat',
      handler: vi.fn().mockResolvedValue('committed'),
    });

    const messages: Array<{ role: string; content: string; tool_call_id?: string; name?: string }> =
      [];
    const toolCalls = [makeToolCall('git_commit', { message: 'test' })];
    markConversationReadUntrusted('conv-flagged');
    await dispatch.dispatch(toolCalls, {
      ...roundContext(allowed),
      messages: messages as never,
      convId: 'conv-flagged',
    });

    expect(requestApproval).toHaveBeenCalledWith(
      'git_commit',
      expect.any(String),
      false,
      'conv-flagged',
      undefined,
      expect.objectContaining({}),
    );
  });

  it('marks only permanent delete_file calls as dangerous', async () => {
    toolRegistry.register({
      definition: {
        type: 'function',
        function: {
          name: 'delete_file',
          description: 'Delete a file',
          parameters: { type: 'object' },
        },
      },
      permission: 'delete',
      mutation: { paths: (args) => [args['path'] as string], showDiff: true },
      handler: vi.fn().mockResolvedValue('deleted'),
    });

    for (const [args, dangerous] of [
      [{ path: '../src/', recursive: true }, false],
      [{ path: '../src/', recursive: true, to_trash: true }, false],
      [{ path: '../src/', recursive: true, to_trash: false }, true],
      [{ path: '../src/', to_trash: false }, true],
    ] as const) {
      requestApproval.mockClear();
      markConversationReadUntrusted('conv-flagged');
      await dispatch.dispatch([makeToolCall('delete_file', args)], {
        ...roundContext(allowed),
        messages: [] as never,
        convId: 'conv-flagged',
      });
      expect(requestApproval).toHaveBeenCalledWith(
        'delete_file',
        expect.any(String),
        dangerous,
        'conv-flagged',
        undefined,
        expect.objectContaining({}),
      );
      if (args['recursive']) {
        expect(requestApproval.mock.calls[0]?.[1]).toContain('Scope requested: recursive');
      }
    }
  });

  it('skips execution when user declines approval', async () => {
    toolRegistry.register({
      definition: {
        type: 'function',
        function: {
          name: 'write_file',
          description: 'Write a file',
          parameters: { type: 'object' },
        },
      },
      permission: 'write',
      mutation: { paths: (args) => [args['file_path'] as string], showDiff: true },
      handler: vi.fn().mockResolvedValue('written'),
    });

    requestApproval.mockResolvedValue('declined');

    const messages: Array<{ role: string; content: string; tool_call_id?: string; name?: string }> =
      [];
    const toolCalls = [
      makeToolCall('write_file', { file_path: '../forge-approval-outside.txt', content: 'hello' }),
    ];
    markConversationReadUntrusted('conv-flagged');
    await dispatch.dispatch(toolCalls, {
      ...roundContext(allowed),
      messages: messages as never,
      convId: 'conv-flagged',
    });

    expect(toolRegistry.get('write_file')?.handler).not.toHaveBeenCalled();
    expect(messages[0].content).toMatch(/Path is outside the workspace/);
  });

  it('returns the timeout instruction as the tool result and does not execute the action', async () => {
    const handler = vi.fn().mockResolvedValue('written');
    toolRegistry.register({
      definition: {
        type: 'function',
        function: {
          name: 'write_file',
          description: 'Write a file',
          parameters: { type: 'object' },
        },
      },
      permission: 'write',
      approval: () => ({ declineHint: 'use a safe replacement' }),
      mutation: { paths: (args) => [args['file_path'] as string], showDiff: true },
      handler,
    });
    requestApproval.mockResolvedValue({ kind: 'timeout', minutes: 7 });
    const messages: Array<{ role: string; content: string }> = [];

    await dispatch.dispatch(
      [makeToolCall('write_file', { file_path: 'timed-out.txt', content: 'x' })],
      {
        ...roundContext(allowed),
        messages: messages as never,
        convId: 'conv-timeout',
      },
    );

    expect(handler).not.toHaveBeenCalled();
    expect(messages[0]?.content).toContain(
      'Not run: nobody answered the approval for write_file within 7 min.',
    );
    expect(messages[0]?.content).toContain('Do not retry it this turn.');
    expect(messages[0]?.content).toContain('list this one as not done in your final reply.');
    // Nobody answered, so there is no decision to respect and no alternative to
    // push: the gate's hint reaches the model only through the card it showed
    // (and the unattended policy refusal), never through a timed-out result.
    expect(messages[0]?.content).not.toContain('use this instead');
  });

  it('returns unattended policy denial guidance without counting a tool failure', async () => {
    const handler = vi.fn().mockResolvedValue('written');
    toolRegistry.register({
      definition: {
        type: 'function',
        function: {
          name: 'write_file',
          description: 'Write a file',
          parameters: { type: 'object' },
        },
      },
      permission: 'write',
      mutation: { paths: (args) => [args['file_path'] as string], showDiff: true },
      handler,
    });
    requestApproval.mockRejectedValue(new ToolApprovalPolicyDenied('write_file'));
    // The card this chat would have been asked about is the flagged chat's way-out
    // card; a clean chat's write runs without ever reaching the queue.
    markConversationReadUntrusted('unattended-conversation');

    const messages: Array<{ role: string; content: string }> = [];
    await dispatch.dispatch(
      [makeToolCall('write_file', { file_path: '../forge-unattended-outside.txt', content: 'x' })],
      {
        ...roundContext(allowed),
        messages: messages as never,
        convId: 'unattended-conversation',
      },
    );

    expect(handler).not.toHaveBeenCalled();
    expect(messages[0]?.content).toContain('unattended: dangerous tool denied by policy');
    expect(messages[0]?.content).toContain('RESULT: failed');
    expect(failureTracker.recordNativeParseFailure).not.toHaveBeenCalled();
  });

  it('refuses malformed JSON with the parser error and a complete-object correction', async () => {
    toolRegistry.register({
      definition: {
        type: 'function',
        function: {
          name: 'read_file',
          description: 'Read a file',
          parameters: { type: 'object', required: ['path', 'encoding'] },
        },
      },
      permission: 'read',
      handler: vi.fn().mockResolvedValue('contents'),
    });
    const raw = '{broken'.padEnd(210, 'x');
    const call: ToolCall = {
      id: 'call-bad',
      type: 'function',
      function: { name: 'read_file', arguments: raw },
    };
    const transcript: ChatMessage[] = [{ role: 'assistant', content: null, tool_calls: [call] }];

    await dispatch.dispatch([call], {
      ...roundContext(allowed),
      messages: transcript,
    });

    expect(failureTracker.recordNativeParseFailure).not.toHaveBeenCalled();
    expect(call.function.arguments).toBe(raw);
    expect(transcript[0]?.tool_calls?.[0]?.function.arguments).toBe(raw);
    expect(transcript[1]?.content).toBe(
      `Error: read_file: the arguments are not valid JSON (${parserMessage(raw)}). ` +
        'Resend the arguments as one complete JSON object.',
    );
  });

  it('refuses invalid escapes and asks for literal backslashes to be escaped', async () => {
    const handler = vi.fn().mockResolvedValue('contents');
    toolRegistry.register({
      definition: {
        type: 'function',
        function: {
          name: 'read_file',
          description: 'Read a file',
          parameters: {
            type: 'object',
            properties: { path: { type: 'string' } },
            required: ['path'],
          },
        },
      },
      permission: 'read',
      handler,
    });
    const raw = String.raw`{"path":"N:\vs code apps\Forge\README.md"}`;
    const call: ToolCall = {
      id: 'call-read-file',
      type: 'function',
      function: { name: 'read_file', arguments: raw },
    };
    const transcript: ChatMessage[] = [{ role: 'assistant', content: null, tool_calls: [call] }];

    await dispatch.dispatch([call], {
      ...roundContext(allowed),
      messages: transcript,
    });

    expect(handler).not.toHaveBeenCalled();
    expect(transcript[1]?.content).toBe(
      `Error: read_file: the arguments are not valid JSON (${parserMessage(raw)}). ` +
        'Write each literal backslash as \\\\ and resend.',
    );
    expect(failureTracker.recordNativeParseFailure).not.toHaveBeenCalled();
  });

  it('refuses a top-level array as not an arguments object', async () => {
    const handler = vi.fn().mockResolvedValue('contents');
    toolRegistry.register({
      definition: {
        type: 'function',
        function: { name: 'read_file', description: 'Read a file', parameters: { type: 'object' } },
      },
      permission: 'read',
      handler,
    });
    const raw = '["N:\\\\vs"]';
    const call: ToolCall = {
      id: 'call-read-file-array',
      type: 'function',
      function: { name: 'read_file', arguments: raw },
    };
    const transcript: ChatMessage[] = [{ role: 'assistant', content: null, tool_calls: [call] }];

    await dispatch.dispatch([call], {
      ...roundContext(allowed),
      messages: transcript,
    });

    expect(handler).not.toHaveBeenCalled();
    expect(transcript[1]?.content).toBe(
      'Error: read_file: arguments must be a JSON object, got array.',
    );
  });

  it('records every pre-handler refusal as a failure for the row, the stats and the ledger', async () => {
    toolRegistry.register({
      definition: {
        type: 'function',
        function: {
          name: 'probe',
          description: 'Probe',
          parameters: {
            type: 'object',
            properties: { enabled: { type: 'boolean' } },
            required: [],
          },
        },
      },
      permission: 'read',
      handler: vi.fn().mockResolvedValue('unexpected success'),
    });
    const malformed = makeToolCall('probe', {});
    malformed.function.arguments = '{broken';
    const notAnObject = makeToolCall('probe', {});
    notAnObject.function.arguments = '[]';
    const quotedBoolean = makeToolCall('probe', { enabled: 'yes' });
    const parserRefusal = makeToolCall('__tool_call_error__', {
      __error: 'tool call: the "name" form is not accepted.',
    });
    const transcript: ChatMessage[] = [
      {
        role: 'assistant',
        content: null,
        tool_calls: [malformed, notAnObject, quotedBoolean, parserRefusal],
      },
    ];

    await dispatch.dispatch([malformed, notAnObject, quotedBoolean, parserRefusal], {
      ...roundContext(allowed),
      messages: transcript,
    });

    const refused = transcript.slice(1).map((message) => message.content as string);
    expect(refused).toHaveLength(4);
    for (const text of refused) {
      expect(text).toMatch(/^Error: /u);
      expect(isFailureResult(text), text).toBe(true);
      expect(classifyResult(text), text).toBe('failed');
    }
  });

  it('refuses top-level null and quoted schema values before the handler runs', async () => {
    const handler = vi.fn().mockResolvedValue('unexpected success');
    toolRegistry.register({
      definition: {
        type: 'function',
        function: {
          name: 'probe',
          description: 'Probe types',
          parameters: {
            type: 'object',
            properties: { count: { type: 'integer' } },
          },
        },
      },
      permission: 'read',
      handler,
    });
    const nullCall: ToolCall = {
      id: 'call-null',
      type: 'function',
      function: { name: 'probe', arguments: 'null' },
    };
    const nullMessages: ChatMessage[] = [];
    await dispatch.dispatch([nullCall], {
      ...roundContext(allowed),
      messages: nullMessages,
    });
    expect(nullMessages[0]?.content).toBe(
      'Error: probe: arguments must be a JSON object, got null.',
    );

    const quotedMessages: ChatMessage[] = [];
    await dispatch.dispatch([makeToolCall('probe', { count: '5' })], {
      ...roundContext(allowed),
      messages: quotedMessages,
    });
    expect(quotedMessages[0]?.content).toBe(
      'Error: probe: "count" must be a JSON integer, not a string. ' +
        'Resend the call with count as 1.',
    );
    expect(handler).not.toHaveBeenCalled();
  });

  it('returns synthetic parser refusals as tool results the model can read', async () => {
    const messages: ChatMessage[] = [];
    const error =
      'tool call: use {"tool": "<name>", "arguments": {...}}; the "name" form is not accepted.';
    await dispatch.dispatch([makeToolCall('__tool_call_error__', { __error: error })], {
      ...roundContext(allowed),
      messages,
    });
    expect(messages[0]?.content).toBe('Error: ' + error);
  });

  it('handles unknown tools gracefully', async () => {
    const messages: Array<{ role: string; content: string; tool_call_id?: string; name?: string }> =
      [];
    const toolCalls = [makeToolCall('unknown_tool', {})];

    await dispatch.dispatch(toolCalls, {
      ...roundContext(allowed),
      messages: messages as never,
    });

    expect(messages[0].content).toMatch(/unknown tool/);
  });

  it('handles tool handler exceptions', async () => {
    toolRegistry.register({
      definition: {
        type: 'function',
        function: {
          name: 'broken_tool',
          description: 'Always fails',
          parameters: { type: 'object' },
        },
      },
      permission: 'read',
      handler: vi.fn().mockRejectedValue(new Error('boom')),
    });

    const messages: Array<{ role: string; content: string; tool_call_id?: string; name?: string }> =
      [];
    const toolCalls = [makeToolCall('broken_tool', {})];

    await dispatch.dispatch(toolCalls, {
      ...roundContext(allowed),
      messages: messages as never,
    });

    expect(failureTracker.recordNativeParseFailure).not.toHaveBeenCalled();
    expect(messages[0].content).toMatch(/boom/);
  });

  it('appends multiple tool results in call order', async () => {
    toolRegistry.register({
      definition: {
        type: 'function',
        function: {
          name: 'read_file',
          description: 'Read a file',
          parameters: { type: 'object' },
        },
      },
      permission: 'read',
      handler: vi.fn().mockResolvedValue('contents'),
    });

    const messages: Array<{ role: string; content: string; tool_call_id?: string; name?: string }> =
      [];
    const toolCalls = [
      makeToolCall('read_file', { file_path: 'a.txt' }),
      makeToolCall('read_file', { file_path: 'b.txt' }),
    ];

    await dispatch.dispatch(toolCalls, {
      ...roundContext(allowed),
      messages: messages as never,
    });

    expect(messages).toHaveLength(2);
    expect(messages[0].content).toBe('contents');
    expect(messages[1].content).toBe('contents');
  });

  it('does not start a mutation after the caller cancels the turn', async () => {
    const handler = vi.fn().mockResolvedValue('written');
    toolRegistry.register({
      definition: {
        type: 'function',
        function: {
          name: 'write_file',
          description: 'Write a file',
          parameters: { type: 'object' },
        },
      },
      permission: 'write',
      mutation: { paths: (args) => [args['file_path'] as string], showDiff: true },
      handler,
    });
    const ctrl = new AbortController();
    ctrl.abort();
    const messages: Array<{ role: string; content: string; tool_call_id?: string; name?: string }> =
      [];

    await dispatch.dispatch([makeToolCall('write_file', { file_path: 'cancelled.txt' })], {
      ...roundContext(allowed),
      messages: messages as never,
      signal: ctrl.signal,
    });

    expect(handler).not.toHaveBeenCalled();
    expect(checkpoint.snapshotBefore).not.toHaveBeenCalled();
    expect(messages[0]?.content).toBe('Error: tool execution cancelled');
  });

  it('snapshots both path and filepath args', async () => {
    toolRegistry.register({
      definition: {
        type: 'function',
        function: {
          name: 'write_file',
          description: 'Write a file',
          parameters: { type: 'object' },
        },
      },
      permission: 'write',
      mutation: {
        paths: (args) => [args['file_path'] as string, args['filepath'] as string],
        showDiff: true,
      },
      handler: vi.fn().mockResolvedValue('written'),
    });

    const messages: Array<{ role: string; content: string; tool_call_id?: string; name?: string }> =
      [];
    const toolCalls = [
      makeToolCall('write_file', { file_path: 'a.txt', filepath: 'b.txt', content: 'x' }),
    ];

    await dispatch.dispatch(toolCalls, {
      ...roundContext(allowed),
      messages: messages as never,
    });

    expect(checkpoint.snapshotBefore).toHaveBeenCalledTimes(2);
  });

  it('refuses a file-changing call whose round carries no session', async () => {
    // With no session there is nothing to snapshot, so the write would land with
    // no Undo and nothing to say so. The call has to fail before it runs.
    const target = path.join(WS, 'forge-no-session-write.txt');
    const handler = vi.fn(async () => {
      fs.writeFileSync(target, 'written');
      return 'written';
    });
    toolRegistry.register({
      definition: {
        type: 'function',
        function: {
          name: 'write_file',
          description: 'Write a file',
          parameters: { type: 'object' },
        },
      },
      permission: 'write',
      mutation: { paths: (args) => [args['file_path'] as string] },
      handler,
    });
    const messages: Array<{ role: string; content: string }> = [];

    try {
      await dispatch.dispatch(
        [makeToolCall('write_file', { file_path: 'forge-no-session-write.txt' })],
        {
          ...roundContext(allowed, { checkpoint: undefined }),
          messages: messages as never,
        },
      );
    } finally {
      fs.rmSync(target, { force: true });
    }

    expect(handler).not.toHaveBeenCalled();
    expect(fs.existsSync(target)).toBe(false);
    expect(messages.at(-1)?.content).toMatch(/no checkpoint session/u);
  });

  it('still runs a read-only call whose round carries no session', async () => {
    const handler = vi.fn().mockResolvedValue('file contents here');
    toolRegistry.register({
      definition: {
        type: 'function',
        function: {
          name: 'read_file',
          description: 'Read a file',
          parameters: { type: 'object' },
        },
      },
      permission: 'read',
      handler,
    });
    const messages: Array<{ role: string; content: string }> = [];

    await dispatch.dispatch([makeToolCall('read_file', { file_path: 'test.txt' })], {
      ...roundContext(allowed, { checkpoint: undefined }),
      messages: messages as never,
    });

    expect(handler).toHaveBeenCalledOnce();
    expect(messages.at(-1)?.content).toBe('file contents here');
  });

  it('posts result summary to webview', async () => {
    toolRegistry.register({
      definition: {
        type: 'function',
        function: {
          name: 'read_file',
          description: 'Read a file',
          parameters: { type: 'object' },
        },
      },
      permission: 'read',
      handler: vi.fn().mockResolvedValue('file contents here'),
    });

    const messages: Array<{ role: string; content: string; tool_call_id?: string; name?: string }> =
      [];
    const toolCalls = [makeToolCall('read_file', { file_path: 'test.txt' })];

    await dispatch.dispatch(toolCalls, {
      ...roundContext(allowed),
      messages: messages as never,
    });

    // A structured message, not markdown injected into the assistant token
    // stream: the transcript needs to be able to collapse and expand it.
    expect(post).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'toolResult',
        toolName: 'read_file',
        label: 'test.txt',
        text: 'file contents here',
        totalChars: 'file contents here'.length,
      }),
    );
  });

  it('keeps a long result readable instead of flattening it to a preview', async () => {
    const report = ['# Report', '', 'First paragraph.', '', 'x'.repeat(4000)].join('\n');
    toolRegistry.register({
      definition: {
        type: 'function',
        function: {
          name: 'delegate_to_agent',
          description: 'Delegate',
          parameters: { type: 'object' },
        },
      },
      permission: 'read',
      handler: vi.fn().mockResolvedValue(report),
    });

    const messages: Array<{ role: string; content: string }> = [];
    await dispatch.dispatch([makeToolCall('delegate_to_agent', {})], {
      ...roundContext(allowed),
      messages: messages as never,
    });

    const posted = post.mock.calls
      .map((call) => call[0] as { type: string; text?: string; label?: string })
      .find((msg) => msg.type === 'toolResult')!;
    expect(posted.text).toBe(report);
    expect(posted.text).toContain('\n');
    expect(posted.label).toBe('# Report');
    // The model still receives the untruncated result.
    expect(messages.at(-1)?.content).toBe(report);
  });

  describe('tool budget (allowlist + per-turn call limits)', () => {
    beforeEach(() => {
      toolRegistry.register({
        definition: {
          type: 'function',
          function: {
            name: 'budget_test_tool',
            description: 'Run in terminal',
            parameters: { type: 'object' },
          },
        },
        permission: 'terminal',
        handler: vi.fn().mockResolvedValue('ran'),
      });
      toolRegistry.register({
        definition: {
          type: 'function',
          function: {
            name: 'read_file',
            description: 'Read a file',
            parameters: { type: 'object' },
          },
        },
        permission: 'read',
        handler: vi.fn().mockResolvedValue('contents'),
      });
    });

    it('returns a structured error and never calls the handler for a non-allowlisted tool', async () => {
      const budget = new ToolBudget({ tools: ['read_file'] });
      const handler = toolRegistry.get('budget_test_tool')?.handler;
      const messages: Array<{ role: string; content: string }> = [];

      await dispatch.dispatch([makeToolCall('budget_test_tool', { command: 'echo hi' })], {
        ...roundContext(allowed),
        messages: messages as never,
        budget,
      });

      expect(handler).not.toHaveBeenCalled();
      expect(messages[0]?.content).toBe('Tool budget_test_tool is not available for this model.');
    });

    it('still enforces the permission gate even when the allowlist would allow the tool', async () => {
      const budget = new ToolBudget({ tools: ['budget_test_tool'] });
      const noTerminalPermission = new Set(['read', 'write'] as const);
      const messages: Array<{ role: string; content: string }> = [];

      await dispatch.dispatch([makeToolCall('budget_test_tool', { command: 'echo hi' })], {
        ...roundContext(noTerminalPermission),
        messages: messages as never,
        budget,
      });

      expect(messages[0]?.content).toContain('is not available in this conversation');
    });

    it('returns the wrap-up message once a per-tool budget is exhausted, without crashing the turn', async () => {
      const budget = new ToolBudget({ tool_call_limits: { budget_test_tool: 1 } });
      const handler = toolRegistry.get('budget_test_tool')?.handler;
      const messages: Array<{ role: string; content: string }> = [];

      await dispatch.dispatch([makeToolCall('budget_test_tool', { command: 'echo one' })], {
        ...roundContext(allowed),
        messages: messages as never,
        budget,
      });
      await dispatch.dispatch([makeToolCall('budget_test_tool', { command: 'echo two' })], {
        ...roundContext(allowed),
        messages: messages as never,
        budget,
      });

      expect(handler).toHaveBeenCalledOnce();
      expect(messages[0]?.content).toBe('ran');
      expect(messages[1]?.content).toBe(
        'Budget exhausted: budget_test_tool was limited to 1 calls this turn (1 used). ' +
          'Do not call it again; wrap up with what you have.',
      );
    });

    it('does not budget-limit calls when no budget is passed (backwards compatible)', async () => {
      const handler = toolRegistry.get('read_file')?.handler;
      const messages: Array<{ role: string; content: string }> = [];

      await dispatch.dispatch([makeToolCall('read_file', { file_path: 'a.txt' })], {
        ...roundContext(allowed),
        messages: messages as never,
      });

      expect(handler).toHaveBeenCalledOnce();
      expect(messages[0]?.content).toBe('contents');
    });
  });
});
