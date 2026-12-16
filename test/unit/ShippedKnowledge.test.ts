/**
 * Shipped knowledge (docs/plans/SHIPPED_KNOWLEDGE_PLAN.md, lane 1): every lesson the
 * plan marked for shipped text is pinned here by one anchor phrase, read from the
 * file that actually goes into the VSIX.
 *
 * An anchor phrase, not a whole line: skill prose rewraps as it is edited, and a
 * pinned line would freeze the wrap rather than the rule. Whitespace is collapsed
 * before matching, so the phrase itself is what has to survive — enough that
 * deleting or rewording the rule fails here instead of reaching a user.
 *
 * Only `resources/**` is anchored. `docs/**` never reaches an install, and
 * `src/agentMesh/bus/agentNote.md` shrinks in lane 2, so a phrase from either would
 * certify text that ships to nobody. `A45` is the plan's own private row
 * (tool-building lessons stay in the repo), so it is not listed.
 */
import * as fs from 'fs';
import * as path from 'path';
import { describe, expect, it } from 'vitest';
import { parse as parseYaml } from 'yaml';

const root = path.resolve(__dirname, '..', '..');

// The lane rules moved out of the CLI manifest into the shared body beside it, so the
// manifest could carry the `forge.sh` verbs and a Forge chat could read the same
// rules: the lesson anchors below are rule text, so they read the body. The body ships
// once, under the root a Forge chat loads, and `agentSkillInstall.ts` hoists it into
// the installed CLI skill folder.
const LOCAL_AGENTS = 'resources/skills/forge-local-agents/references/LOCAL_AGENTS.md';
const BUS_SKILL = 'resources/agent-skills/forge-agent-bus/SKILL.md';
// The nine stages moved out of the CLI manifest into `PIPELINE.md`, the same single
// shared body: the lesson anchors below are stage text, so they read it there.
const PIPELINE_BODY = 'resources/skills/forge-feature-pipeline/references/PIPELINE.md';
const STARTER = 'resources/instructions/FORGE.starter.md';

/** One lesson, the file that carries it, and the phrase that proves it is there. */
interface Pin {
  row: string;
  file: string;
  phrase: string;
}

