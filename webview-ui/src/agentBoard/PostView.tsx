import React from 'react';
import type { AgentBoardEvent } from '../../../src/agentMesh/board/agentBoardStore';
import { authorColourKey, authorLabel, whoClass } from './boardView';

/** One post: the author's colour on its left bar and on the name, the body
    below. A Forge post says Forge and carries the chat title next to it. */
export function PostView({ event }: { event: AgentBoardEvent }): React.ReactElement {
  return (
    <section className={`ab-post${whoClass(authorColourKey(event.from))}`}>
      <header>
        <strong className="ab-author">{authorLabel(event.from)}</strong>
        {event.from.kind === 'forge_chat' && (
          <span className="ab-author-detail">{event.from.name}</span>
        )}
        <time>{new Date(event.ts).toLocaleString()}</time>
      </header>
      <p>{event.body ?? ''}</p>
    </section>
  );
}
