import type { Dispatch, KeyboardEvent, SetStateAction } from 'react';
import type { SlashCommand } from '../slashCommands';

/**
 * Move the highlight to the next command that can actually be run, wrapping in
 * `direction`. Returns `from` when nothing in the list is runnable, so the
 * caller never lands on an index that Enter would ignore.
 */
export function step(
  commands: SlashCommand[],
  runnable: (cmd: SlashCommand) => boolean,
  from: number,
  direction: 1 | -1,
): number {
  const count = commands.length;
  for (let hop = 1; hop <= count; hop++) {
    const next = (from + direction * hop + count * count) % count;
    if (runnable(commands[next]!)) return next;
  }
  return from;
}

export interface SlashMenuKeyInput {
  event: KeyboardEvent<HTMLTextAreaElement>;
  matches: SlashCommand[];
  activeIndex: number;
  runnable: (cmd: SlashCommand) => boolean;
  setSelectedCommandIndex: Dispatch<SetStateAction<number>>;
  /** Run the row the highlight is on. */
  accept: (command: SlashCommand) => void;
  /** Escape clears the composer, as it always has. */
  clearText: () => void;
}

/**
 * The slash menu's claim on one key press.
 *
 * Split out of `InputRow`'s `handleKeyDown` unchanged, for the line cap rather
 * than for reach: the menu owns Tab and Enter while it is open, and the
 * next-prompt hint is deliberately answered only after this returns false.
 *
 * Returns true when the menu handled the key, so the caller stops; false falls
 * through to the composer's own bindings, exactly as before.
 */
export function handleSlashMenuKey(input: SlashMenuKeyInput): boolean {
  const { event, matches, activeIndex, runnable, setSelectedCommandIndex, accept, clearText } =
    input;
  if (event.key === 'ArrowDown') {
    event.preventDefault();
    setSelectedCommandIndex((i) => step(matches, runnable, i, 1));
    return true;
  }
  if (event.key === 'ArrowUp') {
    event.preventDefault();
    setSelectedCommandIndex((i) => step(matches, runnable, i, -1));
    return true;
  }
  if (event.key === 'Tab' || event.key === 'Enter') {
    event.preventDefault();
    const picked = matches[activeIndex];
    if (picked) accept(picked);
    return true;
  }
  if (event.key === 'Escape') {
    event.preventDefault();
    clearText();
    return true;
  }
  return false;
}
