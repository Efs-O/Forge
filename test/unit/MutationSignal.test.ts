/**
 * The mutation signal (plan 2026-12-15): one seam for "this round changed
 * something". `recordCallEffects` fires `onMutationSucceeded` only for a call
 * that both mutated and did not fail or get declined, the turn's dispatcher
 * returns `{ mutatingSucceeded }` from that callback, and the note's mutation
 * clock advances through the same signal.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createTurnToolDispatcher } from '../../src/sidebar/turn/turnToolDispatch';
import { ToolDispatch } from '../../src/sidebar/toolDispatch/ToolDispatch';
import { KeepUndoCodeLensProvider } from '../../src/sidebar/KeepUndoCodeLens';
import { createTestToolRegistry } from '../support/testToolRegistry';
import { fakeCheckpointSession } from '../support/toolDispatchRoundContext';
import {
  clearConversationUntrustedState,
  markConversationReadUntrusted,
  resetLazyToolGroups,
} from '../support/stateStores';
import { TurnEvidence } from '../../src/agent/turnEvidence';
import { DEFAULT_TOOL_OUTPUT_LIMITS } from '../../src/tools/toolOutputLimits';
import { ToolBudget } from '../../src/tools/ToolBudget';
import type { RegisteredTool, ToolPermission } from '../../src/tools/ToolRegistry';
import type { ModelTurnContext } from '../../src/sidebar/turn/ModelTurn';
import type { TurnModelFacts } from '../../src/sidebar/turn/turnModelPreflight';
import type { TurnToolSurface } from '../../src/sidebar/turn/turnToolSurface';
import type { ConversationRuntime } from '../../src/sidebar/conversation/sessionTypes';
import type { ModelConfig } from '../../src/config/types';
import type { ForgeConfig } from '../../src/config/types';
import type { RuntimeModelCapabilities } from '../../src/backend/ModelCapabilities';
import type { TurnLifecycle } from '../../src/sidebar/turn/TurnLifecycle';
import { ToolFailureTracker } from '../../src/tools/StripTools';
import type { DiffDecorations } from '../../src/sidebar/DiffDecorations';
import type { ToolCall, ChatMessage } from '../../src/llm/types';

// The shared stub has no `EventEmitter`, and the real code-lens provider
// constructs one. Add just that class over the stub.
vi.mock('vscode', async (importOriginal) => {
  const actual = await importOriginal<typeof import('vscode')>();
  return {
    ...actual,
    EventEmitter: class {
      event = () => ({ dispose: () => undefined });
      fire(): void {}
      dispose(): void {}
    },
  };
});

const allowed = new Set<ToolPermission>([
  'read',
  'search',
  'write',
  'delete',
  'terminal',
  'headless',
  'git-read',
  'git-write',
  'fetch',
]);

function fakeTool(name: string, permission: ToolPermission, result: string): RegisteredTool {
  return {
    definition: {
      type: 'function',
      function: { name, description: 'Fake', parameters: { type: 'object' } },
    },
    permission,
    // The registry requires mutating tools to declare metadata; no paths here,
    // so nothing snapshots or diffs, and the mutation signal still fires.
    ...(permission === 'write' || permission === 'delete'
      ? { mutation: { paths: () => [] as string[] } }
      : {}),
    handler: async () => result,
  };
}

function makeToolCall(name: string): ToolCall {
  return {
    id: `call-${name}`,
    type: 'function',
    function: { name, arguments: '{}' },
  };
}

/** The full turn dispatcher over a real ToolDispatch and registry, with fakes
 *  only for the collaborators this seam does not exercise. */
