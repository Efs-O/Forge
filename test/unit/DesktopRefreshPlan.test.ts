/**
 * The pure half of `Forge: Refresh desktop models`
 * (docs/plans/DESKTOP_MODEL_REFRESH_PLAN.md, acceptance criteria 1-4 and the
 * review's amendment list, plus the relay sync of
 * docs/plans/2026-12-17-laptop-skill-and-relay-refresh.md phase A).
 *
 * No file, no fetch, no vscode: every rule the plan mandates is decided here, so
 * each one is assertible without a laptop. The fixture is the plan's own — five
 * dead desktop entries, two live ones and three cloud ones — because the single
 * most dangerous thing a refresh can do is treat an entry that is not its own as
 * fair game.
 */
import { describe, it, expect } from 'vitest';
import type { ForgeConfig, ModelConfig } from '../../src/config/types';
import {
  normalizeAddress,
  type ConnectTargets,
  type DesktopModelRow,
} from '../../src/vscode/desktopConnectPlan';
import {
  belongsToStarter,
  describeRefreshChanges,
  planRefresh,
  refreshGuard,
  refreshHasChanges,
  type RefreshPlan,
} from '../../src/vscode/desktopRefreshPlan';

/** The address that answered, and a second desktop this laptop also dials. */
const STARTER = 'http://100.64.0.10:8798';
const OTHER_STARTER = 'http://100.64.0.20:8798';

const TARGETS: ConnectTargets = {
  starters: [STARTER],
  sharedPort: 8798,
  relay: null,
  relayFailure: null,
};

/** One laptop entry that comes from `STARTER`: the pass-through shape every
 *  desktop entry has, with the routing the refresh must never touch. */
function desktopModel(
  name: string,
  remoteModel: string,
  extra: Partial<ModelConfig> = {},
): ModelConfig {
  return {
    name,
    provider: 'openai-compatible',
    endpoint: `${STARTER}/${remoteModel}`,
    remote_start: { starter: [STARTER], model: remoteModel },
    ...extra,
  };
}

/** A laptop config in the shape a real one has: the five dead desktop entries,
 *  two live ones, three entries that are not the desktop's at all, and one
 *  belonging to a DIFFERENT desktop. */
function laptopConfig(overrides: Partial<ForgeConfig> = {}): ForgeConfig {
  const models: ModelConfig[] = [
    desktopModel('dead-1', 'gone-1'),
    desktopModel('dead-2', 'gone-2'),
    desktopModel('dead-3', 'gone-3'),
    desktopModel('dead-4', 'gone-4'),
    desktopModel('dead-5', 'gone-5'),
    desktopModel('strata-iq3s', 'strata-iq3s', {
      num_ctx: 32768,
      capabilities: ['tool-call'],
      // Tuned by hand: a refresh must never rewrite it, and the write test is
      // where that byte-identity is proven.
      sampling: { temperature: 0.3, preserve_thinking: true },
    }),
    // A renamed laptop entry: the laptop calls it `hy3-renamed`, the desktop
    // calls the same server `hy3`. Identity is the latter.
    desktopModel('hy3-renamed', 'hy3', {
      num_ctx: 131072,
      capabilities: ['tool-call'],
      model: 'hy3-iq4',
    }),
    { name: 'grok-code-fast', group: 'desktop-relay' },
    { name: 'gemma-local', provider: 'ollama', endpoint: 'http://127.0.0.1:11434' },
    { name: 'claude-code', provider: 'cli', cli: 'claude' },
    desktopModel('studio-model', 'studio-model', {}),
  ];
  models[10] = {
    ...models[10]!,
    endpoint: `${OTHER_STARTER}/studio-model`,
    remote_start: { starter: [OTHER_STARTER], model: 'studio-model' },
  };
  return {
    models,
    active_model: 'strata-iq3s',
    llama_server: {},
    ...overrides,
  } as ForgeConfig;
}

/** What the desktop answers now: two models it kept, one it added, and one it
 *  refuses to serve. The five `gone-*` names are absent — that is what makes
 *  those entries dead. */