/** Every plan row A1-A44 (A45 is private) and B1-B6. */
const PLAN_PINS: Pin[] = [
  { row: 'A1', file: LOCAL_AGENTS, phrase: 'plans, design questions and reviews stay with you' },
  { row: 'A2', file: LOCAL_AGENTS, phrase: 'Read that part first.' },
  {
    row: 'A3',
    file: LOCAL_AGENTS,
    phrase: 'pass on the untouched tree, or fail only for the defect the task fixes',
  },
  { row: 'A4', file: LOCAL_AGENTS, phrase: 'check whether your brief allowed that reading' },
  { row: 'A5', file: LOCAL_AGENTS, phrase: '"Other lane" part' },
  {
    row: 'A6',
    file: LOCAL_AGENTS,
    phrase: "Accept work against the plan's intent, not only the brief",
  },
  { row: 'A7', file: LOCAL_AGENTS, phrase: 'list what a changed check must still allow' },
  { row: 'A8', file: LOCAL_AGENTS, phrase: 'back to the lane that wrote it, with file and line' },
  {
    row: 'A9',
    file: LOCAL_AGENTS,
    phrase: 'One fresh chat per lane; never queue a lane behind another in one chat',
  },
  { row: 'A10', file: LOCAL_AGENTS, phrase: 'Re-review in the same chat under about 60% context' },
  { row: 'A11', file: LOCAL_AGENTS, phrase: 'reads the diff against the acceptance criteria' },
  { row: 'A12', file: LOCAL_AGENTS, phrase: 'A small model suits a short read-mostly task' },
  { row: 'A13', file: LOCAL_AGENTS, phrase: 'One chat beyond it slows every lane' },
  { row: 'A14', file: LOCAL_AGENTS, phrase: 'hand the next implementation to another CLI agent' },
  { row: 'A15', file: LOCAL_AGENTS, phrase: 'you are the implementer: do the work yourself' },
  { row: 'A16', file: LOCAL_AGENTS, phrase: 'asking only for hashes gets a jargon opening' },
  { row: 'A17', file: LOCAL_AGENTS, phrase: 'Unattended lanes cannot answer a card' },
  { row: 'A18', file: BUS_SKILL, phrase: 'the answer arrives as a cross-session message' },
  {
    row: 'A19',
    file: LOCAL_AGENTS,
    phrase: 'A task outside the repository runs from its own folder',
  },
  { row: 'A20', file: LOCAL_AGENTS, phrase: 'A second worktree only when files overlap' },
  { row: 'A21', file: LOCAL_AGENTS, phrase: 'copy the gitignored instruction files' },
  { row: 'A22', file: LOCAL_AGENTS, phrase: 'Never link `node_modules` into a worktree' },
  { row: 'A23', file: LOCAL_AGENTS, phrase: 'timeout at least 600 s' },
  { row: 'A24', file: LOCAL_AGENTS, phrase: 'One heavy gate at a time per machine' },
  { row: 'A25', file: LOCAL_AGENTS, phrase: "check the lock's process" },
  { row: 'A26', file: LOCAL_AGENTS, phrase: 'read the process list before you relaunch' },
  { row: 'A27', file: BUS_SKILL, phrase: 'needs `-s danger-full-access`' },
  { row: 'A28', file: LOCAL_AGENTS, phrase: 'Judge a run from its session log, not the chat view' },
  {
    row: 'A29',
    file: LOCAL_AGENTS,
    phrase: 'Rule out the tool first, then the build, then the model files',
  },
  { row: 'A30', file: LOCAL_AGENTS, phrase: 'weight quantization and key/value cache' },
  { row: 'A31', file: LOCAL_AGENTS, phrase: 'Never put a surprising result down to chance' },
  {
    row: 'A32',
    file: LOCAL_AGENTS,
    phrase: 'Per-chat context is the total divided by the slot count',
  },
  { row: 'A33', file: LOCAL_AGENTS, phrase: 'smaller pieces and a stated size limit' },
  {
    row: 'A34',
    file: LOCAL_AGENTS,
    phrase: 'read its cost and whether it needs the GPU',
  },
  {
    row: 'A35',
    file: LOCAL_AGENTS,
    phrase: 'Re-check an engine is idle in the same step that stops it',
  },
  {
    row: 'A36',
    file: LOCAL_AGENTS,
    phrase: "Loading another model, or editing the live config, ends the chat's own turn",
  },
  {
    row: 'A37',
    file: LOCAL_AGENTS,
    phrase: 'A watcher beside a long GPU job wakes a turn that loads the chat model back',
  },
  { row: 'A38', file: BUS_SKILL, phrase: 'Two entries on one port' },
  {
    row: 'A39',
    file: LOCAL_AGENTS,
    phrase: 'A repeating model mistake is not fixed by a longer brief',
  },
  {
    row: 'A40',
    file: BUS_SKILL,
    phrase: 'Approval rules and permission settings are two different things',
  },
  { row: 'A41', file: BUS_SKILL, phrase: 'the owner approves every edit' },
  { row: 'A42', file: LOCAL_AGENTS, phrase: '"stop here if this fails"' },
  {
    row: 'A43',
    file: LOCAL_AGENTS,
    phrase: 'Naming files in a commit takes their whole working-tree content',
  },
  {
    row: 'A44',
    file: LOCAL_AGENTS,
    phrase: '`GIT_AUTHOR_*` alone is not enough, and a runner may have no global identity',
  },
  { row: 'B1', file: STARTER, phrase: 'when you do switch approach, say so first' },
  { row: 'B2', file: STARTER, phrase: 'A new export needs a caller in the same commit' },
  { row: 'B3', file: STARTER, phrase: 'A tool call cut off mid-write is not a failure' },
  {
    row: 'B4',
    file: STARTER,
    phrase: 'Never raise a baseline, a lint ceiling or a coverage floor',
  },
  { row: 'B5', file: STARTER, phrase: 'No tight sleeps in tests' },
  { row: 'B6', file: STARTER, phrase: 'read its cost in `list_agent_targets`' },
];

/** Lessons the map report marked NEW (no plan row) that this lane shipped. */
const MAP_PINS: Pin[] = [
  { row: 'map139', file: PIPELINE_BODY, phrase: 'amended or folded into it' },
  { row: 'map142', file: PIPELINE_BODY, phrase: 'names your machine to every reader' },
  { row: 'map307', file: PIPELINE_BODY, phrase: 'cancels the sibling jobs' },
  { row: 'map458', file: PIPELINE_BODY, phrase: 'after the last fix of the batch' },
  {
    row: 'map479',
    file: PIPELINE_BODY,
    phrase: 'use the feature once for real before the tag is pushed',
  },
  // 2026-12-16 lane: a board post before packaging kept two agents from building
  // the same VSIX, and a local test rebuild between releases should reuse the
  // version on purpose.
  {
    row: 'map-board-notice',
    file: PIPELINE_BODY,
    phrase: '**Shared steps go on the board first.**',
  },
  {
    row: 'map-notice-not-round',
    file: PIPELINE_BODY,
    phrase: 'the post is a notice, not a consent round',
  },
  {
    row: 'map-reuse-version',
    file: PIPELINE_BODY,
    phrase: '**A local test build may reuse the version; a release never does.**',
  },
  {
    row: 'map60',
    file: BUS_SKILL,
    phrase: 'Never retry a failed relay through the same stale link',
  },
  { row: 'map61', file: BUS_SKILL, phrase: "already your current turn's prompt id" },
  { row: 'map62', file: BUS_SKILL, phrase: 'between 1 byte and 50 MB' },
  { row: 'map63', file: BUS_SKILL, phrase: 'answers `unknown`, not failure' },
  { row: 'map64', file: BUS_SKILL, phrase: 'read it again before you acknowledge' },
  { row: 'map188', file: BUS_SKILL, phrase: '`--new` is for a new lane' },
  { row: 'map189', file: BUS_SKILL, phrase: 'is a reason to `steer`, not to start over' },
  { row: 'map194', file: BUS_SKILL, phrase: 'Report the reply you read back, not the receipt' },
  { row: 'map201', file: BUS_SKILL, phrase: 'outbox/<id>-reply.md' },
  { row: 'map393', file: BUS_SKILL, phrase: 'memories/<workspace-folder>' },
  {
    row: 'map463',
    file: BUS_SKILL,
    phrase: 'For `copilot` there is more - also turn off its built-in MCP servers',
  },
  // The note sentence lane 2 deletes ("that means agents other than you can act
  // in this workspace") has to land somewhere before the note shrinks: the bus
  // skill is where a CLI agent reads it, together with the verb that shows who.
  { row: 'note395', file: BUS_SKILL, phrase: 'Other agents may be working in this same folder' },
];

