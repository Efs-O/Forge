import { describe, expect, it, vi } from 'vitest';

import {
  collectRunningChats,
  laneCapRefusal,
  modelDemandOnSameServer,
  modelServerKey,
  configModelResolver,
  type LaneCapCheck,
  type LocalChats,
  type RunningChat,
} from '../../src/agentMesh/bus/laneCap';
import type { ForgeConfig } from '../../src/config/types';
import type { SharedModelSlots } from '../../src/backend/strataStatus';
import type { discoverPeers, PeerContext } from '../../src/tools/messageChatPeers';

/** Two Strata entries on two engines, an alias onto the first one's engine, and
 *  a cloud entry that loads nothing here. The origins are what the cap groups
 *  chats by, so they are written out rather than mocked. */
const config = {
  active_model: 'df2',
  llama_server: { n_parallel: 4 },
  models: [
    {
      name: 'df2',
      provider: 'openai-compatible',
      endpoint: 'http://127.0.0.1:8091/v1',
      model: 'flash.gguf',
      unload_path: '/unload',
      n_parallel: 2,
    },
    {
      name: 'df2-alias',
      provider: 'openai-compatible',
      endpoint: 'http://127.0.0.1:8091',
      n_parallel: 2,
    },
    {
      name: 'coder3060',
      provider: 'openai-compatible',
      endpoint: 'http://127.0.0.1:8094/v1',
      model: 'coder.gguf',
      unload_path: '/unload',
      n_parallel: 1,
    },
    { name: 'cloud', provider: 'anthropic', endpoint: 'https://api.example.com/v1' },
  ],
} as unknown as ForgeConfig;

const DF2_ORIGIN = 'http://127.0.0.1:8091';
const COLD = async (): Promise<SharedModelSlots | undefined> => undefined;
const noPeers = vi.fn(async () => ({ peers: [], unreachable: [] }));

function check(input: Partial<LaneCapCheck> & { model: string }): Promise<string | undefined> {
  return laneCapRefusal({
    config,
    local: { conversations: [], modelDemandConversationIds: [], streamingConversationIds: [] },
    peerContext: undefined,
    discover: noPeers as unknown as typeof discoverPeers,
    readSlots: COLD,
    ...input,
  });
}

/** A window holding these chats, all of them running a turn: both lists carry
 *  them, unless `streaming` says which extra ones are mid-turn with no model
 *  demand (parked on `ask_user`). */
function chatsOn(
  models: { id: string; title: string; activeModel: string | null }[],
  streaming?: readonly string[],
): LocalChats {
  const ids = models.map((chat) => chat.id);
  return {
    conversations: models,
    modelDemandConversationIds: ids,
    streamingConversationIds: streaming ?? ids,
  };
}

const twoOnDf2 = chatsOn([
  { id: 'aaaaaaaa-1111-4111-8111-111111111111', title: 'Bug hunt', activeModel: 'df2' },
  { id: 'bbbbbbbb-2222-4222-8222-222222222222', title: 'Lane 1', activeModel: 'df2' },
]);

const refusalText =
  `The model server for df2 (${DF2_ORIGIN}) is already running 2 chats, ` +
  'as many as it serves at once (2): ' +
  '"Bug hunt" (aaaaaaaa), "Lane 1" (bbbbbbbb). ' +
  'Nothing was opened or queued; send again when one of them finishes.';