function desktopRows(): DesktopModelRow[] {
  return [
    {
      name: 'strata-iq3s',
      display_name: 'Qwen Flash-Next (desktop)',
      remote: true,
      context: 262144,
      capabilities: ['tool-call', 'long-context'],
      model: 'qwen3.8-flash-next-abliterated-iq3_s',
      token_count: 'count_tokens',
      reasoning_effort: 'xhigh',
    },
    {
      name: 'hy3',
      remote: true,
      context: 131072,
      capabilities: ['tool-call', 'vision'],
      model: 'hy3-iq4',
    },
    { name: 'maya-m2', remote: true, context: 131072, capabilities: ['tool-call'] },
    { name: 'ollama-only', remote: false, reason: 'ollama_not_shared' },
  ];
}

function planFor(
  rows: DesktopModelRow[] = desktopRows(),
  config: ForgeConfig = laptopConfig(),
  targets: ConnectTargets = TARGETS,
): RefreshPlan {
  return planRefresh(config, STARTER, rows, targets);
}

describe('planRefresh', () => {
  it('removes the five dead entries, updates the two live ones and adds the new one', () => {
    const plan = planFor();
    expect(plan.refuse).toBeNull();
    expect(plan.remove).toEqual(['dead-1', 'dead-2', 'dead-3', 'dead-4', 'dead-5']);
    expect(Object.keys(plan.update).sort()).toEqual(['hy3-renamed', 'strata-iq3s']);
    expect(plan.add.entries.map((entry) => entry.name)).toEqual(['maya-m2']);
    expect(refreshHasChanges(plan)).toBe(true);
  });

  it("leaves every entry that is not this desktop's out of the plan entirely", () => {
    const plan = planFor();
    // Cloud, Ollama, CLI and the OTHER desktop's entry: never read, never written.
    const untouched = ['grok-code-fast', 'gemma-local', 'claude-code', 'studio-model'];
    for (const name of untouched) {
      expect(plan.remove).not.toContain(name);
      expect(plan.update[name]).toBeUndefined();
      expect(plan.add.entries.map((entry) => entry.name)).not.toContain(name);
    }
    // The other desktop is not reported as "already there" either: a refresh says
    // nothing about machines it did not talk to.
    expect(plan.add.alreadyThere).toEqual([]);
  });

  it('writes only the six desktop-owned fields, and never the routing or sampling', () => {
    const plan = planFor();
    const change = plan.update['strata-iq3s']!;
    expect(Object.keys(change.set).sort()).toEqual([
      'capabilities',
      'display_name',
      'model',
      'num_ctx',
      'reasoning_effort',
      'token_count',
    ]);
    expect(change.delete).toEqual([]);
    expect(change.set.num_ctx).toBe(262144);
    expect(change.set.capabilities).toEqual(['tool-call', 'long-context']);
    expect(change.set.display_name).toBe('Qwen Flash-Next (desktop)');
    // `endpoint`, `remote_start`, `sampling` and `provider` are the laptop's.
    for (const field of ['endpoint', 'remote_start', 'sampling', 'provider']) {
      expect((change.set as Record<string, unknown>)[field]).toBeUndefined();
      expect(change.delete).not.toContain(field);
    }
  });

  it('a laptop that already matches the desktop gets an empty plan', () => {
    // The entries carry every field the desktop reports, so the projection has
    // nothing to write: a laptop in step costs no write and no message.
    const models = [
      desktopModel('strata-iq3s', 'strata-iq3s', {
        display_name: 'Qwen Flash-Next (desktop)',
        num_ctx: 262144,
        capabilities: ['tool-call', 'long-context'],
        model: 'qwen3.8-flash-next-abliterated-iq3_s',
        token_count: 'count_tokens',
        reasoning_effort: 'xhigh',
      }),
      desktopModel('hy3-renamed', 'hy3', {
        num_ctx: 131072,
        capabilities: ['tool-call', 'vision'],
        model: 'hy3-iq4',
      }),
      { name: 'grok-code-fast', group: 'desktop-relay' },
    ];
    const config = { ...laptopConfig(), models, active_model: 'strata-iq3s' } as ForgeConfig;
    const rows = desktopRows().filter((row) => row.name !== 'maya-m2');
    const plan = planRefresh(config, STARTER, rows, TARGETS);
    expect(plan.remove).toEqual([]);
    expect(plan.update).toEqual({});
    expect(plan.add.entries).toEqual([]);
    expect(refreshHasChanges(plan)).toBe(false);
    expect(describeRefreshChanges(plan)).toBe('');
  });

  it('a renamed laptop entry keeps representing its remote model, with no duplicate', () => {
    const plan = planFor();
    // `hy3` is offered by the desktop and represented by `hy3-renamed`: the entry
    // is updated in place and no second entry appears beside it.
    expect(plan.add.entries.map((entry) => entry.name)).not.toContain('hy3');
    expect(plan.update['hy3-renamed']!.set.capabilities).toEqual(['tool-call', 'vision']);
  });

  it('refuses the whole write when a new remote name is already taken by another entry', () => {
    const rows: DesktopModelRow[] = [...desktopRows(), { name: 'gemma-local', remote: true }];
    const plan = planFor(rows);
    expect(plan.refuse).toMatch(/already has an entry called "gemma-local"/);
    // A refusal writes nothing: the additions were never planned, and the caller
    // reads `refuse` rather than the (empty) parts.
    expect(plan.add.entries).toEqual([]);
  });

  it("refuses when the offered name collides with this desktop's own entry under a different identity", () => {
    // The laptop has `hy3` as an entry name pointing at a remote model called
    // `hy3-old`; the desktop now offers `hy3`. Guessing would be wrong either way.
    const config = laptopConfig();
    config.models[6] = {
      ...config.models[6]!,
      name: 'maya-m2',
      remote_start: { starter: [STARTER], model: 'maya-old' },
      endpoint: `${STARTER}/maya-old`,
    };
    const plan = planRefresh(config, STARTER, desktopRows(), TARGETS);
    expect(plan.refuse).toMatch(/points at the desktop model "maya-old"/);
  });

  it('treats an empty or contradictory answer as unreachable, never as "remove everything"', () => {
    expect(planRefresh(laptopConfig(), STARTER, [], TARGETS).refuse).toMatch(/no models at all/);
    const noneRemote = planRefresh(
      laptopConfig(),
      STARTER,
      [{ name: 'ollama-only', remote: false, reason: 'ollama_not_shared' }],
      TARGETS,
    );
    expect(noneRemote.refuse).toMatch(/treated as unreachable/);
    const duplicated = planRefresh(
      laptopConfig(),
      STARTER,
      [
        { name: 'strata-iq3s', remote: true, context: 1 },
        { name: 'strata-iq3s', remote: true, context: 2 },
      ],
      TARGETS,
    );
    expect(duplicated.refuse).toMatch(/listed strata-iq3s more than once/);
    const nameless = planRefresh(
      laptopConfig(),
      STARTER,
      [
        { name: '  ', remote: true },
        { name: 'hy3', remote: true },
      ],
      TARGETS,
    );
    expect(nameless.refuse).toMatch(/have no name/);
  });

  it('deletes every owned field the desktop stopped reporting, and says so', () => {
    const config = laptopConfig();
    config.models[6] = desktopModel('hy3-renamed', 'hy3', {
      display_name: 'Hy3 (laptop note)',
      num_ctx: 131072,
      capabilities: ['tool-call', 'vision'],
      model: 'hy3-iq4',
      token_count: 'count_tokens',
      reasoning_effort: 'high',
    });
    // The desktop now says nothing usable about any of the six.
    const rows = desktopRows().map((row) =>
      row.name === 'hy3' ? { name: 'hy3', remote: true, context: 0, capabilities: [] } : row,
    );
    const plan = planRefresh(config, STARTER, rows, TARGETS);
    expect(Object.keys(plan.update['hy3-renamed']!.set)).toEqual([]);
    expect(plan.update['hy3-renamed']!.delete).toEqual([
      'display_name',
      'num_ctx',
      'capabilities',
      'model',
      'token_count',
      'reasoning_effort',
    ]);
    expect(plan.notes.join(' ')).toMatch(/hy3-renamed.*num_ctx.*removed/);
    expect(plan.notes.join(' ')).toMatch(/token_count.*removed/);
  });

  it('moves active_model off a removed entry to the first desktop entry that stays', () => {
    const config = laptopConfig({ active_model: 'dead-2' });
    const plan = planFor(desktopRows(), config);
    expect(plan.activeModel).toBe('strata-iq3s');
    expect(describeRefreshChanges(plan)).toMatch(/active model moves to "strata-iq3s"/);
  });

  it('moves active_model to the first kept entry of any kind when no desktop entry would remain', () => {
    // Every desktop entry left is removed, and the single model the desktop now
    // offers cannot be written because that desktop reports no shared port: so
    // nothing desktop would remain. The plan's order (kept desktop, then kept of
    // any kind, then first addition, then refuse) lands on step 2 here —
    // `grok-code-fast`, the first kept entry — instead of refusing (review
    // finding 6, round 2 B; acceptance criterion 6b).
    const models = laptopConfig()
      .models.filter((model) => model.name !== 'studio-model')
      .map((model) => ({ ...model }));
    const config = { ...laptopConfig(), models, active_model: 'strata-iq3s' } as ForgeConfig;
    const rows: DesktopModelRow[] = [{ name: 'maya-m2', remote: true, context: 131072 }];
    const plan = planRefresh(config, STARTER, rows, { ...TARGETS, sharedPort: null });
    expect(plan.remove).toContain('strata-iq3s');
    expect(plan.add.entries).toEqual([]);
    expect(plan.refuse).toBeNull();
    expect(plan.activeModel).toBe('grok-code-fast');
  });

  it('refuses rather than guessing when active_model reaches a removed entry through a profile', () => {
    const config = laptopConfig({ active_model: 'dead-2@worker' });
    const plan = planRefresh(config, STARTER, desktopRows(), TARGETS);
    expect(plan.refuse).toMatch(/profile-suffixed/);
    expect(plan.activeModel).toBeUndefined();
  });

  it('refuses when an alias would be left naming a removed entry', () => {
    const config = laptopConfig({ aliases: { fast: 'dead-3' } });
    const plan = planRefresh(config, STARTER, desktopRows(), TARGETS);
    expect(plan.refuse).toMatch(/aliases\.fast \("dead-3"\)/);
  });

  it('leaves jobs.default_model alone and says so, because the writer tolerates a stale name', () => {
    const config = laptopConfig({ jobs: { default_model: 'dead-3' } as never });
    const plan = planFor(desktopRows(), config);
    expect(plan.refuse).toBeNull();
    expect(plan.notes.join(' ')).toMatch(/jobs\.default_model still names "dead-3"/);
  });

  it('carries a guard snapshot of the six semantic fields, copied, not referenced', () => {
    const config = laptopConfig();
    const plan = planFor(desktopRows(), config);
    expect(plan.guard.models).toEqual(config.models);
    expect(plan.guard.active_model).toBe('strata-iq3s');
    // The guard is a snapshot: editing the config object afterwards must not
    // rewrite what the writer is going to re-check.
    config.models[0]!.name = 'mutated-after-planning';
    const guard = refreshGuard(config);
    expect(guard.models).not.toBe(config.models);
    expect((plan.guard.models as ModelConfig[])[0]!.name).toBe('dead-1');
  });
});

