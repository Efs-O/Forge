/**
 * The write half of `Forge: Refresh desktop models`
 * (docs/plans/DESKTOP_MODEL_REFRESH_PLAN.md, acceptance criteria 1-4 and the
 * review's "validate the snapshot again inside the writer lock" amendment).
 *
 * These tests drive a REAL file, because what has to be proven is bytes:
 *
 * - the owner's comments, key order and hand-tuned `sampling` block come out of
 *   the write as they went in, and every entry the refresh had no business with
 *   comes out deep-equal;
 * - a file that moved between the preview and the write is refused with the
 *   plan's exact sentence and left untouched — no stale deletions;
 * - a refused write leaves the original bytes, not a half-applied edit.
 *
 * The config is parsed straight from YAML rather than through zod, so the guard
 * the plan carries is the same projection the writer re-reads inside its lock.
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as YAML from 'yaml';
import { ForgeConfigSchema } from '../../src/config/schema';
import type { ForgeConfig } from '../../src/config/types';
import type { DesktopModelRow } from '../../src/vscode/desktopConnectPlan';
import {
  STALE_REFRESH_MESSAGE,
  planRefresh,
  type RefreshPlan,
} from '../../src/vscode/desktopRefreshPlan';
import { applyRefreshPlan } from '../../src/vscode/desktopRefreshWrite';

const STARTER = 'http://100.64.0.10:8798';
/** The desktop's cloud relay: the starter's host on the relay's port. */
const RELAY = 'http://100.64.0.10:8797';
const TARGETS = {
  starters: [STARTER],
  sharedPort: 8798,
  relay: null,
  relayFailure: null,
} as const;

/** A laptop config written by a person: comments, key order, a tuned `sampling`
 *  block, an alias, a group, and the five desktop entries whose models the
 *  desktop has since dropped. */
function seedConfig(): string {
  return `# Hand-built laptop config: the refresh must keep every byte it is not about.
active_model: strata-iq3s
llama_server: {}
aliases:
  # A short name the owner uses in the sidebar.
  fast: strata-iq3s
groups:
  desktop-relay:
    provider: openai-compatible
    endpoint: http://100.64.0.10:8797
models:
  # gone since the desktop rebuilt its slots — these five must disappear:
  - name: dead-1
    provider: openai-compatible
    endpoint: http://100.64.0.10:8798/gone-1
    remote_start: { starter: [http://100.64.0.10:8798], model: gone-1 }
  - name: dead-2
    provider: openai-compatible
    endpoint: http://100.64.0.10:8798/gone-2
    remote_start: { starter: [http://100.64.0.10:8798], model: gone-2 }
  - name: dead-3
    provider: openai-compatible
    endpoint: http://100.64.0.10:8798/gone-3
    remote_start: { starter: [http://100.64.0.10:8798], model: gone-3 }
  - name: dead-4
    provider: openai-compatible
    endpoint: http://100.64.0.10:8798/gone-4
    remote_start: { starter: [http://100.64.0.10:8798], model: gone-4 }
  - name: dead-5
    provider: openai-compatible
    endpoint: http://100.64.0.10:8798/gone-5
    remote_start: { starter: [http://100.64.0.10:8798], model: gone-5 }
  # tuned by hand on 2026-10-20 — the sampling block is the laptop's, forever:
  - name: strata-iq3s
    provider: openai-compatible
    endpoint: http://100.64.0.10:8798/strata-iq3s
    remote_start: { starter: [http://100.64.0.10:8798], model: strata-iq3s }
    num_ctx: 32768
    capabilities: [tool-call]
    sampling: { temperature: 0.3, preserve_thinking: true }
  # the laptop calls it hy3-renamed, the desktop calls the same server hy3:
  - name: hy3-renamed
    provider: openai-compatible
    endpoint: http://100.64.0.10:8798/hy3
    remote_start: { starter: [http://100.64.0.10:8798], model: hy3 }
    num_ctx: 131072
    capabilities: [tool-call]
    model: hy3-iq4
  - name: grok-code-fast
    group: desktop-relay
    sampling: { temperature: 0.7 }
  - name: gemma-local
    provider: ollama
    endpoint: http://127.0.0.1:11434
  - name: claude-code
    provider: cli
    cli: claude
`;
}

