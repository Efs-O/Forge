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
import { type MediaLoadedModel } from '../../src/tools/media/mediaGpuFreeing';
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

  it('unloads the idle model this conversation is generating with, and scopes the guard', async () => {
    const { busyCalls, unloadCalls, lifecycle } = recordingLifecycle([
      { name: 'chat', gpus: [2] },
      { name: 'other-chat', gpus: [2] },
    ]);
    const freeing = freeingForCall(
      { lifecycle, getConfig: () => config },
      callContext({ conversationId: 'conv-1', modelName: 'chat' }),
    );
    const result = await freeing.free([2]);
    expect(unloadCalls).toEqual(['chat', 'other-chat']);
    expect(result.unloadedOwnModel).toEqual(['chat']);
    // The identity came from the call, so even the own model's busy answer is
    // scoped: this chat's own turn pin must not read as somebody else's work.
    expect(busyCalls).toEqual([
      ['chat', 'conv-1'],
      ['other-chat', 'conv-1'],
    ]);
  });

  it('answers overlap from the config, so a model that is not loaded still counts', async () => {
    // The second-render-in-one-turn case: the first foreground render unloaded
    // this chat's model, and the next model call loads it back regardless of what
    // is loaded now, so the foreground decision cannot read `loadedModels`.
    const { lifecycle } = recordingLifecycle([]);
    const freeing = freeingForCall(
      { lifecycle, getConfig: () => config },
      callContext({ conversationId: 'conv-1', modelName: 'chat' }),
    );
    // `chat` resolves through engine `strata-multi`, whose gpus are [0, 1].
    expect(freeing.overlapsOwnCards([0])).toBe(true);
    expect(freeing.overlapsOwnCards([1, 3])).toBe(true);
    expect(freeing.overlapsOwnCards([2])).toBe(false);
  });

  it('answers no overlap for a model this config does not carry', async () => {
    // A cloud model has no cards, so no render can land on top of it and the chat
    // must not be made to wait for one it cannot compete with.
    const { lifecycle } = recordingLifecycle([]);
    const freeing = freeingForCall(
      { lifecycle, getConfig: () => config },
      callContext({ conversationId: 'conv-1', modelName: 'gpt-remote' }),
    );
    expect(freeing.overlapsOwnCards([0, 1, 2])).toBe(false);
  });

  it('answers no overlap when the call names no model at all', async () => {
    const { lifecycle } = recordingLifecycle([]);
    const freeing = freeingForCall(
      { lifecycle, getConfig: () => config },
      callContext({ conversationId: 'conv-1' }),
    );
    expect(freeing.overlapsOwnCards([0, 1])).toBe(false);
  });
});
