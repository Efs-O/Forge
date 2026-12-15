import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ALL_TOOL_PERMISSIONS } from '../../src/tools/ToolRegistry';
import {
  advertisedCharCount,
  eagerAdvertisedDefinitions,
  lazyGroupCosts,
  toolTipBullets,
  totalRegisteredCharCount,
} from '../support/advertisedToolSets';
import { makeMaximalRegistry } from '../support/maximalToolRegistry';
import { lazyGroupMembers, lazyGroupNames, recordLazyGroupTool } from '../support/stateStores';

/**
 * The tool-schema budgets (PROMPT_AND_TOOL_BUDGET_PLAN_2026-12-14.md §4): the
 * single 78,000-char ceiling over the maximal registry is split into gates
 * that price what a conversation actually pays.
 *
 * - `DEFAULT_ADVERTISED_CHAR_BUDGET` / `DEFAULT_ADVERTISED_MAX_TOOLS`: the
 *   eager set — every request, loaded groups or not, `withToolTips` applied.
 * - `LAZY_GROUP_CHAR_BUDGETS`: one budget per lazy group, paid once when the
 *   group loads and on every round after it.
 * - `TOTAL_ADVERTISED_CHAR_BUDGET`: the every-group-loaded worst case, which
 *   replaces the old 78,000 role — it catches a batch of new tools, but it no
 *   longer pretends to be the per-request cost.
 *
 * The measurement history of the old gate lives in this file's git history;
 * every constant below carries its 2026-12-15 measured value in a comment.
 * Raising a budget needs a CHANGES.md line naming the measurement, as before.
 */

// The owner's workspace config keeps `agents` eager (`.forge/config.yaml`
// `tool_groups.eager: [agents]`, plan §1), so the set a chat pays is measured
// with them included. Measured 2026-12-15 over the maximal registry with tips
// applied, win32: 27 tools / 43,826 chars, against the plan's 43,919 wire
// figure (§2); the 93-char difference is config-dependent description growth
// the harness does not reproduce. Deliberately tight (4.8% headroom), the same
// order the old gate kept: this is the only set every round pays.
const DEFAULT_EAGER_GROUPS = ['agents'];
const DEFAULT_ADVERTISED_MAX_TOOLS = 28;
const DEFAULT_ADVERTISED_CHAR_BUDGET = 46_000;

// One budget per lazy group, measured + ~12-15% (plan §4b). Measured 2026-12-15
// with tips applied over the maximal registry; each entry names its measured
// value. The plan's wire figures match to within harness differences (media:
// 21,246 on the wire vs 21,443 here; total: 107,424 vs 108,153).
const LAZY_GROUP_CHAR_BUDGETS = new Map<string, number>([
  ['agents', 4_700], // measured 4,165
  ['background', 4_400], // measured 3,853
  ['code_intel', 3_100], // measured 2,709
  ['computer_use', 22_000], // measured 19,715
  ['editor_ui', 4_200], // measured 3,606
  ['files', 9_500], // measured 8,162
  ['git', 5_600], // measured 4,914
  // The one group the registry cannot price: its members are MCP-bridged tools
  // whose schemas live in the server binary (`mcp_servers` in policy.yaml), so
  // the test registry carries the membership without definitions. Measured
  // 2026-12-15 from the live bridge the way a real chat sees it — six tools
  // (get_digest, get_profile, read_raw_session, read_session,
  // search_raw_transcripts, search_sessions), compact JSON, no tips rows for
  // any of them: 10,336 chars. Budget = measured + 13%. The plan left this
  // group unmeasured with a 2,000 placeholder, which even the single
  // search_sessions schema (2,641) exceeds.
  ['halluscribe', 11_700], // measured 10,336 (live bridge, six tools)
  ['media', 24_000], // measured 21,443
  ['memory', 2_300], // measured 2,058
  ['notebook', 1_200], // measured 1,000
  ['system', 3_200], // measured 2,786
]);
// Live measurements for groups the registry cannot price: MCP-bridged members
// carry their schema in the server binary, so no registry-only measurement can
// measure them. Measured 2026-12-15 from the live bridge the way a real chat
// sees it. A new unresolved group must get an entry here — measured the same
// way — or the budget test fails and names it.
const LIVE_MEASURED_GROUP_CHARS = new Map<string, number>([['halluscribe', 10_336]]);

// The every-group-loaded worst case over all registered tools with tips
// (measured 2026-12-15: 108,153; the plan's figure was 107,424). This replaces
// the old 78,000 ceiling, which priced a set no chat pays (registered minus
// browser_/desktop_) and skipped the tips payload. Raising it needs the same
// CHANGES.md note; the sanctioned responses are the ones below.
const TOTAL_ADVERTISED_CHAR_BUDGET = 112_000;

