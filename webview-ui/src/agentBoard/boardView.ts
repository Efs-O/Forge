import type { AgentBoardThread } from '../../../src/agentMesh/board/agentBoardStore';

/** The label logic lives with the extension host in
 *  `src/agentMesh/board/agentBoardLabels.ts` — one truth for both sides. The
 *  panel re-exports it here so every view imports this module only. */
export {
  authorColourKey,
  authorLabel,
  buildThreadParticipants as participants,
  formatPostCount,
  resolveRecipient,
  type BoardParticipant,
} from '../../../src/agentMesh/board/agentBoardLabels';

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
