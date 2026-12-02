/**
 * The trust switches a fresh install asks for — the one place their labels,
 * their Step 0 question and the config keys they turn on are written down.
 *
 * Owner's decision (2026-11-20, partly reversed 2026-12-01): these ship off in
 * the starter configs (`StarterConfig.ts`, `config/starter/*.yaml`), and the
 * setup agent (AI_SETUP.md Step 0) asks for each one and turns on exactly what
 * the user picks. A switch marked `defaultOn` is the exception: it ships `true`
 * and setup writes `false` only when the user was offered it and left it
 * unticked. `control_server` is not here: it stays on, loopback-only and
 * token-protected, because the setup checks themselves use it.
 *
 * `question` is which Step 0 question the switch is offered in (3 coding
 * agents, 4 PC control, 5 file actions). `configKeys` are dotted paths inside
 * the Forge config; `crossSessionInbound` and `globalNote` are absent because
 * they are not config keys — they write `~/.claude/settings.json` and
 * `~/.claude/CLAUDE.md`.
 *
 * `wizardSwitchQuestions` and `applyTrustPicks` are the same questions for the
 * fallback wizard (`src/sidebar/FirstRunWizard.ts`, for a user with no coding
 * agent): the same wording, the same keys, minus the switches no config file
 * can hold. `test/unit/TrustSwitches.test.ts` pins this table whole, checks every key in
 * `STARTER_OFF_KEYS` really is false in every starter, checks every `defaultOn`
 * switch reads `true` there, and checks each
 * `- **label**: description` line appears verbatim in `AI_SETUP.md`, so the
 * guide and the data cannot drift apart.
 */
import type { ForgeConfig } from './types';

export type TrustSwitch = {
  id: string;
  question: 3 | 4 | 5;
  label: string;
  description: string;
  /** The wizard pop-up shows one line: a short form when `description` is longer than 80 characters. */
  wizardDetail?: string;
  configKeys: readonly string[];
  /** True when the key ships `true` in every starter config, so
   *  `STARTER_OFF_KEYS` must not claim it is off. */
  defaultOn?: true;
  /** True when Step 0 marks this choice "(Recommended)" and the fallback
   *  wizard starts it picked. Independent of `defaultOn`: a recommended pick
   *  still writes its key only when the user leaves it picked, while a
   *  `defaultOn` key is `true` even when nobody was asked. */
  pickedByDefault?: true;
};

export const TRUST_SWITCHES: readonly TrustSwitch[] = [
  {
    id: 'agentBus',
    question: 3,
    label: 'Talk to Forge',
    description:
      'Your coding agents on this PC can message Forge chats and read the replies (local only, password-protected). Forge adds a short section about this to AGENTS.md / CLAUDE.md in every workspace you open, never to a file your git repository commits, and removes it when you turn this off or uninstall Forge. The next two need this one.',
    wizardDetail: 'Coding agents can message Forge chats. Adds a note to AGENTS.md / CLAUDE.md.',
    configKeys: ['agent_bus.enabled'],
    pickedByDefault: true,
  },
  {
    id: 'crossSessionInbound',
    question: 3,
    label: "Run Forge's messages without asking",
    description:
      'Messages from Forge and other sessions can start work in Claude Code with no approval prompt.',
    configKeys: [],
  },
  {
    id: 'globalNote',
    question: 3,
    label: 'Global note',
    description:
      "Add Forge's note to your global CLAUDE.md / AGENTS.md so your agents can reach Forge from any folder.",
    configKeys: [],
  },
  {
    id: 'delegate',
    question: 3,
    label: 'Hand tasks over',
    description:
      "Forge's model can hand work to your other models and to Claude Code / Codex (Claude Code and Codex use your subscription).",
    wizardDetail: "Forge's model can hand work to your other models and to Claude Code / Codex.",
    configKeys: ['permissions.agents.delegate'],
    defaultOn: true,
    pickedByDefault: true,
  },
  {
    id: 'browser',
    question: 4,
    label: 'Browser',
    description:
      'Open pages in a separate Chrome/Edge window and click and type. Asks before each new website.',
    wizardDetail: 'Open pages in a separate Chrome/Edge window. Asks before each new website.',
    configKeys: ['permissions.browser.enabled'],
  },
  {
    id: 'desktop',
    question: 4,
    label: 'Desktop',
    description: 'Take screenshots and use the mouse and keyboard.',
    configKeys: ['permissions.desktop.enabled'],
  },
  {
    id: 'jobs',
    question: 4,
    label: 'Scheduled jobs',
    description: 'Run tasks on a schedule, including waking the PC.',
    configKeys: ['jobs.enabled'],
  },
  {
    id: 'jobsCliAgents',
    question: 4,
    label: 'Jobs may run Claude Code / Codex',
    description:
      'A scheduled job can start your coding agent. Picking this also turns scheduled jobs on.',
    wizardDetail: 'A scheduled job can start your coding agent. Also turns scheduled jobs on.',
    configKeys: ['jobs.enabled', 'jobs.allow_cli_agents'],
  },
  {
    id: 'fsDelete',
    question: 5,
    label: 'Delete files',
    description: 'Each delete still shows an approval card.',
    configKeys: ['permissions.fs.delete'],
    pickedByDefault: true,
  },
  {
    id: 'gitWrite',
    question: 5,
    label: 'Git commit',
    description: 'Each commit still shows an approval card.',
    configKeys: ['permissions.git.write'],
    pickedByDefault: true,
  },
];