function harness(requestApprovalResult: 'approved' | 'declined' = 'approved') {
  resetLazyToolGroups();
  const toolRegistry = createTestToolRegistry();
  // A real tracker: `recordCallEffects` calls reset on every run call, so the
  // fake must carry the method, and the class has private state anyway.
  const failureTracker = new ToolFailureTracker();
  const noteMutation = vi.fn();
  const dispatch = new ToolDispatch({
    toolRegistry,
    // The real provider: `renderMutationEffects` marks the pending paths, and
    // its callbacks and diff decorations are never reached by these tools.
    codeLens: new KeepUndoCodeLensProvider(
      () => undefined,
      () => undefined,
      {} as DiffDecorations,
    ),
    failureTracker,
    post: vi.fn(),
    requestApproval: vi.fn().mockResolvedValue(requestApprovalResult),
    // Never touched: the fake tools declare no `showDiff`, so no diff renders.
    diffDecorations: {} as DiffDecorations,
  });
  const ctx = {
    getConfig: () => ({}) as ForgeConfig,
    toolRegistry,
    toolDispatch: dispatch,
    failureTracker,
    lifecycle: {} as TurnLifecycle,
    capabilities: async () => ({}) as RuntimeModelCapabilities,
    warnOnce: () => undefined,
    emitAgentProgress: () => undefined,
    noteMutation,
  } satisfies ModelTurnContext;
  const facts: TurnModelFacts = {
    config: {} as ForgeConfig,
    allowed,
    budget: new ToolBudget({}),
    stripChoice: { strip: false, warning: undefined },
    runtimeCaps: {} as RuntimeModelCapabilities,
    canUseThinkingKwargs: false,
    stripThinkingChannels: false,
    isVisionModel: false,
    unattended: false,
    provider: 'ollama',
  };
  const surface: TurnToolSurface = {
    unavailableTools: undefined,
    writeChunkLimit: 8_000,
    outputLimits: DEFAULT_TOOL_OUTPUT_LIMITS,
    getToolDefinitions: () => [],
    getTextCallDefinitions: () => [],
    nativeTools: false,
  };
  const dispatchToolCalls = createTurnToolDispatcher({
    ctx,
    conv: { id: 'conv-a', messages: [] as ChatMessage[] } as ConversationRuntime,
    model: { name: 'test-model' } as ModelConfig,
    ctrl: new AbortController(),
    postC: vi.fn(),
    facts,
    surface,
    // A mutating call refuses without a session to snapshot into (ToolDispatch).
    checkpoint: fakeCheckpointSession(),
    turnEvidence: new TurnEvidence(),
  });
  return { toolRegistry, noteMutation, dispatchToolCalls };
}

beforeEach(() => {
  clearConversationUntrustedState();
});

afterEach(() => {
  clearConversationUntrustedState();
  resetLazyToolGroups();
});

describe('the mutation signal through the turn dispatcher', () => {
  it('a successful write sets the flag and calls the note clock', async () => {
    const h = harness();
    h.toolRegistry.register(fakeTool('fake_write', 'write', 'Wrote src/x.ts'));
    const result = await h.dispatchToolCalls([makeToolCall('fake_write')], []);
    expect(result).toEqual({ mutatingSucceeded: true });
    expect(h.noteMutation).toHaveBeenCalledWith('conv-a');
  });

  it('a declined call does neither', async () => {
    const h = harness('declined');
    h.toolRegistry.register({
      ...fakeTool('fake_write', 'write', 'should not run'),
      // The declined call has to reach the queue first, and a queue card only
      // opens for a chat that has outside content in it.
      approval: () => ({ reachesOut: 'network', detail: 'May send data outside.' }),
    });
    markConversationReadUntrusted('conv-a');
    const result = await h.dispatchToolCalls([makeToolCall('fake_write')], []);
    expect(result).toEqual({ mutatingSucceeded: false });
    expect(h.noteMutation).not.toHaveBeenCalled();
  });

  it('a failed write does neither', async () => {
    const h = harness();
    h.toolRegistry.register(fakeTool('fake_write', 'write', 'Error: boom'));
    const result = await h.dispatchToolCalls([makeToolCall('fake_write')], []);
    expect(result).toEqual({ mutatingSucceeded: false });
    expect(h.noteMutation).not.toHaveBeenCalled();
  });

  it('a successful read does neither', async () => {
    const h = harness();
    h.toolRegistry.register(fakeTool('fake_read', 'read', 'file contents'));
    const result = await h.dispatchToolCalls([makeToolCall('fake_read')], []);
    expect(result).toEqual({ mutatingSucceeded: false });
    expect(h.noteMutation).not.toHaveBeenCalled();
  });
});