describe('laneCapRefusal', () => {
  it('refuses a third chat on a server that serves two, with the exact text', async () => {
    expect(await check({ model: 'df2', local: twoOnDf2 })).toBe(refusalText);
  });

  it('refuses a name aimed at the same engine through an alias', async () => {
    const refusal = await check({ model: 'df2-alias', local: twoOnDf2 });
    expect(refusal).toContain('is already running 2 chats');
    expect(refusal).toContain(`(${DF2_ORIGIN})`);
  });

  it('admits a chat aimed at another engine on the same machine', async () => {
    expect(await check({ model: 'coder3060', local: twoOnDf2 })).toBeUndefined();
  });

  it('admits a chat on a model that loads nothing here', async () => {
    const onCloud = chatsOn([
      { id: 'cccccccc', title: 'Cloud chat', activeModel: 'cloud' },
      { id: 'dddddddd', title: 'Another', activeModel: 'cloud' },
    ]);
    expect(await check({ model: 'cloud', local: onCloud })).toBeUndefined();
  });

  it('lets a message to a chat that is already running through', async () => {
    expect(
      await check({ model: 'df2', local: twoOnDf2, targetId: twoOnDf2.conversations[1]?.id }),
    ).toBeUndefined();
  });

  it('lets a message to a chat parked on ask_user through', async () => {
    // Two chats run on df2 (cap 2). A third is mid-turn but waiting on the
    // owner: streaming, with no model demand, so it counts as nothing — and a
    // message to it queues behind its turn instead of starting a fourth chat.
    const local: LocalChats = {
      conversations: [
        { id: 'aaaaaaaa', title: 'Bug hunt', activeModel: 'df2' },
        { id: 'bbbbbbbb', title: 'Lane 1', activeModel: 'df2' },
        { id: 'eeeeeeee', title: 'Parked on ask_user', activeModel: 'df2' },
      ],
      modelDemandConversationIds: ['aaaaaaaa', 'bbbbbbbb'],
      streamingConversationIds: ['aaaaaaaa', 'bbbbbbbb', 'eeeeeeee'],
    };
    expect(await check({ model: 'df2', local, targetId: 'eeeeeeee' })).toBeUndefined();
  });

  it('refuses a message to an idle chat at the cap', async () => {
    const refusal = await check({ model: 'df2', local: twoOnDf2, targetId: 'idle-chat' });
    expect(refusal).toBe(refusalText);
  });

  it('counts a chat that pins no model on its window active model', async () => {
    const unpinned = chatsOn([
      { id: 'cccccccc', title: 'Fresh chat', activeModel: null },
      { id: 'dddddddd', title: 'Another fresh chat', activeModel: null },
    ]);
    expect(await check({ model: 'df2', local: unpinned })).toBeTypeOf('string');
  });

  it('does not count a chat parked on a question, which has no model demand', async () => {
    const parked = {
      conversations: [
        { id: 'cccccccc', title: 'Parked on ask_user', activeModel: 'df2' },
        { id: 'dddddddd', title: 'Also parked', activeModel: 'df2' },
      ],
      modelDemandConversationIds: ['cccccccc'],
      streamingConversationIds: ['cccccccc', 'dddddddd'],
    };
    expect(await check({ model: 'df2', local: parked })).toBeUndefined();
  });

  it('takes the capacity from the live server when it answers, not from n_parallel', async () => {
    // `coder3060` says `n_parallel: 1`, but the engine answers 3 serving slots,
    // so two chats on it are room, not a refusal.
    const onCoder = chatsOn([
      { id: 'cccccccc', title: 'Lane 1', activeModel: 'coder3060' },
      { id: 'dddddddd', title: 'Lane 2', activeModel: 'coder3060' },
    ]);
    const live = async (): Promise<SharedModelSlots | undefined> => ({ capacity: 3, inFlight: 2 });
    expect(await check({ model: 'coder3060', local: onCoder, readSlots: live })).toBeUndefined();
  });

  it('refuses below n_parallel when the live server serves less', async () => {
    // `df2` says `n_parallel: 2`; a server that answers 1 slot is refused at 1.
    const one = chatsOn([{ id: 'cccccccc', title: 'Lane 1', activeModel: 'df2' }]);
    const live = async (): Promise<SharedModelSlots | undefined> => ({ capacity: 1, inFlight: 1 });
    expect(await check({ model: 'df2', local: one, readSlots: live })).toBe(
      `The model server for df2 (${DF2_ORIGIN}) is already running 1 chats, ` +
        'as many as it serves at once (1): "Lane 1" (cccccccc). ' +
        'Nothing was opened or queued; send again when one of them finishes.',
    );
  });

  it('counts what the port says it is serving, even with no Forge chat to name', async () => {
    const live = async (): Promise<SharedModelSlots | undefined> => ({ capacity: 2, inFlight: 2 });
    expect(await check({ model: 'df2', local: twoOnDf2, readSlots: live })).toContain(
      'is already running 2 chats',
    );
    const none = chatsOn([]);
    expect(await check({ model: 'df2', local: none, readSlots: live })).toBe(
      `The model server for df2 (${DF2_ORIGIN}) is already running 2 chats, ` +
        'as many as it serves at once (2). ' +
        'Nothing was opened or queued; send again when one of them finishes.',
    );
  });

  it('names a peer window chat with the folder it lives in', async () => {
    const peers = {
      peers: [
        {
          workspace: 'N:/vs code apps/Forge-agy/',
          chats: [
            {
              id: 'bbbbbbbb-2222-4222-8222-222222222222',
              title: 'Lane 1',
              running: true,
              closed: false,
              modelDemand: true,
              model: 'df2',
            },
          ],
        },
      ],
      unreachable: [],
    };
    const discover = vi.fn(async () => peers);
    const local = chatsOn([{ id: 'aaaaaaaa', title: 'Bug hunt', activeModel: 'df2' }]);
    expect(
      await check({
        model: 'df2',
        local,
        peerContext: {} as PeerContext,
        discover: discover as unknown as typeof discoverPeers,
      }),
    ).toBe(
      `The model server for df2 (${DF2_ORIGIN}) is already running 2 chats, ` +
        'as many as it serves at once (2): ' +
        '"Bug hunt" (aaaaaaaa), "Lane 1" (bbbbbbbb) in Forge-agy. ' +
        'Nothing was opened or queued; send again when one of them finishes.',
    );
  });

  it('falls back to n_parallel when the status read blows up', async () => {
    const broken = async (): Promise<SharedModelSlots | undefined> => {
      throw new Error('status read blew up');
    };
    expect(await check({ model: 'df2', local: twoOnDf2, readSlots: broken })).toBe(refusalText);
  });

  it('refuses nothing when the capacity cannot be read at all', async () => {
    // No `llama_server.n_parallel`, and the entry sets no `n_parallel`: neither
    // the live read nor the config can say how many chats the server serves, and
    // a pre-flight that cannot ask must not refuse on a guess.
    const unreadable = {
      active_model: 'plain',
      models: [{ name: 'plain', provider: 'openai-compatible', endpoint: 'http://127.0.0.1:8095' }],
    } as unknown as ForgeConfig;
    const plain = chatsOn([
      { id: 'cccccccc', title: 'Lane 1', activeModel: 'plain' },
      { id: 'dddddddd', title: 'Lane 2', activeModel: 'plain' },
    ]);
    expect(
      await check({ config: unreadable, model: 'plain', local: plain, readSlots: COLD }),
    ).toBeUndefined();
  });
});