/**
 * Every config key that must read `false` in a starter config. Derived from
 * `TRUST_SWITCHES` so a new switch is checked without editing the check, minus
 * any switch marked `defaultOn` (those ship `true` — `STARTER_ON_KEYS` names
 * them), plus `remote.enabled`: Telegram is a Step 0 extra (question 6), so
 * remote ships off without being a switch of its own.
 */
export const STARTER_OFF_KEYS: readonly string[] = [
  ...new Set<string>([
    ...TRUST_SWITCHES.flatMap((switch_) => (switch_.defaultOn === true ? [] : switch_.configKeys)),
    'remote.enabled',
  ]),
];

/** Every config key that must read `true` in a starter config and in a config
 *  the wizard writes with the key absent: the switches whose default is on. */
export const STARTER_ON_KEYS: readonly string[] = [
  ...new Set<string>([
    ...TRUST_SWITCHES.flatMap((switch_) => (switch_.defaultOn === true ? switch_.configKeys : [])),
    // Not a switch of its own — `message_chat action=new` needs it, and a fresh
    // install gets it (AGENT_HANDOFF_SIMPLIFY_PLAN.md decision 2).
    'permissions.chats.new_chat',
  ]),
];

/** The Step 0 heading for each question, so the wizard asks in the setup
 *  agent's words instead of writing its own. */
const QUESTION_TITLES: Record<TrustSwitch['question'], string> = {
  3: 'What may Claude Code and Codex do with Forge?',
  4: 'What may Forge control on this PC?',
  5: 'Which file actions may Forge take in your workspace?',
};

/**
 * The switches the fallback wizard can turn on itself: those with config keys.
 * Q3's coding-agent switches are offered only when a coding agent was found.
 * `crossSessionInbound` and `globalNote` are missing on purpose — they write
 * `~/.claude/settings.json` and `~/.claude/CLAUDE.md`, which only the setup
 * agent does. A question left with nothing to offer is left out entirely.
 */
export function wizardSwitchQuestions(found: {
  claude: boolean;
  codex: boolean;
}): Array<{ question: TrustSwitch['question']; title: string; switches: TrustSwitch[] }> {
  const asked: TrustSwitch['question'][] = found.claude || found.codex ? [3, 4, 5] : [4, 5];
  const questions: Array<{
    question: TrustSwitch['question'];
    title: string;
    switches: TrustSwitch[];
  }> = [];
  for (const question of asked) {
    const switches = TRUST_SWITCHES.filter(
      (switch_) => switch_.question === question && switch_.configKeys.length > 0,
    );
    if (switches.length > 0)
      questions.push({ question, title: QUESTION_TITLES[question], switches });
  }
  return questions;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** Copy of `node` with `keys` set to `value`: every object on the path is
 *  copied, every object off it is shared with the input, and a missing
 *  intermediate becomes `{}`. The input is never touched. */
function withKeyValue(
  node: Record<string, unknown>,
  keys: readonly string[],
  value: boolean,
): Record<string, unknown> {
  const [first, ...rest] = keys;
  if (first === undefined) return node;
  if (rest.length === 0) return { ...node, [first]: value };
  const child = node[first];
  return { ...node, [first]: withKeyValue(isRecord(child) ? child : {}, rest, value) };
}

/**
 * Turn on every config key of the picked switches; nothing else changes. The
 * input config is not mutated: each object the result changes is a copy, so a
 * caller can still read the config it passed in. An id the table does not hold
 * is refused rather than ignored — a silently dropped pick is a switch the
 * user asked for and never got.
 */
export function applyTrustPicks(config: ForgeConfig, pickedIds: readonly string[]): ForgeConfig {
  // A switch names its key as a dot-path string, so the copy is walked as an
  // untyped record and asserted back to `ForgeConfig` on the way out.
  let next = { ...config } as Record<string, unknown>;
  for (const id of pickedIds) {
    const switch_ = TRUST_SWITCHES.find((entry) => entry.id === id);
    if (!switch_) throw new Error(`unknown trust switch: ${id}`);
    for (const key of switch_.configKeys) next = withKeyValue(next, key.split('.'), true);
  }
  return next as ForgeConfig;
}

/**
 * Write `false` for every switch whose default is ON, that the user was OFFERED
 * in setup, and that they did not pick. `applyTrustPicks` can only turn things
 * on, and a switch that ships `true` needs the opposite: an unticked
 * "Hand tasks over" has to land as `permissions.agents.delegate: false`, or the
 * starter's `true` stands and the user's no is silently ignored.
 *
 * Only `defaultOn` switches are written. Every other switch already defaults
 * off, so leaving it absent IS the user's no, and writing `false` there would
 * turn "the owner never mentioned it" into "the owner denied it" — which the
 * `permissionsSuppressedByBlock` warning reads as a decision.
 */
export function applyTrustDeclines(
  config: ForgeConfig,
  offeredIds: readonly string[],
  pickedIds: readonly string[],
): ForgeConfig {
  // Same dot-path walk as `applyTrustPicks`: untyped in, asserted out.
  let next = { ...config } as Record<string, unknown>;
  const picked = new Set(pickedIds);
  for (const id of offeredIds) {
    if (picked.has(id)) continue;
    const switch_ = TRUST_SWITCHES.find((entry) => entry.id === id);
    if (!switch_ || switch_.defaultOn !== true) continue;
    for (const key of switch_.configKeys) next = withKeyValue(next, key.split('.'), false);
  }
  return next as ForgeConfig;
}
