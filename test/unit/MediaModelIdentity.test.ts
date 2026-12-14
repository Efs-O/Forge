/**
 * The server identity both sides of the never-unload match read.
 *
 * The loaded side (`src/vscode/mediaLifecycle.ts`) describes what is on a card;
 * `mediaToolDeps.ts` builds the calling conversation's own reference. Both call
 * `modelIdentity`, so what one side can see the other can see. These tests pin the
 * two ways a value reaches an entry without being typed on it — from a model group
 * (`endpoint`) and from the engine fold deleting the pointer it came from
 * (`engine`) — because a one-sided read is how the chat's own server gets unloaded
 * mid-turn anyway.
 */
import { describe, expect, it } from 'vitest';
import type { ForgeConfig } from '../../src/config/types';
import { modelIdentity, ownModelWantsCards } from '../../src/tools/media/mediaModelIdentity';

const config = {
  engines: {
    'strata-multi': {
      start_command: 'python server.py --port 8091',
      gpus: [0, 1],
    },
  },
  groups: {
    strata: { endpoint: 'http://127.0.0.1:8091' },
  },
  models: [
    { name: 'chat', engine: 'strata-multi', groups: ['strata'] },
    // A second entry, its own name, no endpoint of its own: same engine, same
    // group, so the same server.
    { name: 'chat-alias', engine: 'strata-multi', groups: ['strata'] },
    { name: 'plain', endpoint: 'http://127.0.0.1:8070' },
  ],
} as unknown as ForgeConfig;

describe('modelIdentity', () => {
  it('sees an endpoint that arrives from a group', () => {
    // Review pass 2, item 3 (2026-12-14): the own-model reference used to read the
    // RAW entry while the loaded side folded groups, so a group-supplied endpoint
    // appeared only on the loaded entry, the match missed, and the chat's own
    // server was unloaded anyway.
    expect(modelIdentity(config, 'chat')).toEqual({
      engine: 'strata-multi',
      endpoint: 'http://127.0.0.1:8091',
    });
    // Same server, different entry name: the identity the matcher needs.
    expect(modelIdentity(config, 'chat-alias')).toEqual({
      engine: 'strata-multi',
      endpoint: 'http://127.0.0.1:8091',
    });
  });

  it('keeps the engine pointer the resolver deletes from the flat shape', () => {
    // `mergeGroupsIntoModel`'s engine fold removes `engine` on purpose, so reading
    // it off the merged shape would answer undefined for every model that names an
    // engine — the second signal would never have existed.
    expect(modelIdentity(config, 'plain')).toEqual({ endpoint: 'http://127.0.0.1:8070' });
    expect(modelIdentity(config, 'chat').engine).toBe('strata-multi');
  });

  it('falls back to the entry a profile suffix was built from', () => {
    expect(modelIdentity(config, 'chat@long')).toEqual({
      engine: 'strata-multi',
      endpoint: 'http://127.0.0.1:8091',
    });
  });

  it('answers nothing for a name no entry carries, rather than guessing', () => {
    expect(modelIdentity(config, 'not-configured')).toEqual({});
  });
});

/**
 * `ownModelWantsCards` is the foreground/background switch for a media render, so
 * its three answers are the whole contract: a name the config does not carry is a
 * cloud model and never competes; an entry that never named cards may want any of
 * them; an entry that named them competes only where they overlap.
 */
describe('ownModelWantsCards', () => {
  it('says yes for the cards the engine names, and no for the rest', () => {
    expect(ownModelWantsCards(config, 'chat', [1])).toBe(true);
    expect(ownModelWantsCards(config, 'chat', [2, 3])).toBe(false);
    expect(ownModelWantsCards(config, 'chat@long', [0])).toBe(true);
  });

  it('says yes for an entry that names no cards, because it may want any of them', () => {
    // The same fail-closed rule `gpusOverlap` applies to every other GPU decision.
    const cardless = {
      engines: {},
      groups: {},
      models: [{ name: 'cardless', endpoint: 'http://127.0.0.1:8080' }],
    } as unknown as ForgeConfig;
    expect(ownModelWantsCards(cardless, 'cardless', [7])).toBe(true);
  });

  it('says no for a name no entry carries: a cloud model has no cards to compete for', () => {
    expect(ownModelWantsCards(config, 'gpt-remote', [0, 1, 2])).toBe(false);
  });
});
