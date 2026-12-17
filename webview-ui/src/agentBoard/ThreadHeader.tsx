import React, { useEffect, useState } from 'react';
import type { AgentBoardThread } from '../../../src/agentMesh/board/agentBoardStore';
import {
  formatPostCount,
  participants,
  postCount,
  stateBadgeClass,
  whoClass,
  type BoardParticipant,
} from './boardView';

/** How many participant chips stay visible before the `+N` toggle appears. */
const CHIP_LIMIT = 6;

/** A person's name, plus the chat title when the person is a Forge chat. */
function chipText(person: BoardParticipant): string {
  return person.detail ? `${person.label} · ${person.detail}` : person.label;
}

/** The thread's title, state and post count, then who took part: six chips at
 *  most until the `+N` toggle expands the rest. */
export function ThreadHeader({ thread }: { thread: AgentBoardThread }): React.ReactElement {
  const people = participants(thread.events);
  const [expanded, setExpanded] = useState(false);
  useEffect(() => {
    setExpanded(false);
  }, [thread.id]);
  const shown = expanded ? people : people.slice(0, CHIP_LIMIT);
  return (
    <header className="ab-head">
      <div className="ab-head-row">
        <h1>{thread.title}</h1>
        <span className={stateBadgeClass(thread.state)}>{thread.state}</span>
        <span className="ab-head-count">{formatPostCount(postCount(thread))}</span>
      </div>
      <div className="ab-sub">
        {shown.map((person, index) => (
          <span
            key={person.key}
            className={`ab-chip${whoClass(person.colour)}`}
            title={index === 0 ? `${chipText(person)} (starter)` : chipText(person)}
          >
            {chipText(person)}
          </span>
        ))}
        {people.length > CHIP_LIMIT && (
          <button
            type="button"
            className="ab-chip ab-chip-more"
            onClick={() => setExpanded(!expanded)}
          >
            {expanded ? 'Show less' : `+${people.length - CHIP_LIMIT}`}
          </button>
        )}
      </div>
    </header>
  );
}