describe('belongsToStarter', () => {
  it('matches the same address however it is spelled', () => {
    const model = desktopModel('a', 'a');
    expect(belongsToStarter(model, STARTER)).toBe(true);
    expect(belongsToStarter(model, `${STARTER}/`)).toBe(true);
    expect(belongsToStarter(model, 'http://100.64.0.10:8798')).toBe(true);
    expect(belongsToStarter(model, OTHER_STARTER)).toBe(false);
  });

  it('normalizes a default port and an IPv6 host so two spellings agree', () => {
    expect(normalizeAddress('http://100.64.0.10')).toBe(normalizeAddress('http://100.64.0.10:80'));
    expect(normalizeAddress('http://[fd00::1]:8798/')).toBe(
      normalizeAddress('http://fd00::1:8798'),
    );
  });

  it('says no about an entry with no remote_start at all', () => {
    expect(belongsToStarter({ name: 'grok', group: 'desktop-relay' }, STARTER)).toBe(false);
  });
});

/**
 * The relay sync, through the optional fifth parameter
 * (docs/plans/2026-12-17-laptop-skill-and-relay-refresh.md, phase A, rules 2-6
 * and criteria 1, 2, 5, 6b, 6e). The rules themselves are pinned in
 * `DesktopRefreshRelay.test.ts`; what is pinned here is the MERGE: the removals,
 * additions, groups and notes land in one plan, and the desktop part of that plan
 * is exactly what the 4-argument call gives.
 */
