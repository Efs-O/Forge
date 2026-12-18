/**
 * Agent board shared labels — one truth for who posted, what they are called,
 * and what colour they wear. Pure TypeScript (no Node built-ins) so both
 * `src/` and `webview-ui/` can import it; the store types are type-only.
 */
import type { AgentBoardEvent } from './agentBoardStore';
import { stripHeadingMarker } from '../../chat/conversationTitle';

/** The four CLI agent names, as a union for callers that need the type. */
export type CliAgentName = 'claude' | 'codex' | 'copilot' | 'antigravity';

/** The named CLI agents; any other agent name gets no colour and reads as plain text. */
export const NAMED_CLI_AGENTS = new Set(['claude', 'codex', 'copilot', 'antigravity']);

/** Whether a name is one of the four CLI agents; narrows for callers that need the union. */
export function isCliAgentName(name: string): name is CliAgentName {
  return NAMED_CLI_AGENTS.has(name);
}

/** A `to:` value naming a CLI session: `claude|codex|copilot|antigravity:<sessionId>`. */
export const CLI_TARGET = /^(claude|codex|copilot|antigravity):/u;

/**
 * The colour key for a post author: `forge` for a Forge chat, `owner` for the
 * owner, the lower-cased name for one of the four named CLI agents, and `''`
 * for anyone else. The key becomes the CSS class `ab-who-<key>`.
 */
export function authorColourKey(from: AgentBoardEvent['from']): string {
  if (from.kind === 'forge_chat') return 'forge';
  if (from.kind === 'owner') return 'owner';
  if (from.kind === 'system') return '';
  const name = from.name.trim().toLowerCase();
  return NAMED_CLI_AGENTS.has(name) ? name : '';
}

/**
 * The author's own name: Forge, Owner, or the agent name with a capital first
 * letter. A Forge chat is called Forge whatever the chat happens to be titled;
 * its title shows next to the name as detail.
 */
export function authorLabel(from: AgentBoardEvent['from']): string {
  if (from.kind === 'owner') return 'Owner';
  if (from.kind === 'forge_chat') return 'Forge';
  if (from.kind === 'system') return 'System';
  return from.name.length > 0 ? from.name.charAt(0).toUpperCase() + from.name.slice(1) : from.name;
}

/** One entry per distinct author, in the order they first posted. */
export interface BoardParticipant {
  key: string;
  label: string;
  /** The chat title behind a Forge post; empty for anyone else. */
  detail: string;
  /** Colour key from `authorColourKey`, empty when the author has none. */
  colour: string;
}

/**
 * The two `message_chat` tell headers a collapsed title can start with: the
 * current `📨 Message from <title> (id <id>):` (U+1F4E8) and the persisted
 * legacy `[message_chat from #<n> "<title>" (id <id>)]`. Both are cut off,
 * leaving whatever text followed the header.
 */
const TELL_HEADER = /^📨 Message from .+? \(id [^)]*\):\s*/u;
const LEGACY_TELL_HEADER = /^\[message_chat from #\d+ "(?:[^"\\]|\\.)*" \(id .+\)\]\s*/u;

/** Strip one surrounding `**` or `__` bold wrapper, keeping the inner text. */
function stripBoldWrapper(title: string): string {
  const bold = /^\*\*(.+)\*\*$/u.exec(title);
  if (bold) return bold[1].trim();
  const underscore = /^__(.+)__$/u.exec(title);
  return underscore ? underscore[1].trim() : title;
}

/**
 * A title that renders cleanly on one line: whitespace collapsed, a leading
 * `message_chat` tell header cut off, an ATX heading marker dropped, and one
 * surrounding bold wrapper stripped.
 */
export function cleanDisplayTitle(raw: string): string {
  let title = raw.trim().replace(/\s+/gu, ' ');
  title = title.replace(TELL_HEADER, '');
  title = title.replace(LEGACY_TELL_HEADER, '');
  title = stripHeadingMarker(title);
  return stripBoldWrapper(title);
}

/**
 * Every distinct author of one thread, in first-post order. CLI sessions
 * sharing one agent name (compared case-insensitively) are told apart as
 * `Antigravity #1`, `Antigravity #2` … in first-post order; a lone session
 * keeps its plain name. Forge chats carry their cleaned chat title as detail.
 */
export function buildThreadParticipants(events: AgentBoardEvent[]): BoardParticipant[] {
  const people = new Map<string, BoardParticipant>();
  const sessionsByName = new Map<string, BoardParticipant[]>();
  for (const event of events) {
    const from = event.from;
    if (people.has(from.id)) continue;
    // A name carries no whitespace of its own: the label, the detail and the
    // grouping below all read the trimmed name.
    const name = from.name.trim();
    const person: BoardParticipant = {
      key: from.id,
      label: authorLabel({ ...from, name }),
      detail: from.kind === 'forge_chat' ? cleanDisplayTitle(name) : '',
      colour: authorColourKey(from),
    };
    people.set(from.id, person);
    if (from.kind === 'cli_agent') {
      const groupKey = name.toLowerCase();
      const group = sessionsByName.get(groupKey) ?? [];
      group.push(person);
      sessionsByName.set(groupKey, group);
    }
  }
  for (const group of sessionsByName.values()) {
    if (group.length < 2) continue;
    group.forEach((person, index) => {
      person.label = `${person.label} #${index + 1}`;
    });
  }
  return [...people.values()];
}

/** One `→` recipient as the post header shows it: name, detail, colour key. */
export interface ResolvedRecipient {
  label: string;
  detail: string;
  colour: string;
}

/**
 * Resolve a post's `to` value to what the reader sees: the owner first, then
 * the thread's own participants by key, then any known chat by id — open or
 * archived, its cleaned title as detail — then a CLI session key as the
 * agent's capitalised name, and finally the raw value for anything unknown.
 */
export function resolveRecipient(
  to: string,
  participants: readonly BoardParticipant[],
  chatTitles?: Record<string, string>,
): ResolvedRecipient {
  if (to === 'owner') return { label: 'Owner', detail: '', colour: 'owner' };
  const person = participants.find((candidate) => candidate.key === to);
  if (person) return { label: person.label, detail: person.detail, colour: person.colour };
  const title = chatTitles?.[to];
  if (typeof title === 'string')
    return { label: 'Forge', detail: cleanDisplayTitle(title), colour: 'forge' };
  const cli = CLI_TARGET.exec(to);
  if (cli)
    return { label: cli[1].charAt(0).toUpperCase() + cli[1].slice(1), detail: '', colour: cli[1] };
  return { label: to, detail: '', colour: '' };
}

/** The post count's plural: `1 post` for one, `N posts` for any other count. */
export function formatPostCount(count: number): string {
  return count === 1 ? '1 post' : `${count} posts`;
}
