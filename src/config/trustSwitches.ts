/** Canonical fresh-install trust switches: labels, setup questions, and config
 * keys. Setup enables only selected switches; `defaultOn` controls starter
 * values. `control_server` remains loopback-only and token-protected. Non-config
 * switches target user files; the fallback wizard reuses these questions.
 */
import type { ForgeConfig } from './types';
import { AgentBusConfigSchema } from './agentBusSchema';
import { JobsConfigSchema } from './jobsSchema';
import { PermissionsSchema } from './permissionsSchema';

/** Every config key a trust switch turns on. The setter table below is keyed by it. */
type TrustConfigKey =
  | 'agent_bus.enabled'
  | 'permissions.agents.delegate'
  | 'permissions.browser.enabled'
  | 'permissions.desktop.enabled'
  | 'jobs.enabled'
  | 'jobs.allow_cli_agents'
  | 'permissions.fs.delete'
  | 'permissions.git.write';

export type TrustSwitch = {
  id: string;
  question: 3 | 4 | 5;
  label: string;
  description: string;
  /** The wizard pop-up shows one line: a short form when `description` is longer than 80 characters. */
  wizardDetail?: string;
  configKeys: readonly TrustConfigKey[];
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

/**
 * Each setter returns a copy of `config` with one key changed. The block that
 * holds the key is parsed by its own schema, which types it complete: `ForgeConfig`
 * types `agent_bus`, `jobs` and `permissions` as possibly absent, so a plain
 * spread cannot. Parsing a block touches no other top-level key, and never
 * hydrates `agent_links` (a block with a schema default, a `config.yaml` key
 * since plan §3.1) or `llama_server` (the owner's `policy.yaml` block): either
 * would reach the written file as a default nobody asked for. Every other key is
 * shared with the input.
 */
type TrustKeySetter = (config: ForgeConfig, value: boolean) => ForgeConfig;

const TRUST_KEY_SETTERS: Record<TrustConfigKey, TrustKeySetter> = {
  'agent_bus.enabled': (config, value) => ({
    ...config,
    agent_bus: AgentBusConfigSchema.parse({ ...config.agent_bus, enabled: value }),
  }),
  'permissions.agents.delegate': (config, value) => ({
    ...config,
    permissions: PermissionsSchema.parse({
      ...config.permissions,
      agents: { ...config.permissions?.agents, delegate: value },
    }),
  }),
  'permissions.browser.enabled': (config, value) => ({
    ...config,
    permissions: PermissionsSchema.parse({
      ...config.permissions,
      browser: { ...config.permissions?.browser, enabled: value },
    }),
  }),
  'permissions.desktop.enabled': (config, value) => ({
    ...config,
    permissions: PermissionsSchema.parse({
      ...config.permissions,
      desktop: { ...config.permissions?.desktop, enabled: value },
    }),
  }),
  'jobs.enabled': (config, value) => ({
    ...config,
    jobs: JobsConfigSchema.parse({ ...config.jobs, enabled: value }),
  }),
  'jobs.allow_cli_agents': (config, value) => ({
    ...config,
    jobs: JobsConfigSchema.parse({ ...config.jobs, allow_cli_agents: value }),
  }),
  'permissions.fs.delete': (config, value) => ({
    ...config,
    permissions: PermissionsSchema.parse({
      ...config.permissions,
      fs: { ...config.permissions?.fs, delete: value },
    }),
  }),
  'permissions.git.write': (config, value) => ({
    ...config,
    permissions: PermissionsSchema.parse({
      ...config.permissions,
      git: { ...config.permissions?.git, write: value },
    }),
  }),
};

/**
 * Turn on every config key of the picked switches; nothing else changes. The
 * input config is not mutated: each object the result changes is a copy, so a
 * caller can still read the config it passed in. An id the table does not hold
 * is refused rather than ignored — a silently dropped pick is a switch the
 * user asked for and never got.
 */
export function applyTrustPicks(config: ForgeConfig, pickedIds: readonly string[]): ForgeConfig {
  let next = config;
  for (const id of pickedIds) {
    const switch_ = TRUST_SWITCHES.find((entry) => entry.id === id);
    if (!switch_) throw new Error(`unknown trust switch: ${id}`);
    for (const key of switch_.configKeys) next = TRUST_KEY_SETTERS[key](next, true);
  }
  return next;
}

/** Record explicit declines only for offered switches that default on; other switches remain unset. */
export function applyTrustDeclines(
  config: ForgeConfig,
  offeredIds: readonly string[],
  pickedIds: readonly string[],
): ForgeConfig {
  let next = config;
  const picked = new Set(pickedIds);
  for (const id of offeredIds) {
    if (picked.has(id)) continue;
    const switch_ = TRUST_SWITCHES.find((entry) => entry.id === id);
    if (!switch_ || switch_.defaultOn !== true) continue;
    for (const key of switch_.configKeys) next = TRUST_KEY_SETTERS[key](next, false);
  }
  return next;
}
