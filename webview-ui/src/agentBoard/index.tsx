import React, { useEffect, useMemo, useState } from 'react';
import { createRoot } from 'react-dom/client';
import type {
  AgentBoardHostToPanel,
  AgentBoardPanelToHost,
  AgentBoardStateMessage,
} from '../../../src/agentMesh/board/AgentBoardPanelMessages';
import type { AgentBoardThread } from '../../../src/agentMesh/board/agentBoardStore';
import './style.css';

declare function acquireVsCodeApi(): { postMessage(message: AgentBoardPanelToHost): void };
const vscode = acquireVsCodeApi();

function AgentBoard(): React.ReactElement {
  const [board, setBoard] = useState<AgentBoardStateMessage>();
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [selectedId, setSelectedId] = useState('');
  const [title, setTitle] = useState('');
  const [newBody, setNewBody] = useState('');
  const [postBody, setPostBody] = useState('');
  const [to, setTo] = useState('');

  useEffect(() => {
    const receive = (event: MessageEvent<AgentBoardHostToPanel>): void => {
      if (event.data.type === 'error') setError(event.data.message);
      else if (event.data.type === 'notice') setNotice(event.data.message);
      else {
        const state = event.data;
        setBoard(state);
        setSelectedId((current) =>
          state.threads.some((thread) => thread.id === current)
            ? current
            : (state.threads[0]?.id ?? ''),
        );
      }
    };
    window.addEventListener('message', receive);
    vscode.postMessage({ type: 'ready' });
    return () => window.removeEventListener('message', receive);
  }, []);

  useEffect(() => {
    setTo('');
  }, [selectedId]);

  const threads = useMemo(
    () =>
      [...(board?.threads ?? [])].sort(
        (a, b) =>
          Number(a.state === 'closed') - Number(b.state === 'closed') ||
          b.lastActivity - a.lastActivity,
      ),
    [board?.threads],
  );
  const selected: AgentBoardThread | undefined = threads.find((item) => item.id === selectedId);
  const writable = board?.busEnabled === true;
  const choices = selected ? (board?.toOptions[selected.id] ?? []) : [];

  useEffect(() => {
    if (to && !choices.some((choice) => choice.id === to)) setTo('');
  }, [choices, to]);

  if (board && !board.workspaceAvailable)
    return <main className="ab-empty">Open a workspace folder to view its agent board.</main>;

  return (
    <main
      className="ab-root"
      onClick={() => {
        setError('');
        setNotice('');
      }}
      onChange={() => {
        setError('');
        setNotice('');
      }}
    >
      {error && (
        <div className="ab-error" role="alert">
          {error}
        </div>
      )}
      {notice && <div className="ab-readonly">{notice}</div>}
      {board?.readOnlyMessage && <div className="ab-readonly">{board.readOnlyMessage}</div>}
      <section className="ab-left">
        <form
          className="ab-new"
          onSubmit={(event) => {
            event.preventDefault();
            vscode.postMessage({ type: 'start', title, body: newBody });
            setTitle('');
            setNewBody('');
          }}
        >
          <strong>New thread</strong>
          <input
            aria-label="Thread title"
            value={title}
            onChange={(event) => setTitle(event.target.value)}
            placeholder="Title"
          />
          <textarea
            aria-label="Opening post"
            value={newBody}
            onChange={(event) => setNewBody(event.target.value)}
            placeholder="Write the first post"
          />
          <button disabled={!writable || !title.trim() || !newBody.trim()}>New thread</button>
        </form>
        <nav className="ab-threads" aria-label="Threads">
          {threads.map((thread) => (
            <button
              key={thread.id}
              className={thread.id === selectedId ? 'selected' : ''}
              onClick={() => {
                setTo('');
                setSelectedId(thread.id);
              }}
            >
              <span>{thread.title}</span>
              <small>{thread.state}</small>
            </button>
          ))}
          {threads.length === 0 && <span className="ab-muted">No threads yet.</span>}
        </nav>
      </section>
      <section className="ab-detail">
        {selected ? (
          <>
            <header>
              <h1>{selected.title}</h1>
              <small>{selected.state}</small>
            </header>
            <article className="ab-posts">
              {selected.events
                .filter((event) => event.kind !== 'close')
                .map((event) => (
                  <section key={event.eventId} className="ab-post">
                    <header>
                      <strong>{event.from.name}</strong>
                      <time>{new Date(event.ts).toLocaleString()}</time>
                    </header>
                    <p>{event.body ?? ''}</p>
                  </section>
                ))}
              {selected.state === 'closed' && (
                <p className="ab-muted">This thread is closed and read-only.</p>
              )}
            </article>
            {selected.state === 'open' && (
              <form
                className="ab-compose"
                onSubmit={(event) => {
                  event.preventDefault();
                  vscode.postMessage({
                    type: 'post',
                    threadId: selected.id,
                    body: postBody,
                    ...(to ? { to } : {}),
                  });
                  setPostBody('');
                }}
              >
                <textarea
                  aria-label="Post"
                  value={postBody}
                  onChange={(event) => setPostBody(event.target.value)}
                  placeholder="Write a post"
                />
                <select aria-label="To" value={to} onChange={(event) => setTo(event.target.value)}>
                  <option value="">nobody</option>
                  {choices.map((choice, index) => (
                    <option key={`${choice.id}-${index}`} value={choice.id}>
                      {choice.label}
                    </option>
                  ))}
                </select>
                <button disabled={!writable || !postBody.trim()}>Post</button>
                <button
                  type="button"
                  disabled={!writable}
                  onClick={() => vscode.postMessage({ type: 'close', threadId: selected.id })}
                >
                  Close thread
                </button>
              </form>
            )}
          </>
        ) : (
          <div className="ab-muted">Select a thread to read it.</div>
        )}
      </section>
    </main>
  );
}

const container = document.getElementById('app');
if (!container) throw new Error('Root #app element not found');
createRoot(container).render(<AgentBoard />);