/** What the desktop answers now: strata with a bigger context and new
 *  capabilities, hy3 with one more capability, and a model nothing represents. */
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
  ];
}

/** The plan for the file as it stands, built the way the service builds it. */
function planFor(text: string, rows: DesktopModelRow[] = desktopRows()): RefreshPlan {
  const config = YAML.parse(text) as ForgeConfig;
  return planRefresh(config, STARTER, rows, { ...TARGETS, starters: [...TARGETS.starters] });
}

function modelsOf(text: string): Array<Record<string, unknown>> {
  const parsed = YAML.parse(text) as { models: Array<Record<string, unknown>> };
  return parsed.models;
}

function entryNamed(text: string, name: string): Record<string, unknown> {
  const found = modelsOf(text).find((entry) => entry.name === name);
  if (!found) throw new Error(`no entry named ${name} in the written file`);
  return found;
}

describe('applyRefreshPlan', () => {
  let directory: string;
  let configPath: string;

  beforeEach(() => {
    directory = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-refresh-'));
    configPath = path.join(directory, 'config.yaml');
  });

  afterEach(() => {
    fs.rmSync(directory, { recursive: true, force: true });
  });

  it('takes the removals, the updates and the addition in one write, and the file still parses', () => {
    fs.writeFileSync(configPath, seedConfig());
    const plan = planFor(fs.readFileSync(configPath, 'utf8'));
    expect(applyRefreshPlan(configPath, plan)).toEqual({ wrote: true, reason: null });

    const text = fs.readFileSync(configPath, 'utf8');
    const names = modelsOf(text).map((entry) => entry.name);
    expect(names).toEqual([
      'strata-iq3s',
      'hy3-renamed',
      'grok-code-fast',
      'gemma-local',
      'claude-code',
      'maya-m2',
    ]);
    // Still a config the loader accepts, so the laptop's next start is fine.
    expect(() => ForgeConfigSchema.parse(YAML.parse(text))).not.toThrow();
  });

  it('keeps the owner comments, key order, sampling and routing byte-identical', () => {
    fs.writeFileSync(configPath, seedConfig());
    applyRefreshPlan(configPath, planFor(fs.readFileSync(configPath, 'utf8')));
    const text = fs.readFileSync(configPath, 'utf8');

    expect(text).toContain('# Hand-built laptop config');
    expect(text).toContain('# tuned by hand on 2026-10-20');
    expect(text).toContain('# A short name the owner uses in the sidebar.');
    // The hand-tuned sampling block survives the update, in its own order.
    expect(text).toContain('sampling: { temperature: 0.3, preserve_thinking: true }');
    // `endpoint` and `remote_start` are the laptop's routing: untouched, even
    // though the desktop's shared port is what a new entry gets.
    expect(entryNamed(text, 'strata-iq3s').endpoint).toBe(`${STARTER}/strata-iq3s`);
    expect(entryNamed(text, 'strata-iq3s').remote_start).toEqual({
      starter: [STARTER],
      model: 'strata-iq3s',
    });
    // The new entry is the one thing pointed at the shared port.
    expect(entryNamed(text, 'maya-m2').endpoint).toBe(`${STARTER}/maya-m2`);
    expect(entryNamed(text, 'maya-m2').remote_start).toEqual({
      starter: [STARTER],
      model: 'maya-m2',
    });
  });

  it('writes the six desktop-owned fields and leaves every other entry deep-equal', () => {
    fs.writeFileSync(configPath, seedConfig());
    const before = fs.readFileSync(configPath, 'utf8');
    applyRefreshPlan(configPath, planFor(before));
    const after = fs.readFileSync(configPath, 'utf8');

    const strata = entryNamed(after, 'strata-iq3s');
    expect(strata.num_ctx).toBe(262144);
    expect(strata.capabilities).toEqual(['tool-call', 'long-context']);
    expect(strata.display_name).toBe('Qwen Flash-Next (desktop)');
    expect(strata.model).toBe('qwen3.8-flash-next-abliterated-iq3_s');
    expect(strata.token_count).toBe('count_tokens');
    expect(strata.reasoning_effort).toBe('xhigh');
    expect(strata.sampling).toEqual({ temperature: 0.3, preserve_thinking: true });

    // Every entry the refresh had no business with: unchanged, field for field.
    for (const name of ['grok-code-fast', 'gemma-local', 'claude-code']) {
      expect(entryNamed(after, name)).toEqual(entryNamed(before, name));
    }
    // Aliases, groups and the active model are not the refresh's either.
    const parsed = YAML.parse(after) as Record<string, unknown>;
    expect(parsed.aliases).toEqual(YAML.parse(before).aliases);
    expect(parsed.groups).toEqual(YAML.parse(before).groups);
    expect(parsed.active_model).toBe('strata-iq3s');
  });

  it('deletes the owned fields the desktop stopped reporting, and keeps the rest', () => {
    const text = seedConfig().replace(
      `  - name: hy3-renamed
    provider: openai-compatible
    endpoint: http://100.64.0.10:8798/hy3
    remote_start: { starter: [http://100.64.0.10:8798], model: hy3 }
    num_ctx: 131072
    capabilities: [tool-call]
    model: hy3-iq4`,
      `  - name: hy3-renamed
    provider: openai-compatible
    endpoint: http://100.64.0.10:8798/hy3
    remote_start: { starter: [http://100.64.0.10:8798], model: hy3 }
    num_ctx: 131072
    capabilities: [tool-call]
    model: hy3-iq4
    display_name: Hy3 (laptop note)
    token_count: count_tokens
    reasoning_effort: high
    sampling: { temperature: 0.9 }`,
    );
    fs.writeFileSync(configPath, text);
    // The desktop now reports nothing usable for display_name, token_count or
    // reasoning_effort: the stale values go, the sampling block stays.
    const rows = desktopRows().map((row) =>
      row.name === 'hy3'
        ? { name: 'hy3', remote: true, context: 131072, capabilities: ['tool-call'] }
        : row,
    );
    applyRefreshPlan(configPath, planFor(fs.readFileSync(configPath, 'utf8'), rows));

    const hy3 = entryNamed(fs.readFileSync(configPath, 'utf8'), 'hy3-renamed');
    expect(hy3.display_name).toBeUndefined();
    expect(hy3.token_count).toBeUndefined();
    expect(hy3.reasoning_effort).toBeUndefined();
    expect(hy3.sampling).toEqual({ temperature: 0.9 });
    expect(hy3.num_ctx).toBe(131072);
  });

  it("refuses with the plan's exact sentence when the models moved under the preview", () => {
    fs.writeFileSync(configPath, seedConfig());
    const planned = planFor(fs.readFileSync(configPath, 'utf8'));
    // The owner adds an entry in another window after the preview was made.
    const moved = `${fs.readFileSync(configPath, 'utf8')}
  - name: added-while-previewing
    provider: ollama
    endpoint: http://127.0.0.1:11435
`;
    fs.writeFileSync(configPath, moved);
    const outcome = applyRefreshPlan(configPath, planned);

    expect(outcome.wrote).toBe(false);
    expect(outcome.reason).toBe(STALE_REFRESH_MESSAGE);
    // Not a byte of it applied: no stale deletions.
    expect(fs.readFileSync(configPath, 'utf8')).toBe(moved);
  });

  /** Each entry: the field the guard must notice, and how to move it in the file
   *  after the preview was made. */
  const movedUnderPreview: Array<[string, (text: string) => string]> = [
    [
      'active_model',
      (text) => text.replace('active_model: strata-iq3s', 'active_model: gemma-local'),
    ],
    ['aliases', (text) => text.replace('  fast: strata-iq3s', '  fast: gemma-local')],
    ['profiles', (text) => `${text}\nprofiles:\n  worker:\n    think: false\n`],
    ['defaults', (text) => `${text}\ndefaults:\n  think: false\n`],
    [
      'groups',
      (text) =>
        text.replace('endpoint: http://100.64.0.10:8797', 'endpoint: http://127.0.0.1:9999'),
    ],
  ];
  it.each(movedUnderPreview)(
    'refuses when %s moved under the preview, and leaves the file alone',
    (_field, move) => {
      fs.writeFileSync(configPath, seedConfig());
      const planned = planFor(fs.readFileSync(configPath, 'utf8'));
      const moved = move(seedConfig());
      expect(moved).not.toBe(seedConfig());
      fs.writeFileSync(configPath, moved);
      expect(applyRefreshPlan(configPath, planned).reason).toBe(STALE_REFRESH_MESSAGE);
      expect(fs.readFileSync(configPath, 'utf8')).toBe(moved);
    },
  );

  it('still writes when the only change was a comment: the guard is the six projections', () => {
    fs.writeFileSync(configPath, seedConfig());
    const planned = planFor(fs.readFileSync(configPath, 'utf8'));
    const commented = seedConfig().replace(
      '# Hand-built laptop config',
      '# Hand-built laptop config (edited while the preview was running)',
    );
    fs.writeFileSync(configPath, commented);
    expect(applyRefreshPlan(configPath, planned).wrote).toBe(true);
    expect(fs.readFileSync(configPath, 'utf8')).toContain('(edited while the preview was running)');
  });

  it('refuses rather than writing nothing when the entry the plan expected has gone', () => {
    fs.writeFileSync(configPath, seedConfig());
    const planned = planFor(fs.readFileSync(configPath, 'utf8'));
    // A plan built against one file, applied to another that lost an entry it was
    // going to update — the guard catches it first, so reach past the guard.
    const other = seedConfig().replace(/^ {2}- name: hy3-renamed[\s\S]*?model: hy3-iq4\n/m, '');
    fs.writeFileSync(configPath, other);
    const outcome = applyRefreshPlan(configPath, {
      ...planned,
      guard: { ...planned.guard, models: YAML.parse(other).models },
    });
    expect(outcome.wrote).toBe(false);
    expect(outcome.reason).toMatch(/expected the entry "hy3-renamed" to still be in config\.yaml/);
    expect(fs.readFileSync(configPath, 'utf8')).toBe(other);
  });

  /** The relay half of the write (phase A of
   *  docs/plans/2026-12-17-laptop-skill-and-relay-refresh.md, criteria 4 and
   *  6g): the entry the relay dropped goes with its sampling block and key
   *  secret, the group it emptied goes from `groups`, and the group the
   *  addition needs is created — all in the one atomic write. */
  it('removes the relay entries the relay dropped, deletes the emptied group, and creates the one the addition needs', () => {
    const text = `active_model: strata-iq3s
llama_server: {}
groups:
  desktop-relay:
    provider: openai-compatible
    endpoint: http://100.64.0.10:8797
models:
  - name: grok-code-fast
    group: desktop-relay
    sampling: { temperature: 0.7 }
    api_key_secret: OPENROUTER_KEY
  - name: strata-iq3s
    provider: openai-compatible
    endpoint: http://100.64.0.10:8798/strata-iq3s
    remote_start: { starter: [http://100.64.0.10:8798], model: strata-iq3s }
    num_ctx: 32768
    capabilities: [tool-call]
`;
    fs.writeFileSync(configPath, text);
    const config = YAML.parse(text) as ForgeConfig;
    const rows: DesktopModelRow[] = [
      { name: 'strata-iq3s', remote: true, context: 32768, capabilities: ['tool-call'] },
    ];
    const plan = planRefresh(
      config,
      STARTER,
      rows,
      { ...TARGETS, starters: [...TARGETS.starters] },
      { url: RELAY, rows: [{ id: 'mistral-large', kind: 'ollama' }] },
    );
    expect(plan.remove).toEqual(['grok-code-fast']);
    expect(plan.removeGroups).toEqual(['desktop-relay']);
    expect(applyRefreshPlan(configPath, plan)).toEqual({ wrote: true, reason: null });

    const after = fs.readFileSync(configPath, 'utf8');
    expect(modelsOf(after).map((entry) => entry.name)).toEqual(['strata-iq3s', 'mistral-large']);
    expect(entryNamed(after, 'mistral-large').group).toBe('ollama-cloud');
    const groups = (YAML.parse(after) as { groups: Record<string, Record<string, unknown>> })
      .groups;
    // The emptied relay group is gone from `groups`; the group the addition
    // needs is created with the shape Connect would write.
    expect(groups['desktop-relay']).toBeUndefined();
    expect(groups['ollama-cloud']).toMatchObject({ provider: 'ollama', endpoint: RELAY });
    // Still a config the loader accepts, so the laptop's next start is fine.
    expect(() => ForgeConfigSchema.parse(YAML.parse(after))).not.toThrow();
  });

  /** Criterion 6g's move, through the write: an `ollama` row held in
   *  `desktop-relay` leaves it and comes back bare in `ollama-cloud` — the
   *  laptop's sampling does not survive the flip — while the group that still
   *  has an entry stays. */
  it('moves a kind-flipped entry to the group its kind picks, and keeps a group that still has an entry', () => {
    const text = `active_model: strata-iq3s
llama_server: {}
groups:
  desktop-relay:
    provider: openai-compatible
    endpoint: http://100.64.0.10:8797
models:
  - name: grok-stays
    group: desktop-relay
  - name: ollama-in-desktop-relay
    group: desktop-relay
    sampling: { temperature: 0.5 }
  - name: strata-iq3s
    provider: openai-compatible
    endpoint: http://100.64.0.10:8798/strata-iq3s
    remote_start: { starter: [http://100.64.0.10:8798], model: strata-iq3s }
    num_ctx: 32768
    capabilities: [tool-call]
`;
    fs.writeFileSync(configPath, text);
    const config = YAML.parse(text) as ForgeConfig;
    const rows: DesktopModelRow[] = [
      { name: 'strata-iq3s', remote: true, context: 32768, capabilities: ['tool-call'] },
    ];
    const plan = planRefresh(
      config,
      STARTER,
      rows,
      { ...TARGETS, starters: [...TARGETS.starters] },
      {
        url: RELAY,
        rows: [
          { id: 'grok-stays', kind: 'openai' },
          { id: 'ollama-in-desktop-relay', kind: 'ollama' },
        ],
      },
    );
    expect(plan.remove).toEqual(['ollama-in-desktop-relay']);
    expect(plan.removeGroups).toEqual([]);
    expect(applyRefreshPlan(configPath, plan)).toEqual({ wrote: true, reason: null });

    const after = fs.readFileSync(configPath, 'utf8');
    const flipped = entryNamed(after, 'ollama-in-desktop-relay');
    expect(flipped.group).toBe('ollama-cloud');
    // The flip is a bare re-add, as in Connect: the sampling block does not
    // survive the move.
    expect(flipped.sampling).toBeUndefined();
    const groups = (YAML.parse(after) as { groups: Record<string, Record<string, unknown>> })
      .groups;
    // `desktop-relay` still has `grok-stays`: it stays, byte for byte.
    expect(groups['desktop-relay']).toEqual({ provider: 'openai-compatible', endpoint: RELAY });
    expect(groups['ollama-cloud']).toMatchObject({ provider: 'ollama', endpoint: RELAY });
    expect(() => ForgeConfigSchema.parse(YAML.parse(after))).not.toThrow();
  });
});
