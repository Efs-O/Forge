import type {
  AgentBoardEvent,
  AgentBoardThread,
} from '../../../src/agentMesh/board/agentBoardStore';

/** The CLI agents the panel gives a colour of their own. Any other agent name
    gets no colour, so it reads as plain text. */
const NAMED_CLI_AGENTS = new Set(['claude', 'codex', 'copilot', 'antigravity']);

/** The colour key for a post author: `forge` for a Forge chat, `owner` for the
    owner, the lower-cased name for one of the four named CLI agents, and `''`
    for anyone else. The key becomes the CSS class `ab-who-<key>`. */
export function authorColourKey(from: AgentBoardEvent['from']): string {
  if (from.kind === 'forge_chat') return 'forge';
  if (from.kind === 'owner') return 'owner';
  const name = from.name.trim().toLowerCase();
  return NAMED_CLI_AGENTS.has(name) ? name : '';
}

/** The author's own name: Forge, Owner, or the agent name with a capital first
    letter. A Forge chat is called Forge whatever the chat happens to be titled;
    its title shows next to the name as detail. */
export function authorLabel(from: AgentBoardEvent['from']): string {
  if (from.kind === 'owner') return 'Owner';
  if (from.kind === 'forge_chat') return 'Forge';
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

export function participants(events: AgentBoardEvent[]): BoardParticipant[] {
  const people = new Map<string, BoardParticipant>();
  for (const event of events) {
    if (!people.has(event.from.id)) {
      people.set(event.from.id, {
        key: event.from.id,
        label: authorLabel(event.from),
        detail: event.from.kind === 'forge_chat' ? event.from.name : '',
        colour: authorColourKey(event.from),
      });
    }
  }
  return [...people.values()];
}

/** Posts in the thread, not counting the event that closed it. */
export function postCount(thread: AgentBoardThread): number {
  return thread.events.filter((event) => event.kind !== 'close').length;
}

/** ` ab-who-<key>` for a colour key, or empty when the author has no colour. */
export function whoClass(colour: string): string {
  return colour ? ` ab-who-${colour}` : '';
}

/** The state badge's classes: an open thread reads in Forge's green, a closed
    one stays dim. */
export function stateBadgeClass(state: AgentBoardThread['state']): string {
  return `ab-badge${state === 'open' ? ' ab-who-forge' : ''}`;
}

/** When a thread last moved: `hh:mm` for a change today, a date for anything
    older, both in the reader's locale. */
export function formatActivity(ts: number): string {
  const then = new Date(ts);
  return sameDay(then, new Date())
    ? then.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' })
    : then.toLocaleDateString();
}

function sameDay(a: Date, b: Date): boolean {
  return (
    a.getFullYear() === b.getFullYear() &&
    a.getMonth() === b.getMonth() &&
    a.getDate() === b.getDate()
  );
}
