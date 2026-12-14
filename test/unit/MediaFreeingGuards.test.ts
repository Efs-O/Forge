/**
 * The own-model guards every media and image request path now shares.
 *
 * Review `4d8a1722` (2026-12-14) found the image tools wiring their own copy of
 * the free in `registerAllTools.ts` and the render path scoping the busy answer on
 * a different rule again. Both rules were wrong in opposite directions: the image
 * copy never scoped `isBusy`, so a Strata chat waited out its own hold (BL-031);
 * the render copy scoped it whenever a conversation id existed, even with no model
 * identified — which is exactly when the unscoped answer is the only thing keeping
 * the chat's own server loaded. `freeingForCall` is the one place that decides, so
 * it is pinned here directly, and the tools' own tests pin only that they carry the
 * context through.
 *
 * The model name comes from the call alone. The same review found a fallback name
 * on the wiring with no production setter — every chat turn fills `modelName`
 * (`turnToolDispatch.ts`), and the only other production caller, a remote media job
 * (`src/media/remoteMediaJobTools.ts`), gets tool deps with no lifecycle at all, so
 * it never reaches here. The fallback is gone rather than wired to something that
 * does not exist.
 */
import { describe, expect, it } from 'vitest';
import type { ForgeConfig } from '../../src/config/types';
import {
  REASON_OWN_CONVERSATION_MODEL,
  type MediaLoadedModel,
} from '../../src/tools/media/mediaGpuFreeing';
import { freeingForCall } from '../../src/tools/media/mediaToolDeps';
import type { ToolHandlerContext } from '../../src/tools/toolContract';

/** The context a dispatched call carries; `beforeMutate` is required. */
function callContext(extra: Partial<ToolHandlerContext> = {}): ToolHandlerContext {
  return { beforeMutate: () => undefined, ...extra };
}

const config = {
  engines: { 'strata-multi': { start_command: 'python server.py --port 8091', gpus: [0, 1] } },
  groups: { strata: { endpoint: 'http://127.0.0.1:8091' } },
  models: [{ name: 'chat', engine: 'strata-multi', groups: ['strata'] }],
} as unknown as ForgeConfig;

/** A lifecycle fake that records every `isBusy` call and unloads what it is told. */
function recordingLifecycle(loaded: readonly MediaLoadedModel[]) {
  const busyCalls: [string, string?][] = [];
  const unloadCalls: string[] = [];
  return {
    busyCalls,
    unloadCalls,
    lifecycle: {
      loadedModels: () => loaded,
      isBusy: (name: string, ownConversationId?: string): boolean => {
        busyCalls.push([name, ownConversationId]);
        return false;
      },
      unloadModel: async (name: string) => {
        unloadCalls.push(name);
        return { unloaded: true };
      },
    },
  };
}

describe('freeingForCall — the guards both request paths share', () => {
  it('scopes the busy answer to the conversation once the own model is identified', async () => {
    const { busyCalls, unloadCalls, lifecycle } = recordingLifecycle([
      { name: 'other-chat', gpus: [2] },
    ]);
    const freeing = freeingForCall(
      { lifecycle, getConfig: () => config },
      callContext({ conversationId: 'conv-1', modelName: 'chat' }),
    );
    const result = await freeing.free([2]);
    expect(result.unloaded).toEqual(['other-chat']);
    expect(unloadCalls).toEqual(['other-chat']);
    // BL-031: this chat's own hold must not read as somebody else's work.
    expect(busyCalls).toEqual([['other-chat', 'conv-1']]);
    expect(freeing.ownModel?.engine).toBe('strata-multi');
    expect(freeing.ownModel?.endpoint).toBe('http://127.0.0.1:8091');
  });

  it('keeps the unscoped busy answer when the call identifies no model', async () => {
    // A job or delegated run with a conversation id but no model name: scoping the
    // answer here would let the free unload a server it cannot tell is this run's
    // own, so the conservative (slower) answer stands.
    const { busyCalls, lifecycle } = recordingLifecycle([{ name: 'other-chat', gpus: [2] }]);
    const freeing = freeingForCall(
      { lifecycle, getConfig: () => config },
      callContext({ conversationId: 'conv-1' }),
    );
    expect(freeing.ownModel).toBeUndefined();
    await freeing.free([2]);
    expect(busyCalls).toHaveLength(1);
    expect(busyCalls[0]?.[0]).toBe('other-chat');
    expect(busyCalls[0]?.[1], 'no conversation id passed to the unscoped guard').toBeUndefined();
  });

  it('spares the model this conversation is generating with, and scopes the guard', async () => {
    const { busyCalls, unloadCalls, lifecycle } = recordingLifecycle([
      { name: 'chat', gpus: [2] },
      { name: 'other-chat', gpus: [2] },
    ]);
    const freeing = freeingForCall(
      { lifecycle, getConfig: () => config },
      callContext({ conversationId: 'conv-1', modelName: 'chat' }),
    );
    const result = await freeing.free([2]);
    expect(unloadCalls, 'only the foreign model is unloaded').toEqual(['other-chat']);
    expect(result.untouched).toEqual([{ name: 'chat', reason: REASON_OWN_CONVERSATION_MODEL }]);
    // The identity came from the call, so the guard is scoped to this conversation.
    expect(busyCalls).toEqual([['other-chat', 'conv-1']]);
  });
});