const PINS: Pin[] = [...PLAN_PINS, ...MAP_PINS];

/** Every `resources/<root>/<folder>/SKILL.md`, with the folder it lives in. */
function skillFolders(relRoot: string): { rel: string; folder: string }[] {
  const dir = path.join(root, relRoot);
  return fs
    .readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && fs.existsSync(path.join(dir, entry.name, 'SKILL.md')))
    .map((entry) => ({ rel: `${relRoot}/${entry.name}/SKILL.md`, folder: entry.name }));
}

/** Line wraps carry no meaning here; collapse them so only the phrase is pinned. */
function collapse(text: string): string {
  return text.replace(/\s+/g, ' ');
}

function read(rel: string): string {
  return collapse(fs.readFileSync(path.join(root, rel), 'utf8'));
}

describe('shipped knowledge (docs/plans/SHIPPED_KNOWLEDGE_PLAN.md lane 1)', () => {
  it('anchors every plan row that is not private: A1-A44 and B1-B6', () => {
    const expected = [
      ...Array.from({ length: 44 }, (_, i) => `A${i + 1}`),
      ...Array.from({ length: 6 }, (_, i) => `B${i + 1}`),
    ];
    expect(PLAN_PINS.map((pin) => pin.row).sort()).toEqual(expected.sort());
  });

  it('anchors each lesson in a file that ships', () => {
    for (const pin of PINS) {
      expect(pin.file.startsWith('resources/'), `${pin.row}: ${pin.file} is not shipped text`).toBe(
        true,
      );
      expect(fs.existsSync(path.join(root, pin.file)), `${pin.row}: ${pin.file} missing`).toBe(
        true,
      );
    }
  });

  for (const pin of PINS) {
    it(`keeps ${pin.row} in ${pin.file}`, () => {
      expect(read(pin.file), `${pin.row}: "${pin.phrase}" is no longer in ${pin.file}`).toContain(
        collapse(pin.phrase),
      );
    });
  }

  it('never anchors the agent note or the local docs pile', () => {
    // The note is what lane 2 shrinks, and `docs/**` is gitignored: an anchor in
    // either would pass while the lesson ships to nobody.
    const offenders = PINS.filter(
      (pin) => pin.file.startsWith('docs/') || pin.file.includes('agentNote.md'),
    ).map((pin) => pin.row);
    expect(offenders).toEqual([]);
  });

  it('has no duplicate row id, so a dropped lesson cannot hide behind a second entry', () => {
    const rows = PINS.map((pin) => pin.row);
    expect(new Set(rows).size).toBe(rows.length);
  });

  it('has frontmatter a real YAML parser accepts, in every shipped skill folder', () => {
    // Claude Code and Codex read these files with a YAML parser, not Forge's
    // tolerant one. To that parser a plain scalar holding ": " is a nested
    // mapping, so the line does not parse and the skill the catalog listed never
    // loads — which only shows up as an agent that silently has no skill. `yaml`
    // is a shipped dependency, so this is the parser the reader already carries.
    const folders = [
      ...skillFolders('resources/agent-skills'),
      ...skillFolders('resources/skills'),
    ];
    expect(folders.length).toBeGreaterThan(10);
    for (const { rel, folder } of folders) {
      const raw = fs.readFileSync(path.join(root, rel), 'utf8');
      const close = raw.indexOf('\n---\n', 3);
      expect(close, `${rel}: no closed frontmatter fence`).toBeGreaterThan(0);
      let error = '';
      let doc: unknown;
      try {
        doc = parseYaml(raw.slice(4, close));
      } catch (thrown) {
        error = String(thrown instanceof Error ? thrown.message : thrown).split('\n')[0];
      }
      expect(error, `${rel}: the frontmatter is not valid YAML`).toBe('');
      const fields = (typeof doc === 'object' && doc !== null ? doc : {}) as Record<
        string,
        unknown
      >;
      const name = typeof fields.name === 'string' ? fields.name : '';
      const description = typeof fields.description === 'string' ? fields.description : '';
      expect(name.trim(), `${rel}: name is missing, not a string, or not the folder`).toBe(folder);
      expect(
        description.trim().length,
        `${rel}: description is missing, not a string, or empty`,
      ).toBeGreaterThan(0);
    }
  });
});