/**
 * chars-per-token, re-derived 2026-12-14 (plan §0): replaces the 4.62 ratio
 * measured 2026-09-30 with llama.cpp b11243 and Qwen3.8-27B Q6_K, which was
 * 23% optimistic against today's measurement. Measured on the
 * strata-qwen4-ista-iq3xxs model (pack
 * N:/Strata-data/packs/qwen4-ista-abliterated-iq3_xxs) with the `tokenizers`
 * library, ByteLevel pre-tokenizer. Per-content ratios: tools JSON 4.09,
 * system prose 3.71, tool-result JSON 2.70. Tokenizer validation: the sum of
 * the parts over-counts the server-reported prompt_tokens by 1.0% (32,318 vs
 * 31,993), so every figure here is at most 1% high.
 */
const CHARS_PER_TOKEN_RATIO = 3.7;

// The limit was re-derived from the corrected ratio, NOT widened: the wire-
// measured description (2,683 chars, plan §3) is 725 tokens at 3.7, and 760
// keeps the same ~5% headroom the old limit kept over its own measurement.
// The old 545 priced the same description at 4.62 and would have failed it
// (2,683 / 4.62 = 581). The harness description below measures 2,382 chars =
// 644 tokens, under the limit.
const LOAD_TOOL_GROUP_TOKEN_LIMIT = 760;

// Where the limit was derived from: the load_tool_group description measured on
// the wire in the real chat's request (plan §3, request body of conversation
// 813854f2-0df6-4eb3-afd4-44f082bb6526, measured 2026-12-14) — 2,683 chars,
// larger than the harness description because the real config carries the
// halluscribe group and a 10-member media group. Recorded as a constant so the
// derivation stays checkable: the limit must still cover this figure at the
// current ratio even when the harness measurement shrinks.
const LOAD_TOOL_GROUP_WIRE_CHARS = 2_683;