describe('collectRunningChats', () => {
  const local = {
    conversations: [
      { id: 'local-run', title: 'Local lane', activeModel: 'df2' },
      { id: 'local-idle', title: 'Idle', activeModel: 'df2' },
    ],
    modelDemandConversationIds: ['local-run'],
    streamingConversationIds: ['local-run'],
  };

  it('counts only this window when there is no peer context', async () => {
    const discover = vi.fn();
    const running = await collectRunningChats({
      local,
      peerContext: undefined,
      discover: discover as unknown as typeof discoverPeers,
    });
    expect(running).toEqual([{ id: 'local-run', title: 'Local lane', model: 'df2' }]);
    expect(discover).not.toHaveBeenCalled();
  });

  it("adds a peer window's running chats with their folder, skipping idle and closed ones", async () => {
    const discover = vi.fn(async () => ({
      peers: [
        {
          workspace: 'N:/vs code apps/Forge-agy/',
          chats: [
            {
              id: 'peer-run',
              title: 'Peer lane',
              running: true,
              closed: false,
              modelDemand: true,
              model: 'df2',
            },
            {
              id: 'peer-parked',
              title: 'Peer waiting on a person',
              running: true,
              closed: false,
              // A turn suspended on `ask_user` still reads as running, but it
              // holds no server: charging it made an idle engine refuse with
              // "send again when one of them finishes" (BL-074).
              modelDemand: false,
              model: 'df2',
            },
            {
              id: 'peer-idle',
              title: 'Peer idle',
              running: false,
              closed: false,
              modelDemand: true,
            },
            {
              id: 'peer-closed',
              title: 'Peer closed',
              running: true,
              closed: true,
              modelDemand: true,
            },
            {
              id: 'local-run',
              title: 'Local lane',
              running: true,
              closed: false,
              modelDemand: true,
            },
          ],
        },
      ],
      unreachable: [],
    }));
    const running = await collectRunningChats({
      local,
      peerContext: {} as PeerContext,
      discover: discover as unknown as typeof discoverPeers,
    });
    expect(running).toEqual([
      { id: 'local-run', title: 'Local lane', model: 'df2' },
      { id: 'peer-run', title: 'Peer lane', model: 'df2', folder: 'Forge-agy' },
    ]);
    // Counting asks for same-folder peers, which the chat-list tool drops: a
    // chat the other window on this folder holds between model calls is in
    // neither window's own demand list (BL-075).
    expect(discover).toHaveBeenCalledWith(expect.anything(), undefined, {
      includeSameWorkspacePeers: true,
    });
  });

  it('counts a chat the other window on this folder is holding, once per record', async () => {
    const discover = vi.fn(async () => ({
      peers: [
        {
          workspace: 'N:/vs code apps/Forge',
          chats: [
            {
              id: 'peer-tool-run',
              title: 'Peer between calls',
              running: true,
              closed: false,
              modelDemand: true,
              model: 'df2',
            },
            // The same chat record both windows share: charged once, not twice.
            {
              id: 'local-run',
              title: 'Local lane',
              running: true,
              closed: false,
              modelDemand: true,
              model: 'df2',
            },
          ],
        },
      ],
      unreachable: [],
    }));
    const running = await collectRunningChats({
      local,
      peerContext: { workspaceRoot: 'N:/vs code apps/Forge' } as PeerContext,
      discover: discover as unknown as typeof discoverPeers,
    });
    expect(running).toEqual([
      { id: 'local-run', title: 'Local lane', model: 'df2' },
      { id: 'peer-tool-run', title: 'Peer between calls', model: 'df2', folder: 'Forge' },
    ]);
  });

  it('reports a chat that pins nothing on its window default model', async () => {
    const running = await collectRunningChats({
      local: {
        conversations: [{ id: 'unpinned', title: 'Fresh chat', activeModel: null }],
        modelDemandConversationIds: ['unpinned'],
        streamingConversationIds: ['unpinned'],
      },
      defaultModel: 'df2',
      peerContext: undefined,
      discover: noPeers as unknown as typeof discoverPeers,
    });
    expect(running).toEqual([{ id: 'unpinned', title: 'Fresh chat', model: 'df2' }]);
  });
});

