/**
 * The relay half of a refresh (`desktopRefreshRelay.ts`), pinned against
 * docs/plans/2026-12-17-laptop-skill-and-relay-refresh.md phase A: rules 1-5 and
 * criteria 1, 2, 3, 4, 6c, 6d, 6e and 6g. No file, no fetch, no vscode — the
 * sync is a pure function of the config, the relay read and the taken names.
 *
 * What is pinned here is above all what the sync leaves ALONE: an entry that is
 * not the relay's, a group on another host, a plural `groups` reference, an empty
 * answer, a failed answer. The merge into the whole plan is pinned in
 * `DesktopRefreshPlan.test.ts`, and the service's relay read in
 * `DesktopRefreshService.test.ts`.
 */
import { describe, it, expect } from 'vitest';
import type { ForgeConfig } from '../../src/config/types';
import { planRelaySync, type RelaySyncRead } from '../../src/vscode/desktopRefreshRelay';

const RELAY_URL = 'http://100.64.0.10:8797';

/** The relay answer, as the probe returns it: `{ id, kind }` rows. */
function relayAnswer(rows: Array<{ id: string; kind?: string }>): RelaySyncRead {
  return { url: RELAY_URL, rows: rows.map((row) => ({ id: row.id, kind: row.kind ?? 'openai' })) };
}

/** A laptop with one owned entry in each relay group, both groups pointing at
 *  the answered relay. */
function syncConfig(overrides: Partial<ForgeConfig> = {}): ForgeConfig {
  return {
    models: [
      { name: 'grok-code-fast', group: 'desktop-relay' },
      { name: 'llama-cloud', group: 'ollama-cloud' },
    ],
    groups: {
      'desktop-relay': { provider: 'openai-compatible', endpoint: RELAY_URL },
      'ollama-cloud': { provider: 'ollama', endpoint: RELAY_URL },
    },
    llama_server: {},
    ...overrides,
  } as ForgeConfig;
}

/** What the plan hands the sync when nothing else added: every config entry name. */
function takenOf(config: ForgeConfig): Set<string> {
  return new Set(config.models.map((model) => model.name));
}

