import React, { useEffect, useMemo, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import type {
  AgentBoardHostToPanel,
  AgentBoardPanelToHost,
  AgentBoardStateMessage,
} from '../../../src/agentMesh/board/AgentBoardPanelMessages';
import type { AgentBoardThread } from '../../../src/agentMesh/board/agentBoardStore';
import { formatActivity, participants, postCount, stateBadgeClass, whoClass } from './boardView';
import { PostView } from './PostView';
import { ThreadHeader } from './ThreadHeader';
import './style.css';

/** The thread list's width in px, and the range the divider clamps it to. */
const LEFT_MIN = 200;
const LEFT_MAX = 520;
const LEFT_DEFAULT = 300;

/** What the panel keeps for itself across a webview reload. */
interface BoardPanelState {
  leftWidth?: number;
}

declare function acquireVsCodeApi(): {
  postMessage(message: AgentBoardPanelToHost): void;
  getState(): BoardPanelState | undefined;
  setState(state: BoardPanelState): void;
};
const vscode = acquireVsCodeApi();

function clampLeft(value: number): number {
  return Math.min(LEFT_MAX, Math.max(LEFT_MIN, Math.round(value)));
}

function NewThreadForm({
  writable,
  title,
  setTitle,
  body,
  setBody,
}: {
  writable: boolean;
  title: string;
  setTitle: (value: string) => void;
  body: string;
  setBody: (value: string) => void;
}): React.ReactElement {
  return (
    <form
      className="ab-new"
      onSubmit={(event) => {
        event.preventDefault();
        vscode.postMessage({ type: 'start', title, body });
        setTitle('');
        setBody('');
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
        value={body}
        onChange={(event) => setBody(event.target.value)}
        placeholder="Write the first post"
      />
      <button disabled={!writable || !title.trim() || !body.trim()}>New thread</button>
    </form>
  );
}

function ThreadNavigation({
  threads,
  selectedId,
  onSelect,
}: {
  threads: AgentBoardThread[];
  selectedId: string;
  onSelect: (id: string) => void;
}): React.ReactElement {
  return (
    <nav className="ab-threads" aria-label="Threads">
      {threads.map((thread) => (
        <button
          key={thread.id}
          className={thread.id === selectedId ? 'selected' : ''}
          onClick={() => onSelect(thread.id)}
        >
          <span className="ab-thread-title">{thread.title}</span>
          <span className="ab-thread-meta">
            <span className={stateBadgeClass(thread.state)}>{thread.state}</span>
            <span>{postCount(thread)} posts</span>
            <span className="ab-dots">
              {participants(thread.events).map((person) => (
                <span key={person.key} className={`ab-dot${whoClass(person.colour)}`} />
              ))}
            </span>
            <span className="ab-thread-time">{formatActivity(thread.lastActivity)}</span>
          </span>
        </button>
      ))}
      {threads.length === 0 && <span className="ab-muted">No threads yet.</span>}
    </nav>
  );
}

function ThreadDetail({
  selected,
  choices,
  writable,
  postBody,
  setPostBody,
  to,
  setTo,
}: {
  selected: AgentBoardThread | undefined;
  choices: AgentBoardStateMessage['toOptions'][string];
  writable: boolean;
  postBody: string;
  setPostBody: (value: string) => void;
  to: string;
  setTo: (value: string) => void;
}): React.ReactElement {
  return (
    <section className="ab-detail">
      {selected ? (
        <>
          <ThreadHeader thread={selected} />
          <article className="ab-posts">
            {selected.events
              .filter((event) => event.kind !== 'close')
              .map((event) => (
                <PostView key={event.eventId} event={event} />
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
              <div className="ab-compose-row">
                <label htmlFor="ab-to">To</label>
                <select id="ab-to" value={to} onChange={(event) => setTo(event.target.value)}>
                  {choices.map((choice, index) => (
                    <option key={`${choice.id}-${index}`} value={choice.id}>
                      {choice.label}
                    </option>
                  ))}
                  <option value="">Nobody (just post, wake no one)</option>
                </select>
                <button className="ab-push" disabled={!writable || !postBody.trim()}>
                  Post
                </button>
                <button
                  type="button"
                  disabled={!writable}
                  onClick={() => vscode.postMessage({ type: 'close', threadId: selected.id })}
                >
                  Close thread
                </button>
              </div>
            </form>
          )}
        </>
      ) : (
        <div className="ab-muted">Select a thread to read it.</div>
      )}
    </section>
  );
}

function useAgentBoardPanelState() {
  const [board, setBoard] = useState<AgentBoardStateMessage>();
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [selectedId, setSelectedId] = useState('');
  const [title, setTitle] = useState('');
  const [newBody, setNewBody] = useState('');
  const [postBody, setPostBody] = useState('');
  const [to, setTo] = useState('');
  const [leftWidth, setLeftWidth] = useState<number>(() => {
    const stored = vscode.getState()?.leftWidth;
    return typeof stored === 'number' ? clampLeft(stored) : LEFT_DEFAULT;
  });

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
  return {
    board,
    setBoard,
    error,
    setError,
    notice,
    setNotice,
    selectedId,
    setSelectedId,
    title,
    setTitle,
    newBody,
    setNewBody,
    postBody,
    setPostBody,
    to,
    setTo,
    leftWidth,
    setLeftWidth,
  };
}

function useAgentBoardThreads(
  board: AgentBoardStateMessage | undefined,
  selectedId: string,
  to: string,
  setTo: React.Dispatch<React.SetStateAction<string>>,
) {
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
  return { threads, selected, writable, choices };
}

function useAgentBoardDivider(leftWidth: number, setLeftWidth: (width: number) => void) {
  const draggedWidth = useRef(leftWidth);
  return (event: React.MouseEvent<HTMLDivElement>): void => {
    event.preventDefault();
    const handle = event.currentTarget;
    handle.classList.add('ab-drag');
    document.body.classList.add('ab-dragging');
    const move = (moveEvent: MouseEvent): void => {
      draggedWidth.current = clampLeft(moveEvent.clientX);
      setLeftWidth(draggedWidth.current);
    };
    const stop = (): void => {
      handle.classList.remove('ab-drag');
      document.body.classList.remove('ab-dragging');
      window.removeEventListener('mousemove', move);
      window.removeEventListener('mouseup', stop);
      vscode.setState({ leftWidth: draggedWidth.current });
    };
    window.addEventListener('mousemove', move);
    window.addEventListener('mouseup', stop);
  };
}

interface AgentBoardRootStyle extends React.CSSProperties {
  '--ab-left': string;
}

function AgentBoard(): React.ReactElement {
  const panel = useAgentBoardPanelState();
  const { threads, selected, writable, choices } = useAgentBoardThreads(
    panel.board,
    panel.selectedId,
    panel.to,
    panel.setTo,
  );
  const startDrag = useAgentBoardDivider(panel.leftWidth, panel.setLeftWidth);

  if (panel.board && !panel.board.workspaceAvailable)
    return <main className="ab-empty">Open a workspace folder to view its agent board.</main>;

  const rootStyle: AgentBoardRootStyle = { '--ab-left': `${panel.leftWidth}px` };

  return (
    <main
      className="ab-root"
      style={rootStyle}
      onClick={() => {
        panel.setError('');
        panel.setNotice('');
      }}
      onChange={() => {
        panel.setError('');
        panel.setNotice('');
      }}
    >
      {panel.error && (
        <div className="ab-error" role="alert">
          {panel.error}
        </div>
      )}
      {panel.notice && <div className="ab-readonly">{panel.notice}</div>}
      {panel.board?.readOnlyMessage && (
        <div className="ab-readonly">{panel.board.readOnlyMessage}</div>
      )}
      <section className="ab-left">
        <NewThreadForm
          writable={writable}
          title={panel.title}
          setTitle={panel.setTitle}
          body={panel.newBody}
          setBody={panel.setNewBody}
        />
        <ThreadNavigation
          threads={threads}
          selectedId={panel.selectedId}
          onSelect={(id) => {
            panel.setTo('');
            panel.setSelectedId(id);
          }}
        />
      </section>
      <div
        className="ab-divider"
        role="separator"
        aria-orientation="vertical"
        title="Drag to resize"
        onMouseDown={startDrag}
      />
      <ThreadDetail
        selected={selected}
        choices={choices}
        writable={writable}
        postBody={panel.postBody}
        setPostBody={panel.setPostBody}
        to={panel.to}
        setTo={panel.setTo}
      />
    </main>
  );
}

const container = document.getElementById('app');
if (!container) throw new Error('Root #app element not found');
createRoot(container).render(<AgentBoard />);
