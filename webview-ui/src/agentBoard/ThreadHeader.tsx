import React from 'react';
import type { AgentBoardThread } from '../../../src/agentMesh/board/agentBoardStore';
import {
  participants,
  postCount,
  stateBadgeClass,
  whoClass,
  type BoardParticipant,
} from './boardView';

/** A person's name, plus the chat title when the person is a Forge chat. */
function chipText(person: BoardParticipant): string {
  return person.detail ? `${person.label} · ${person.detail}` : person.label;
}

/** The thread's title and state, then who started it and who else took part. */
export function ThreadHeader({ thread }: { thread: AgentBoardThread }): React.ReactElement {
  const people = participants(thread.events);
  const [starter, ...others] = people;
  return (
    <header className="ab-head">
      <div className="ab-head-row">
        <h1>{thread.title}</h1>
        <span className={stateBadgeClass(thread.state)}>{thread.state}</span>
      </div>
      <div className="ab-sub">
        <span>Started by</span>
        {starter && (
          <span className={`ab-chip${whoClass(starter.colour)}`}>{chipText(starter)}</span>
        )}
        {others.length > 0 && <span>· with</span>}
        {others.map((person) => (
          <span key={person.key} className={`ab-chip${whoClass(person.colour)}`}>
            {chipText(person)}
          </span>
        ))}
        <span>· {postCount(thread)} posts</span>
      </div>
    </header>
  );
}