describe('planRefresh with a relay read', () => {
  const RELAY_URL = 'http://100.64.0.10:8797';

  /** A laptop in the sync's world: one live desktop entry, two owned cloud
   *  entries in the two relay groups, one entry that is not the relay's at all,
   *  and the relay groups themselves. */
  function relayConfig(overrides: Partial<ForgeConfig> = {}): ForgeConfig {
    return {
      ...laptopConfig(),
      models: [
        desktopModel('strata-iq3s', 'strata-iq3s', { num_ctx: 32768 }),
        { name: 'grok-code-fast', group: 'desktop-relay' },
        { name: 'llama-cloud', group: 'ollama-cloud' },
        { name: 'gemma-local', provider: 'ollama', endpoint: 'http://127.0.0.1:11434' },
      ],
      groups: {
        'desktop-relay': { provider: 'openai-compatible', endpoint: RELAY_URL },
        'ollama-cloud': { provider: 'ollama', endpoint: RELAY_URL },
      },
      active_model: 'strata-iq3s',
      ...overrides,
    } as ForgeConfig;
  }

  /** The desktop side in step: one live entry, nothing to change. */
  function relayRows(): DesktopModelRow[] {
    return [{ name: 'strata-iq3s', remote: true, context: 32768, capabilities: [] }];
  }

  it('removes what the relay dropped, adds what it gained in the group its kind picks, and the summary names both', () => {
    const plan = planRefresh(relayConfig(), STARTER, relayRows(), TARGETS, {
      url: RELAY_URL,
      rows: [
        { id: 'grok-code-fast', kind: 'openai' },
        { id: 'mistral-large', kind: 'ollama' },
      ],
    });
    expect(plan.refuse).toBeNull();
    // `llama-cloud` is gone from the list; `grok-code-fast` stays; the new
    // `mistral-large` is an `ollama` row, so it lands in `ollama-cloud`.
    expect(plan.remove).toEqual(['llama-cloud']);
    expect(plan.add.entries).toEqual([{ name: 'mistral-large', group: 'ollama-cloud' }]);
    // The group already exists in the config, so no group shape is written.
    expect(plan.add.groups).toEqual({});
    expect(plan.removeGroups).toEqual([]);
    expect(describeRefreshChanges(plan)).toContain('Removed: llama-cloud.');
    expect(describeRefreshChanges(plan)).toContain('Added cloud: mistral-large.');
  });

  it('a relay that did not answer leaves the desktop part exactly as the 4-argument plan gives it, with one note', () => {
    const config = relayConfig();
    const without = planRefresh(config, STARTER, relayRows(), TARGETS);
    const withRelay = planRefresh(config, STARTER, relayRows(), TARGETS, {
      failure: 'timed out after 5 s',
    });
    expect(withRelay.remove).toEqual(without.remove);
    expect(withRelay.update).toEqual(without.update);
    expect(withRelay.add.entries).toEqual(without.add.entries);
    expect(withRelay.add.groups).toEqual(without.add.groups);
    expect(withRelay.removeGroups).toEqual([]);
    // Exactly one relay note: `planConnect` runs with no relay of its own, so
    // the cloud failure is spoken once (review finding: one owner per note).
    expect(withRelay.notes).toEqual([
      'The desktop cloud relay did not answer (timed out after 5 s); cloud models were left as they are.',
    ]);
  });

  it('an empty relay list removes and adds nothing at the plan level, with its own note', () => {
    const config = relayConfig();
    const without = planRefresh(config, STARTER, relayRows(), TARGETS);
    const withRelay = planRefresh(config, STARTER, relayRows(), TARGETS, {
      url: RELAY_URL,
      rows: [],
    });
    expect(withRelay.remove).toEqual(without.remove);
    expect(withRelay.add.entries).toEqual(without.add.entries);
    expect(withRelay.removeGroups).toEqual([]);
    expect(withRelay.notes).toEqual([
      'The desktop cloud relay lists no models; cloud entries were left as they are.',
    ]);
  });

  it('a removed relay entry named by an alias refuses with the existing message', () => {
    const config = relayConfig({ aliases: { 'cloud-fav': 'llama-cloud' } });
    const plan = planRefresh(config, STARTER, relayRows(), TARGETS, {
      url: RELAY_URL,
      rows: [{ id: 'grok-code-fast', kind: 'openai' }],
    });
    expect(plan.remove).toContain('llama-cloud');
    expect(plan.refuse).toMatch(/aliases\.cloud-fav \("llama-cloud"\)/);
  });

  it('a profile-suffixed active_model naming a removed relay entry refuses as before', () => {
    const config = relayConfig({ active_model: 'llama-cloud@worker' });
    const plan = planRefresh(config, STARTER, relayRows(), TARGETS, {
      url: RELAY_URL,
      rows: [{ id: 'grok-code-fast', kind: 'openai' }],
    });
    expect(plan.refuse).toMatch(/profile-suffixed/);
    expect(plan.activeModel).toBeUndefined();
  });

  it('moves active_model to a kept cloud entry when the relay removes the entry it names and no desktop entry remains', () => {
    const config = {
      ...relayConfig(),
      models: [
        desktopModel('dead-1', 'gone-1'),
        { name: 'grok-code-fast', group: 'desktop-relay' },
        { name: 'llama-cloud', group: 'ollama-cloud' },
      ],
      active_model: 'llama-cloud',
    } as ForgeConfig;
    // `sharedPort: null` keeps the offered model from becoming an addition, so
    // the only candidate left is the kept cloud entry — step 2 of the order.
    const rows: DesktopModelRow[] = [{ name: 'maya-m2', remote: true, context: 131072 }];
    const plan = planRefresh(
      config,
      STARTER,
      rows,
      { ...TARGETS, sharedPort: null },
      {
        url: RELAY_URL,
        rows: [{ id: 'grok-code-fast', kind: 'openai' }],
      },
    );
    expect(plan.remove).toEqual(['dead-1', 'llama-cloud']);
    expect(plan.refuse).toBeNull();
    expect(plan.activeModel).toBe('grok-code-fast');
  });

  it('moves active_model to the first addition of the run when nothing is kept', () => {
    const config = {
      ...laptopConfig({ active_model: 'dead-1' }),
      models: [desktopModel('dead-1', 'gone-1')],
    } as ForgeConfig;
    const rows: DesktopModelRow[] = [{ name: 'maya-m2', remote: true, context: 131072 }];
    const plan = planRefresh(config, STARTER, rows, TARGETS);
    expect(plan.remove).toEqual(['dead-1']);
    expect(plan.add.entries.map((entry) => entry.name)).toEqual(['maya-m2']);
    expect(plan.refuse).toBeNull();
    expect(plan.activeModel).toBe('maya-m2');
  });

  it('refuses when active_model names a removed entry and nothing at all would be left', () => {
    const config = {
      ...laptopConfig({ active_model: 'dead-1' }),
      models: [desktopModel('dead-1', 'gone-1')],
    } as ForgeConfig;
    const rows: DesktopModelRow[] = [{ name: 'maya-m2', remote: true, context: 131072 }];
    const plan = planRefresh(config, STARTER, rows, { ...TARGETS, sharedPort: null });
    expect(plan.remove).toEqual(['dead-1']);
    expect(plan.add.entries).toEqual([]);
    expect(plan.refuse).toMatch(/no model[\s\S]*left to point it at/);
  });

  it('never adds a relay name the starter part already adds or the config already carries, and never refuses on the overlap', () => {
    const rows: DesktopModelRow[] = [
      { name: 'strata-iq3s', remote: true, context: 32768, capabilities: [] },
      { name: 'shared-name', remote: true, context: 1024 },
    ];
    const plan = planRefresh(relayConfig(), STARTER, rows, TARGETS, {
      url: RELAY_URL,
      rows: [
        { id: 'shared-name', kind: 'openai' },
        { id: 'gemma-local', kind: 'ollama' },
      ],
    });
    expect(plan.refuse).toBeNull();
    // `shared-name` is a starter addition (already taken by the plan), and
    // `gemma-local` is an unowned config entry: neither is added twice.
    expect(plan.add.entries.map((entry) => entry.name)).toEqual(['shared-name']);
  });

  it('counts an emptied relay group as a change and names it in the summary', () => {
    const config = {
      ...laptopConfig(),
      models: [
        desktopModel('strata-iq3s', 'strata-iq3s', { num_ctx: 32768 }),
        { name: 'gemma-local', provider: 'ollama', endpoint: 'http://127.0.0.1:11434' },
      ],
      groups: { 'desktop-relay': { provider: 'openai-compatible', endpoint: RELAY_URL } },
      active_model: 'strata-iq3s',
    } as ForgeConfig;
    const rows: DesktopModelRow[] = [
      { name: 'strata-iq3s', remote: true, context: 32768, capabilities: [] },
    ];
    const plan = planRefresh(config, STARTER, rows, TARGETS, {
      url: RELAY_URL,
      rows: [{ id: 'gemma-local', kind: 'openai' }],
    });
    // Nothing is removed or added — but no entry names `desktop-relay` any more,
    // so the sync empties it and the write must delete it.
    expect(plan.remove).toEqual([]);
    expect(plan.add.entries).toEqual([]);
    expect(plan.removeGroups).toEqual(['desktop-relay']);
    expect(refreshHasChanges(plan)).toBe(true);
    expect(describeRefreshChanges(plan)).toContain('Removed the empty cloud group: desktop-relay.');
  });

  it('moves active_model to a cloud addition when nothing kept would be left', () => {
    const config = relayConfig({
      models: [
        desktopModel('strata-dead', 'gone-strata'),
        { name: 'llama-cloud', group: 'ollama-cloud' },
      ],
      active_model: 'llama-cloud',
    });
    // `sharedPort: null` keeps the offered model from becoming an addition, so
    // the only candidate is the relay's cloud addition — step 3 of the order,
    // which counts additions WITH a group too.
    const rows: DesktopModelRow[] = [{ name: 'maya-m2', remote: true, context: 131072 }];
    const plan = planRefresh(
      config,
      STARTER,
      rows,
      { ...TARGETS, sharedPort: null },
      { url: RELAY_URL, rows: [{ id: 'fresh-cloud', kind: 'openai' }] },
    );
    expect(plan.refuse).toBeNull();
    expect(plan.remove).toEqual(['strata-dead', 'llama-cloud']);
    expect(plan.activeModel).toBe('fresh-cloud');
  });

  it('removes a relay group whose last member the desktop half removed', () => {
    const config = relayConfig({
      models: [
        {
          // A hybrid: a relay group AND its own endpoint, so the sync does not
          // own it — only the desktop half can remove it.
          name: 'hand-written',
          group: 'desktop-relay',
          provider: 'openai-compatible',
          endpoint: `${RELAY_URL}/hand`,
          remote_start: { starter: [STARTER], model: 'gone-model' },
        },
      ],
      groups: { 'desktop-relay': { provider: 'openai-compatible', endpoint: RELAY_URL } },
    });
    // `sharedPort: null` keeps the offered model from becoming an addition.
    const rows: DesktopModelRow[] = [{ name: 'other-model', remote: true, context: 1024 }];
    const plan = planRefresh(
      config,
      STARTER,
      rows,
      { ...TARGETS, sharedPort: null },
      { url: RELAY_URL, rows: [{ id: 'mistral-large', kind: 'ollama' }] },
    );
    expect(plan.refuse).toBeNull();
    expect(plan.remove).toEqual(['hand-written']);
    // As the group's last member it no longer names `desktop-relay` after the
    // write, so the sync must still delete the emptied group.
    expect(plan.removeGroups).toEqual(['desktop-relay']);
    expect(plan.add.entries).toEqual([{ name: 'mistral-large', group: 'ollama-cloud' }]);
  });
});