describe('tool schema budgets (PROMPT_AND_TOOL_BUDGET_PLAN_2026-12-14.md §4)', () => {
  // Windows advertises the most (shell, the desktop tools), so the worst case
  // is measured as Windows whatever the CI host is. `maximalConfig()` pins
  // `permissions.exec.shell` to bash for the same reason: with no configured
  // shell the description is host-shaped, which is how one tree measured two
  // different sizes on two runners.
  const realPlatform = process.platform;
  beforeEach(() =>
    Object.defineProperty(process, 'platform', { value: 'win32', configurable: true }),
  );
  afterEach(() =>
    Object.defineProperty(process, 'platform', { value: realPlatform, configurable: true }),
  );

  it('advertises every registered tool under the maximal config', () => {
    const registry = makeMaximalRegistry();
    const names = registry
      .definitions(new Set(ALL_TOOL_PERMISSIONS))
      .map((d) => d.function.name)
      .sort();
    expect(names).toHaveLength(registry.names().length);
    // 85: the 83 this gate measured before, plus `generate_music` and
    // `generate_video`, which the media block now registers.
    expect(names).toHaveLength(85);
    expect(names.filter((name) => name.startsWith('browser_'))).toHaveLength(12);
    expect(names.filter((name) => name.startsWith('desktop_'))).toHaveLength(9);
    // Spot-check the self-suppressing tools that only appear when their config
    // block is present — these are the ones a bare config would drop.
    for (const name of [
      'generate_image',
      'image_search',
      'manage_jobs',
      'board_post',
      'board_read',
      'ask_agent',
      'list_agent_targets',
      'upscale_image',
      'set_checkin',
    ]) {
      expect(names).toContain(name);
    }
  });

  it('the eager set is exactly the registered tools minus the hidden lazy members', () => {
    const registry = makeMaximalRegistry();
    const lazy = registry.lazyToolGroups;
    expect(lazy, 'the maximal registry carries a lazy-group state').toBeDefined();
    if (!lazy) return;
    const hidden = lazy.hiddenLazyToolNames(undefined, new Set(), new Set(DEFAULT_EAGER_GROUPS));
    const registered = registry
      .definitions(new Set(ALL_TOOL_PERMISSIONS))
      .map((d) => d.function.name)
      .sort();
    const advertised = eagerAdvertisedDefinitions(registry, {
      eagerGroups: DEFAULT_EAGER_GROUPS,
    })
      .map((d) => d.function.name)
      .sort();
    expect(advertised).toEqual(registered.filter((name) => !hidden.has(name)));
  });

  it('keeps the eager advertised set under its budget', () => {
    const registry = makeMaximalRegistry();
    const defs = eagerAdvertisedDefinitions(registry, { eagerGroups: DEFAULT_EAGER_GROUPS });
    const chars = JSON.stringify(defs).length;
    expect({
      chars,
      tools: defs.length,
      message:
        chars > DEFAULT_ADVERTISED_CHAR_BUDGET || defs.length > DEFAULT_ADVERTISED_MAX_TOOLS
          ? `The eager advertised set is ${chars} chars / ${defs.length} tools, over the ` +
            `${DEFAULT_ADVERTISED_CHAR_BUDGET}-char / ${DEFAULT_ADVERTISED_MAX_TOOLS}-tool budget. ` +
            `Sanctioned responses: (1) cut description text, (2) move a tool behind a lazy group ` +
            `so only chats that load it pay, or (3) raise the budget with a CHANGES.md line ` +
            `naming the measurement.`
          : '',
    }).toMatchObject({ chars, tools: defs.length });
    expect(chars).toBeLessThanOrEqual(DEFAULT_ADVERTISED_CHAR_BUDGET);
    expect(defs.length).toBeLessThanOrEqual(DEFAULT_ADVERTISED_MAX_TOOLS);
  });

  it('fails the eager char budget when a new eager tool is registered (the gate bites)', () => {
    const registry = makeMaximalRegistry();
    // A canary tool sized from the headroom, as the old gate did: a fixed size
    // cannot bite once a raised ceiling outgrows it. At the 2026-12-15
    // measurement the headroom is 2,174 chars, so a literal 1,000-char tool
    // would NOT fail the budget; headroom + 1,000 always does.
    const opts = { eagerGroups: DEFAULT_EAGER_GROUPS };
    const headroom = DEFAULT_ADVERTISED_CHAR_BUDGET - advertisedCharCount(registry, opts);
    registry.register({
      definition: {
        type: 'function',
        function: {
          name: '_budget_canary',
          description: 'x'.repeat(headroom + 1_000),
          parameters: { type: 'object', properties: {}, additionalProperties: false },
        },
      },
      permission: 'read',
      handler: async () => 'canary',
    });
    expect(advertisedCharCount(registry, opts)).toBeGreaterThan(DEFAULT_ADVERTISED_CHAR_BUDGET);
  });

  it('fails the tool-count cap when eager promotions cross it (the gate bites)', () => {
    const registry = makeMaximalRegistry();
    const opts = { eagerGroups: DEFAULT_EAGER_GROUPS };
    const base = eagerAdvertisedDefinitions(registry, opts);
    // The premise: the measured base leaves room under the cap. If the eager
    // set changed, re-derive DEFAULT_ADVERTISED_MAX_TOOLS — without this
    // assertion a shrink would read as "the gate bites" failing on a stale
    // premise instead.
    expect(
      base.length,
      `the eager set changed; re-derive DEFAULT_ADVERTISED_MAX_TOOLS (base is ${base.length} tools)`,
    ).toBeLessThanOrEqual(DEFAULT_ADVERTISED_MAX_TOOLS);
    // Promote lazy members through the allowlist — the eager route for single
    // tools (`tools:` in the model config); `hiddenLazyToolNames` never hides a
    // named tool — until the cap is crossed. Landing exactly AT the cap is not
    // past it, so the number of promotions is derived from the measured base,
    // never assumed: at the 2026-12-15 base of 27 that is two members.
    const promotions = DEFAULT_ADVERTISED_MAX_TOOLS - base.length + 1;
    const baseNames = new Set(base.map((d) => d.function.name));
    // A group whose members are actually hidden in the base set: promoting an
    // already-listed member (eager by default or by `tool_groups.eager`) moves
    // nothing, which once read as a canary that did not bite.
    const source = lazyGroupNames()
      .map((name) => ({ name, members: lazyGroupMembers(name) }))
      .find(
        (entry) =>
          entry.members.length >= promotions && entry.members.every((m) => !baseNames.has(m)),
      );
    expect(source, 'no hidden lazy group has enough members to cross the cap').toBeDefined();
    if (!source) return;
    const promoted = eagerAdvertisedDefinitions(registry, {
      ...opts,
      allowlistedNames: source.members.slice(0, promotions),
    });
    expect(promoted).toHaveLength(base.length + promotions);
    expect(promoted.length).toBeGreaterThan(DEFAULT_ADVERTISED_MAX_TOOLS);
  });

  it('keeps every lazy group under its char budget', () => {
    const registry = makeMaximalRegistry();
    const costs = lazyGroupCosts(registry);
    for (const group of lazyGroupNames()) {
      const budget = LAZY_GROUP_CHAR_BUDGETS.get(group);
      expect(
        budget,
        `"${group}" has no entry in LAZY_GROUP_CHAR_BUDGETS — a new group cannot skip the gate`,
      ).toBeDefined();
      if (budget === undefined) continue;
      const unresolved = costs.unresolvedByGroup.get(group);
      if (unresolved !== undefined && unresolved.length > 0) {
        // MCP-bridged members have no definition in the registry, so the budget
        // is held to the group's live measurement instead, and lowering it below
        // the measured size still fails.
        const liveMeasured = LIVE_MEASURED_GROUP_CHARS.get(group);
        expect(
          liveMeasured,
          `"${group}" is unresolved (members ${unresolved.join(', ')} are MCP-bridged) and has ` +
            `no entry in LIVE_MEASURED_GROUP_CHARS — measure the group from a live bridge, record ` +
            `its chars there, and set its LAZY_GROUP_CHAR_BUDGETS entry to measured + ~12-15%`,
        ).toBeDefined();
        if (liveMeasured === undefined) continue;
        expect(
          budget,
          `"${group}" budget ${budget} is below its live-measured ${liveMeasured}`,
        ).toBeGreaterThanOrEqual(liveMeasured);
        continue;
      }
      const chars = costs.charsByGroup.get(group) ?? 0;
      expect({
        group,
        chars,
        budget,
        message:
          chars > budget
            ? `The "${group}" lazy group is ${chars} chars, over its ${budget}-char budget. ` +
              `Cut a member's description or raise this group's budget with a CHANGES.md line ` +
              `naming the measurement.`
            : '',
      }).toMatchObject({ group, chars, budget });
      expect(chars).toBeLessThanOrEqual(budget);
    }
  });

  it('fails a group budget when a member grows past its headroom (the gate bites)', () => {
    const registry = makeMaximalRegistry();
    const group = 'notebook';
    const budget = LAZY_GROUP_CHAR_BUDGETS.get(group) ?? 0;
    const measured = lazyGroupCosts(registry).charsByGroup.get(group) ?? 0;
    registry.register({
      definition: {
        type: 'function',
        function: {
          name: '_group_canary',
          description: 'x'.repeat(budget - measured + 1_000),
          parameters: { type: 'object', properties: {}, additionalProperties: false },
        },
      },
      permission: 'read',
      handler: async () => 'canary',
    });
    recordLazyGroupTool(group, '_group_canary');
    const grown = lazyGroupCosts(registry).charsByGroup.get(group) ?? 0;
    expect(grown).toBeGreaterThan(budget);
  });

  it("prints each group's members in load_tool_group as lazyGroupMembers returns them", () => {
    const registry = makeMaximalRegistry();
    const description = registry.get('load_tool_group')?.describe?.().function.description ?? '';
    const lines = description.split('\n').slice(1);
    expect(lines).toHaveLength(lazyGroupNames().length);
    for (const group of lazyGroupNames()) {
      const line = lines.find((l) => l.startsWith(`${group}: `));
      expect(line, `"${group}" is missing from load_tool_group's description`).toBeDefined();
      if (!line) continue;
      // The member list is the last parenthesised run; purposes may carry their
      // own parentheses (media's "headless" note), member names never do.
      const open = line.lastIndexOf('(');
      const members = line.slice(open + 1, -1).split(', ');
      expect(members, `"${group}" member list drift`).toEqual(lazyGroupMembers(group));
    }
  });

  it('keeps load_tool_group discovery under 760 estimated tokens', () => {
    const registry = makeMaximalRegistry();
    const description = registry.get('load_tool_group')?.describe?.().function.description ?? '';
    // CI has no model tokenizer. Use the measured ratio above, rounding up so
    // this remains a conservative character gate. The harness description is
    // smaller than the wire one the limit was derived from, so the wire figure
    // is asserted against the limit too: a shrinking harness measurement must
    // not let the derivation itself fall out of coverage.
    expect(Math.ceil(description.length / CHARS_PER_TOKEN_RATIO)).toBeLessThanOrEqual(
      LOAD_TOOL_GROUP_TOKEN_LIMIT,
    );
    expect(
      Math.ceil(LOAD_TOOL_GROUP_WIRE_CHARS / CHARS_PER_TOKEN_RATIO),
      `the wire-measured ${LOAD_TOOL_GROUP_WIRE_CHARS}-char description costs more than the ` +
        `${LOAD_TOOL_GROUP_TOKEN_LIMIT}-token limit; the limit was derived from that description, ` +
        `so it must still cover it at the current ratio`,
    ).toBeLessThanOrEqual(LOAD_TOOL_GROUP_TOKEN_LIMIT);
  });

  it('keeps every registered tool with tips under the total budget', () => {
    const registry = makeMaximalRegistry();
    const chars = totalRegisteredCharCount(registry);
    expect({
      chars,
      budget: TOTAL_ADVERTISED_CHAR_BUDGET,
      message:
        chars > TOTAL_ADVERTISED_CHAR_BUDGET
          ? `The full registered tool schema is ${chars} chars, over the ` +
            `${TOTAL_ADVERTISED_CHAR_BUDGET}-char budget. ` +
            `(1) merge the new tool into a family tool with an operation enum, or (2) scope it ` +
            `by model/conversation so it is not advertised to every model. Raising the budget ` +
            `without one of those requires a note in CHANGES.md stating why.`
          : '',
    }).toMatchObject({ chars, budget: TOTAL_ADVERTISED_CHAR_BUDGET });
    expect(chars).toBeLessThanOrEqual(TOTAL_ADVERTISED_CHAR_BUDGET);
  });

  it('fails the total budget when the catalog grows (the gate bites)', () => {
    const registry = makeMaximalRegistry();
    const headroom = TOTAL_ADVERTISED_CHAR_BUDGET - totalRegisteredCharCount(registry);
    registry.register({
      definition: {
        type: 'function',
        function: {
          name: '_total_canary',
          description: 'x'.repeat(headroom + 1_000),
          parameters: { type: 'object', properties: {}, additionalProperties: false },
        },
      },
      permission: 'read',
      handler: async () => 'canary',
    });
    expect(totalRegisteredCharCount(registry)).toBeGreaterThan(TOTAL_ADVERTISED_CHAR_BUDGET);
  });

  it('moves the FORGE_TOOLS tips rows into the measured descriptions', () => {
    const registry = makeMaximalRegistry();
    const defs = eagerAdvertisedDefinitions(registry, { eagerGroups: DEFAULT_EAGER_GROUPS });
    const bullets = toolTipBullets();
    const shellRows = bullets.get('shell');
    expect(shellRows, 'the shipped tips table must carry a shell row').toBeTruthy();
    const shellDef = defs.find((d) => d.function.name === 'shell');
    expect(shellDef, 'shell is in the eager set').toBeDefined();
    expect(shellDef?.function.description).toContain('Known mistakes:');
    // A canary row from the table shows up inside the measured string, so the
    // gate cannot pass on a set `withToolTips` never ran over.
    const firstRow = shellRows?.[0] ?? '';
    expect(shellDef?.function.description).toContain(firstRow.slice(0, 40));
  });

  it('tool_groups.schemas_in_result keeps a loaded group out of the advertised set', () => {
    const registry = makeMaximalRegistry();
    const conversationId = 'lane-a-budget-test';
    const opts = { eagerGroups: DEFAULT_EAGER_GROUPS };
    const base = eagerAdvertisedDefinitions(registry, opts);
    // A group loaded with the flag off joins the tool list ...
    registry.lazyToolGroups?.activateLazyGroup(conversationId, 'notebook');
    const loaded = eagerAdvertisedDefinitions(registry, { ...opts, conversationId });
    expect(loaded).toHaveLength(base.length + 2);
    // ... while one loaded with the flag on advertises nothing: its schemas ride
    // in the load result, so the tools array a chat pays stays the same.
    registry.lazyToolGroups?.activateLazyGroup(conversationId, 'files', { schemasInResult: true });
    const resultSchema = eagerAdvertisedDefinitions(registry, { ...opts, conversationId });
    expect(resultSchema.map((d) => d.function.name)).toEqual(loaded.map((d) => d.function.name));
  });

  // Edge cases from the plan's acceptance table, covered or named:
  // - Non-Windows platform: covered — every measurement above forces win32, and
  //   `maximalConfig()` pins `exec.shell` to bash, so the set is host-independent.
  // - `tool_groups.schemas_in_result` on: covered by the test above (a chat with
  //   no loaded groups pays the same set; loaded groups stay out of the list).
  // - `skills.enabled: false`: unaffected — `load_skill` is eager, so dropping
  //   it only shrinks every measured set; a ceiling cannot be tripped by less.
  // - agent_bus off: unaffected — the agent_bus-gated tools leave the registry,
  //   so the eager set shrinks and the `agents` group may lose its members (a
  //   group with no members is not in `lazyGroupNames()` and needs no entry).
  // - No memories: unaffected — the memory tools' schemas do not read the store;
  //   stored memories shape the turn-context block, which is not tool schema.
});