describe('modelServerKey', () => {
  const resolve = configModelResolver(config);

  it('groups two entries by their engine origin', () => {
    expect(modelServerKey(resolve, 'df2')).toBe(DF2_ORIGIN);
    expect(modelServerKey(resolve, 'df2-alias')).toBe(DF2_ORIGIN);
    expect(modelServerKey(resolve, 'coder3060')).toBe('http://127.0.0.1:8094');
  });

  it('falls back to the base name when a model names no endpoint', () => {
    const local = {
      active_model: 'plain',
      llama_server: {},
      models: [{ name: 'plain', profiles: ['main'], spawn: { n_parallel: 2 } }],
      profiles: { main: {} },
    } as unknown as ForgeConfig;
    const resolvePlain = configModelResolver(local);
    expect(modelServerKey(resolvePlain, 'plain@main')).toBe('plain');
    expect(modelServerKey(resolvePlain, 'nope')).toBeUndefined();
  });
});

describe('modelDemandOnSameServer', () => {
  const resolve = configModelResolver(config);
  const conversations = [
    { id: 'df2-chat', activeModel: 'df2' },
    { id: 'coder-chat', activeModel: 'coder3060' },
    { id: 'unknown-chat', activeModel: 'not-configured' },
  ];
  const ids = ['df2-chat', 'coder-chat', 'unknown-chat'];

  it('keeps only the chats on the model server the job wants', () => {
    expect(
      modelDemandOnSameServer({ resolveModel: resolve, conversations, ids, model: 'coder3060' }),
    ).toEqual(['coder-chat', 'unknown-chat']);
    expect(
      modelDemandOnSameServer({ resolveModel: resolve, conversations, ids, model: 'df2' }),
    ).toEqual(['df2-chat', 'unknown-chat']);
  });

  it('keeps a chat whose server cannot be named', () => {
    expect(
      modelDemandOnSameServer({
        resolveModel: resolve,
        conversations: [{ id: 'unpinned', activeModel: null }],
        ids: ['unpinned'],
        model: 'df2',
      }),
    ).toEqual(['unpinned']);
  });

  it('counts a chat that pins nothing against its window default model', () => {
    expect(
      modelDemandOnSameServer({
        resolveModel: resolve,
        conversations: [{ id: 'unpinned', activeModel: null }],
        ids: ['unpinned'],
        model: 'df2',
        defaultModel: 'coder3060',
      }),
    ).toEqual([]);
  });

  it('keeps every chat when the job model names no server at all', () => {
    expect(
      modelDemandOnSameServer({ resolveModel: resolve, conversations, ids, model: 'nope' }),
    ).toEqual(ids);
  });
});

export type { RunningChat };
