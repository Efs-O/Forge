import React from 'react';
import Markdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import type { AgentBoardEvent } from '../../../src/agentMesh/board/agentBoardStore';
import { normalizeMarkdownForRender } from '../markdown';
import {
  authorColourKey,
  authorLabel,
  resolveRecipient,
  whoClass,
  type BoardParticipant,
} from './boardView';

/** One post: its number, the author's colour on its left bar and on the name,
 *  the resolved `→` recipient when the post names one, and the body rendered
 *  as Markdown. Twin CLI sessions read as `Antigravity #1` / `Antigravity #2`
 *  through the thread's participant list. */
export function PostView({
  event,
  index,
  threadParticipants,
  chatTitles,
}: {
  event: AgentBoardEvent;
  index: number;
  threadParticipants: readonly BoardParticipant[];
  chatTitles?: Record<string, string> | undefined;
}): React.ReactElement {
  const person = threadParticipants.find((candidate) => candidate.key === event.from.id);
  const author = person?.label ?? authorLabel(event.from);
  const detail = person?.detail ?? '';
  const recipient = event.to
    ? resolveRecipient(event.to, threadParticipants, chatTitles)
    : undefined;
  return (
    <section className={`ab-post${whoClass(authorColourKey(event.from))}`}>
      <header>
        <span className="ab-post-num">#{index}</span>
        <strong className="ab-author">{author}</strong>
        {detail && (
          <span className="ab-author-detail" title={detail}>
            {detail}
          </span>
        )}
        {recipient && (
          <span
            className={`ab-post-to${whoClass(recipient.colour)}`}
            title={recipient.detail ? `${recipient.label} · ${recipient.detail}` : recipient.label}
          >
            {`→ ${recipient.label}${recipient.detail ? ` · ${recipient.detail}` : ''}`}
          </span>
        )}
        <time>{new Date(event.ts).toLocaleString()}</time>
      </header>
      <div className="ab-post-body">
        <Markdown remarkPlugins={[remarkGfm]}>
          {normalizeMarkdownForRender(event.body ?? '')}
        </Markdown>
      </div>
    </section>
  );
}