describe('planRelaySync', () => {
  it('removes what the relay dropped and adds what it gained, each in the group its kind picks', () => {
    const config = syncConfig();
    const out = planRelaySync(
      config,
      relayAnswer([
        { id: 'grok-code-fast', kind: 'openai' },
        { id: 'mistral-large', kind: 'ollama' },
      ]),
      takenOf(config),
    );
    // `grok-code-fast` stays where it is; `llama-cloud` is gone from the list and
    // goes; the new `mistral-large` is an `ollama` row, so it lands in
    // `ollama-cloud` — which the addition keeps alive.
    expect(out.remove).toEqual(['llama-cloud']);
    expect(out.entries).toEqual([{ name: 'mistral-large', group: 'ollama-cloud' }]);
    expect(out.groups).toEqual({});
    expect(out.removeGroups).toEqual([]);
    expect(out.notes).toEqual([]);
  });

  it('a relay that did not answer changes nothing and names the reason, exactly once', () => {
    const config = syncConfig();
    const taken = takenOf(config);
    const http = planRelaySync(
      config,
      { failure: `${RELAY_URL}/v1/models answered HTTP 500: boom` },
      taken,
    );
    expect(http.remove).toEqual([]);
    expect(http.entries).toEqual([]);
    expect(http.groups).toEqual({});
    expect(http.removeGroups).toEqual([]);
    expect(http.notes).toEqual([
      `The desktop cloud relay did not answer (${RELAY_URL}/v1/models answered HTTP 500: boom); cloud models were left as they are.`,
    ]);
    const malformed = planRelaySync(
      config,
      {
        failure: `${RELAY_URL}/v1/models answered 200 without a "data" list: not a Forge cloud relay`,
      },
      taken,
    );
    expect(malformed.remove).toEqual([]);
    expect(malformed.entries).toEqual([]);
    expect(malformed.notes).toHaveLength(1);
    expect(malformed.notes[0]).toContain('without a "data" list');
  });

  it('an empty relay list removes nothing, says so, and empties no group', () => {
    const config = syncConfig();
    const out = planRelaySync(config, relayAnswer([]), takenOf(config));
    expect(out.remove).toEqual([]);
    expect(out.entries).toEqual([]);
    expect(out.removeGroups).toEqual([]);
    expect(out.notes).toEqual([
      'The desktop cloud relay lists no models; cloud entries were left as they are.',
    ]);
    // An empty answer is more likely a desktop misconfiguration than an intent to
    // delete every cloud model: even a relay group with no entries in it stays.
    const lonely = syncConfig({
      models: [{ name: 'grok-code-fast', group: 'desktop-relay' }],
    });
    const lonelyOut = planRelaySync(lonely, relayAnswer([]), takenOf(lonely));
    expect(lonelyOut.removeGroups).toEqual([]);
  });

  it('an entry in a relay group on another host is never removed', () => {
    const config = syncConfig({
      groups: {
        'desktop-relay': { provider: 'openai-compatible', endpoint: 'http://100.64.0.9:8797' },
        'ollama-cloud': { provider: 'ollama', endpoint: RELAY_URL },
      },
    });
    const out = planRelaySync(
      config,
      relayAnswer([
        { id: 'llama-cloud', kind: 'ollama' },
        { id: 'mistral-large', kind: 'openai' },
      ]),
      takenOf(config),
    );
    // `grok-code-fast` names `desktop-relay`, which points at ANOTHER host: it is
    // not the relay's entry, so the sync cannot remove it even though the relay
    // does not list it. The note names the group instead of staying silent.
    expect(out.remove).toEqual([]);
    expect(out.entries).toEqual([{ name: 'mistral-large', group: 'desktop-relay' }]);
    expect(out.removeGroups).toEqual([]);
    expect(out.notes).toEqual([
      `The "desktop-relay" group does not point at the relay that answered (${RELAY_URL}), so its cloud models were left as they are.`,
    ]);
  });

  it('an entry with its own endpoint or provider of its own is never removed', () => {
    const config = syncConfig({
      models: [
        { name: 'grok-code-fast', group: 'desktop-relay', endpoint: 'http://100.64.0.10:8799' },
        { name: 'llama-cloud', group: 'ollama-cloud', provider: 'ollama' },
      ],
    });
    const out = planRelaySync(
      config,
      relayAnswer([{ id: 'mistral-large', kind: 'ollama' }]),
      takenOf(config),
    );
    // Rule 1's third bullet: neither entry is bare `{ name, group }`, so neither
    // is the relay's — the owner gave them their own routing.
    expect(out.remove).toEqual([]);
    expect(out.entries).toEqual([{ name: 'mistral-large', group: 'ollama-cloud' }]);
    expect(out.removeGroups).toEqual([]);
  });

  it('removes a relay group left with zero entries and keeps one that still has an entry', () => {
    const config = syncConfig();
    const out = planRelaySync(
      config,
      relayAnswer([
        { id: 'grok-code-fast', kind: 'openai' },
        { id: 'mistral-large', kind: 'openai' },
      ]),
      takenOf(config),
    );
    // `llama-cloud` leaves and nothing lands in `ollama-cloud`, so that group goes
    // with it; `desktop-relay` keeps `grok-code-fast` and the addition, and stays.
    expect(out.remove).toEqual(['llama-cloud']);
    expect(out.entries).toEqual([{ name: 'mistral-large', group: 'desktop-relay' }]);
    expect(out.removeGroups).toEqual(['ollama-cloud']);
    expect(out.notes).toEqual([]);
  });

  it('never removes any group that is not a relay group', () => {
    const config = syncConfig({
      groups: {
        'desktop-relay': { provider: 'openai-compatible', endpoint: RELAY_URL },
        'ollama-cloud': { provider: 'ollama', endpoint: RELAY_URL },
        work: { provider: 'openai-compatible', endpoint: 'http://100.64.0.20:1234' },
      },
    });
    const out = planRelaySync(
      config,
      relayAnswer([{ id: 'grok-code-fast', kind: 'openai' }]),
      takenOf(config),
    );
    expect(out.remove).toEqual(['llama-cloud']);
    expect(out.removeGroups).toEqual(['ollama-cloud']);
    // `work` has no entry naming it and matches no relay: no other group is removed.
  });

  it('a relay group on another host is not removed even when no entry names it', () => {
    const config = syncConfig({
      models: [{ name: 'llama-cloud', group: 'ollama-cloud' }],
      groups: {
        'desktop-relay': { provider: 'openai-compatible', endpoint: 'http://100.64.0.9:8797' },
        'ollama-cloud': { provider: 'ollama', endpoint: RELAY_URL },
      },
    });
    const out = planRelaySync(
      config,
      relayAnswer([{ id: 'mistral-large', kind: 'ollama' }]),
      takenOf(config),
    );
    expect(out.remove).toEqual(['llama-cloud']);
    expect(out.entries).toEqual([{ name: 'mistral-large', group: 'ollama-cloud' }]);
    // The other-host group has nothing in it, but it is not this relay's group.
    expect(out.removeGroups).toEqual([]);
  });

  it('never removes an entry named through a plural groups list, and a group that list names survives', () => {
    const config = syncConfig({
      models: [
        { name: 'multi-cloud', groups: ['desktop-relay', 'ollama-cloud'] },
        { name: 'llama-cloud', group: 'ollama-cloud' },
      ],
    });
    const out = planRelaySync(
      config,
      relayAnswer([{ id: 'mistral-large', kind: 'openai' }]),
      takenOf(config),
    );
    // `multi-cloud` opts in through the plural list: never owned, never removed.
    // And because it still names `ollama-cloud` in that list, the group survives
    // `llama-cloud`'s removal.
    expect(out.remove).toEqual(['llama-cloud']);
    expect(out.entries).toEqual([{ name: 'mistral-large', group: 'desktop-relay' }]);
    expect(out.removeGroups).toEqual([]);
  });

  it('owns a relay group endpoint written with /v1 and not one written with another path', () => {
    const v1Config = syncConfig({
      groups: {
        'desktop-relay': { provider: 'openai-compatible', endpoint: `${RELAY_URL}/v1` },
        'ollama-cloud': { provider: 'ollama', endpoint: RELAY_URL },
      },
    });
    const v1 = planRelaySync(
      v1Config,
      relayAnswer([{ id: 'mistral-large', kind: 'openai' }]),
      takenOf(v1Config),
    );
    // The hand-written `/v1` is the same relay: both entries are owned and go.
    expect(v1.remove).toEqual(['grok-code-fast', 'llama-cloud']);
    expect(v1.entries).toEqual([{ name: 'mistral-large', group: 'desktop-relay' }]);
    expect(v1.notes).toEqual([]);

    const otherConfig = syncConfig({
      groups: {
        'desktop-relay': { provider: 'openai-compatible', endpoint: `${RELAY_URL}/other` },
        'ollama-cloud': { provider: 'ollama', endpoint: RELAY_URL },
      },
    });
    const other = planRelaySync(
      otherConfig,
      relayAnswer([{ id: 'grok-code-fast', kind: 'openai' }]),
      takenOf(otherConfig),
    );
    // `/other` is not the relay: `grok-code-fast` is not owned and stays, and the
    // note names the group.
    expect(other.remove).toEqual(['llama-cloud']);
    expect(other.entries).toEqual([]);
    expect(other.removeGroups).toEqual(['ollama-cloud']);
    expect(other.notes).toEqual([
      `The "desktop-relay" group does not point at the relay that answered (${RELAY_URL}), so its cloud models were left as they are.`,
    ]);
  });

  it('never adds a taken name twice: a starter addition or a config entry is skipped', () => {
    const config = syncConfig();
    const taken = new Set([...takenOf(config), 'mistral-large']);
    const out = planRelaySync(
      config,
      relayAnswer([
        { id: 'mistral-large', kind: 'openai' },
        { id: 'grok-code-fast', kind: 'openai' },
        { id: 'llama-cloud', kind: 'ollama' },
      ]),
      taken,
    );
    // `mistral-large` is a name the starter part of the plan already adds: taken,
    // skipped — never a duplicate-name refusal. Both owned entries are listed with
    // their matching kinds: kept, not re-added. (A removed name coming back in
    // the right group is pinned by the kind-flip test below.)
    expect(out.remove).toEqual([]);
    expect(out.entries).toEqual([]);
    expect(out.removeGroups).toEqual([]);
    expect(out.notes).toEqual([]);
  });

  it('moves a kind-flipped entry out of its group and back in the right one', () => {
    const config = syncConfig();
    const out = planRelaySync(
      config,
      relayAnswer([
        { id: 'grok-code-fast', kind: 'ollama' },
        { id: 'llama-cloud', kind: 'openai' },
      ]),
      takenOf(config),
    );
    // Both are owned and listed, but each row's kind now contradicts its group:
    // both are removed and re-added bare, in the group their kind picks (6g's
    // move, in both directions). The groups they leave still hold the other entry.
    expect(out.remove).toEqual(['grok-code-fast', 'llama-cloud']);
    expect(out.entries).toEqual([
      { name: 'grok-code-fast', group: 'ollama-cloud' },
      { name: 'llama-cloud', group: 'desktop-relay' },
    ]);
    expect(out.groups).toEqual({});
    expect(out.removeGroups).toEqual([]);
  });

  it('removes an owned entry that carries sampling and a key secret when the relay drops it', () => {
    const config = syncConfig({
      models: [
        {
          name: 'grok-code-fast',
          group: 'desktop-relay',
          sampling: { temperature: 0.7 },
          api_key_secret: 'OPENROUTER_KEY',
        },
        { name: 'llama-cloud', group: 'ollama-cloud' },
      ],
    });
    const out = planRelaySync(
      config,
      relayAnswer([{ id: 'llama-cloud', kind: 'ollama' }]),
      takenOf(config),
    );
    // Finding 3: the extra fields do not disown the entry — the relay no longer
    // serving the name makes it dead anyway, and the removal is named in the plan.
    expect(out.remove).toEqual(['grok-code-fast']);
    expect(out.entries).toEqual([]);
    expect(out.removeGroups).toEqual(['desktop-relay']);
    expect(out.notes).toEqual([]);
  });

  it('creates the group shape only for a group the config does not have', () => {
    const config = syncConfig({
      models: [{ name: 'grok-code-fast', group: 'desktop-relay' }],
      groups: { 'desktop-relay': { provider: 'openai-compatible', endpoint: RELAY_URL } },
    });
    const out = planRelaySync(
      config,
      relayAnswer([
        { id: 'grok-code-fast', kind: 'openai' },
        { id: 'mistral-large', kind: 'ollama' },
      ]),
      takenOf(config),
    );
    expect(out.remove).toEqual([]);
    expect(out.entries).toEqual([{ name: 'mistral-large', group: 'ollama-cloud' }]);
    // The `ollama-cloud` shape Connect would write, and only because the config
    // does not have it: an existing group is never rewritten.
    expect(out.groups).toEqual({
      'ollama-cloud': {
        provider: 'ollama',
        endpoint: RELAY_URL,
        think: true,
        reasoning_effort: 'medium',
      },
    });
    expect(out.removeGroups).toEqual([]);
  });
});
