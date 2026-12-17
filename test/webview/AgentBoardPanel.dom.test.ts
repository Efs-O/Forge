// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type {
  AgentBoardStateMessage,
  AgentBoardToOption,
} from '../../src/agentMesh/board/AgentBoardPanelMessages';
import type { AgentBoardEvent, AgentBoardThread } from '../../src/agentMesh/board/agentBoardStore';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const React = await import('react');
const { PostView } = await import('../../webview-ui/src/agentBoard/PostView');
const { RecipientPicker } = await import('../../webview-ui/src/agentBoard/RecipientPicker');
const { ThreadHeader } = await import('../../webview-ui/src/agentBoard/ThreadHeader');

// The panel module renders itself into #app on import, so the fake host API
// must exist before this import runs; getState/setState model the real webview
// state so the merged writer's behaviour is what the tests observe.
interface StoredPanelState {
  leftWidth?: number;
  showClosed?: boolean;
}
let storedPanelState: StoredPanelState | undefined = { leftWidth: 350 };
const panelStateSets: StoredPanelState[] = [];
(globalThis as unknown as { acquireVsCodeApi: () => unknown }).acquireVsCodeApi = () => ({
  postMessage: (): void => undefined,
  getState: () => storedPanelState,
  setState: (state: StoredPanelState): void => {
    panelStateSets.push(state);
    storedPanelState = state;
  },
});
const app = document.createElement('div');
app.id = 'app';
document.body.appendChild(app);
await act(async () => {
  await import('../../webview-ui/src/agentBoard/index');
});

const ownerFrom = { kind: 'owner' as const, id: 'owner', name: 'owner' };
const cliFrom = (id: string, name: string): AgentBoardEvent['from'] => ({
  kind: 'cli_agent',
  id,
  name,
});
const chatFrom = (id: string, name: string): AgentBoardEvent['from'] => ({
  kind: 'forge_chat',
  id,
  name,
});

function postEvent(
  seq: number,
  from: AgentBoardEvent['from'],
  extra: Partial<AgentBoardEvent> = {},
): AgentBoardEvent {
  return {
    seq,
    eventId: `event-${seq}`,
    ts: 1_734_432_000_000 + seq * 1000,
    board: 'repo',
    threadId: 'thread-1',
    from,
    kind: 'post',
    ...extra,
  };
}

function boardThread(
  id: string,
  title: string,
  state: 'open' | 'closed',
  lastActivity: number,
  events: AgentBoardEvent[],
): AgentBoardThread {
  return { id, title, state, events, lastActivity };
}

function stateMessage(threads: AgentBoardThread[]): AgentBoardStateMessage {
  return {
    type: 'state',
    threads,
    workspaceAvailable: true,
    busEnabled: true,
    chats: [],
    toOptions: Object.fromEntries(threads.map((thread) => [thread.id, []])),
    chatTitles: {},
  };
}

function pushState(message: AgentBoardStateMessage): void {
  act(() => {
    window.dispatchEvent(new MessageEvent('message', { data: message }));
  });
}

let container: HTMLDivElement;
let root: Root;
beforeEach(() => {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

describe('ThreadHeader', () => {
  const chipTexts = (): (string | null)[] =>
    [...container.querySelectorAll('.ab-sub .ab-chip:not(.ab-chip-more)')].map(
      (chip) => chip.textContent,
    );

  it('shows every chip and no toggle when six or fewer took part', () => {
    const thread = boardThread('t1', 'Small thread', 'open', 5, [
      postEvent(1, ownerFrom),
      postEvent(2, chatFrom('chat-1', 'My chat')),
      postEvent(3, cliFrom('codex:s1', 'codex')),
    ]);
    act(() => root.render(React.createElement(ThreadHeader, { thread })));
    expect(chipTexts()).toEqual(['Owner', 'Forge · My chat', 'Codex']);
    expect(container.querySelector('.ab-chip-more')).toBeNull();
    expect(container.querySelector('.ab-head-count')?.textContent).toBe('3 posts');
    // The first chip's tooltip marks the starter; the full text lives there too.
    expect(container.querySelector('.ab-sub .ab-chip')?.getAttribute('title')).toContain(
      'Owner (starter)',
    );
  });

  it('caps seven participants at six chips behind a +1 toggle that expands and collapses', () => {
    const events = [
      postEvent(1, ownerFrom),
      ...Array.from({ length: 6 }, (_, index) =>
        postEvent(index + 2, cliFrom(`antigravity:s${index + 1}`, 'antigravity')),
      ),
    ];
    const thread = boardThread('t2', 'Big thread', 'open', 5, events);
    act(() => root.render(React.createElement(ThreadHeader, { thread })));
    expect(chipTexts()).toHaveLength(6);
    const more = container.querySelector('.ab-chip-more') as HTMLButtonElement;
    expect(more.textContent).toBe('+1');
    act(() => more.click());
    expect(chipTexts()).toHaveLength(7);
    expect(container.querySelector('.ab-chip-more')?.textContent).toBe('Show less');
    act(() => (container.querySelector('.ab-chip-more') as HTMLButtonElement).click());
    expect(chipTexts()).toHaveLength(6);
    expect(container.querySelector('.ab-chip-more')?.textContent).toBe('+1');
  });

  it('counts one post singular and two plural', () => {
    const single = boardThread('t3', 'One post', 'open', 5, [postEvent(1, ownerFrom)]);
    act(() => root.render(React.createElement(ThreadHeader, { thread: single })));
    expect(container.querySelector('.ab-head-count')?.textContent).toBe('1 post');
    const doubled = boardThread('t3', 'One post', 'open', 5, [
      postEvent(1, ownerFrom),
      postEvent(2, ownerFrom),
    ]);
    act(() => root.render(React.createElement(ThreadHeader, { thread: doubled })));
    expect(container.querySelector('.ab-head-count')?.textContent).toBe('2 posts');
  });
});

describe('PostView', () => {
  it('numbers the post and names a twin CLI session by its disambiguated label', () => {
    const threadParticipants = [
      { key: 'antigravity:s1', label: 'Antigravity #1', detail: '', colour: 'antigravity' },
      { key: 'antigravity:s2', label: 'Antigravity #2', detail: '', colour: 'antigravity' },
    ];
    const event = postEvent(1, cliFrom('antigravity:s2', 'antigravity'), { to: 'owner' });
    act(() => root.render(React.createElement(PostView, { event, index: 1, threadParticipants })));
    expect(container.querySelector('.ab-post-num')?.textContent).toBe('#1');
    expect(container.querySelector('.ab-author')?.textContent).toBe('Antigravity #2');
    expect(container.querySelector('.ab-post-to')?.textContent).toBe('→ Owner');
    expect(container.querySelector('.ab-post-to')?.classList.contains('ab-who-owner')).toBe(true);
  });

  it('names an archived chat recipient with its title and renders Markdown code bare', () => {
    const threadParticipants = [
      { key: 'chat-1', label: 'Forge', detail: 'My chat', colour: 'forge' },
    ];
    const event = postEvent(1, chatFrom('chat-1', 'My chat'), {
      to: 'chat-9',
      body: 'run `npm run ci` now',
    });
    act(() =>
      root.render(
        React.createElement(PostView, {
          event,
          index: 1,
          threadParticipants,
          chatTitles: { 'chat-9': 'Open chat' },
        }),
      ),
    );
    expect(container.querySelector('.ab-author')?.textContent).toBe('Forge');
    expect(container.querySelector('.ab-author-detail')?.textContent).toBe('My chat');
    expect(container.querySelector('.ab-post-to')?.textContent).toBe('→ Forge · Open chat');
    expect(container.querySelector('.ab-post-to')?.classList.contains('ab-who-forge')).toBe(true);
    const body = container.querySelector('.ab-post-body');
    expect(body?.querySelector('code')?.textContent).toBe('npm run ci');
    expect(body?.textContent).not.toContain('`');
  });
});

describe('RecipientPicker', () => {
  const options: AgentBoardToOption[] = [
    { id: 'chat-1', label: 'My chat', colour: 'forge', group: 'chat', wakeable: true },
    { id: 'codex:s1', label: 'Codex', colour: 'codex', group: 'cli', wakeable: false },
  ];
  const picked: string[] = [];

  function PickerHarness({ initial }: { initial: string }): React.ReactElement {
    const [value, setValue] = React.useState(initial);
    return React.createElement(RecipientPicker, {
      options,
      value,
      onChange: (id: string) => {
        picked.push(id);
        setValue(id);
      },
    });
  }

  function renderPicker(initial: string): void {
    act(() => root.render(React.createElement(PickerHarness, { initial })));
  }

  function trigger(): HTMLButtonElement {
    return container.querySelector('.ab-picker-trigger') as HTMLButtonElement;
  }

  function rows(): HTMLButtonElement[] {
    return [...container.querySelectorAll<HTMLButtonElement>('.ab-picker-option')];
  }

  beforeEach(() => {
    picked.length = 0;
  });

  it('opens a grouped menu with colour dots, clean labels and the wait-only tag', () => {
    renderPicker('');
    expect(trigger().textContent).toContain('Nobody (just post)');
    expect(trigger().getAttribute('aria-expanded')).toBe('false');
    act(() => trigger().click());
    expect(trigger().getAttribute('aria-expanded')).toBe('true');
    expect([...container.querySelectorAll('.ab-picker-group')].map((g) => g.textContent)).toEqual([
      'Forge chats',
      'Thread CLI agents',
    ]);
    expect(rows()).toHaveLength(3);
    expect(rows().map((row) => row.querySelector('.ab-picker-label')?.textContent)).toEqual([
      'My chat',
      'Codex',
      'Nobody (just post, wake no one)',
    ]);
    // No raw id ever reads as a label; the ids live in the hover titles.
    const menuText = container.querySelector('.ab-picker-menu')?.textContent ?? '';
    expect(menuText).not.toContain('chat-1');
    expect(menuText).not.toContain('codex:s1');
    expect(container.querySelector('.ab-dot.ab-who-forge')).not.toBeNull();
    expect(container.querySelector('.ab-dot.ab-who-codex')).not.toBeNull();
    expect(rows()[0].querySelector('.ab-tag-wait')).toBeNull();
    expect(rows()[1].querySelector('.ab-tag-wait')?.textContent).toBe('wait-only');
  });

  it('selects an option, posts its exact id, and closes the menu', () => {
    renderPicker('');
    act(() => trigger().click());
    const codexRow = rows().find((row) => row.textContent?.includes('Codex')) as HTMLButtonElement;
    act(() => codexRow.click());
    expect(picked).toEqual(['codex:s1']);
    expect(container.querySelector('.ab-picker-menu')).toBeNull();
    expect(trigger().textContent).toContain('Codex');
  });

  it('opens with Enter, moves the highlight with arrows, selects with Enter and closes on Escape', () => {
    renderPicker('');
    const key = (name: string): void => {
      act(() => {
        trigger().dispatchEvent(new KeyboardEvent('keydown', { key: name, bubbles: true }));
      });
    };
    key('Enter');
    expect(container.querySelector('.ab-picker-menu')).not.toBeNull();
    // The value is Nobody, the last entry; one ArrowUp lands on Codex.
    key('ArrowUp');
    expect(rows().find((row) => row.classList.contains('ab-active'))?.textContent).toContain(
      'Codex',
    );
    key('Enter');
    expect(picked).toEqual(['codex:s1']);
    expect(container.querySelector('.ab-picker-menu')).toBeNull();
    key('Enter');
    expect(container.querySelector('.ab-picker-menu')).not.toBeNull();
    key('Escape');
    expect(container.querySelector('.ab-picker-menu')).toBeNull();
    expect(trigger().getAttribute('aria-expanded')).toBe('false');
  });

  it('closes when the click lands outside the picker', () => {
    renderPicker('');
    act(() => trigger().click());
    expect(container.querySelector('.ab-picker-menu')).not.toBeNull();
    act(() => {
      document.body.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
    });
    expect(container.querySelector('.ab-picker-menu')).toBeNull();
  });
});

describe('agent board panel wiring', () => {
  const rowFor = (title: string): HTMLElement => {
    const row = [...document.querySelectorAll<HTMLElement>('.ab-threads button')].find(
      (candidate) => candidate.querySelector('.ab-thread-title')?.textContent === title,
    );
    if (!row) throw new Error(`no thread row titled ${title}`);
    return row;
  };
  const hasRow = (title: string): boolean =>
    [...document.querySelectorAll('.ab-thread-title')].some((node) => node.textContent === title);

  it('hides the closed toggle when nothing is closed and selects the first thread', () => {
    pushState(
      stateMessage([boardThread('t-open', 'Open one', 'open', 20, [postEvent(1, ownerFrom)])]),
    );
    expect(document.querySelector('.ab-closed-toggle')).toBeNull();
    expect(rowFor('Open one').classList.contains('selected')).toBe(true);
  });

  it('clears the selection to the empty prompt when the last open thread closes', () => {
    pushState(
      stateMessage([boardThread('t-only', 'Only thread', 'open', 10, [postEvent(1, ownerFrom)])]),
    );
    expect(document.querySelector('.ab-head h1')?.textContent).toBe('Only thread');
    expect(rowFor('Only thread').classList.contains('selected')).toBe(true);
    pushState(
      stateMessage([boardThread('t-only', 'Only thread', 'closed', 30, [postEvent(1, ownerFrom)])]),
    );
    expect(document.querySelector('.ab-head h1')).toBeNull();
    expect(document.querySelector('.ab-detail')?.textContent).toBe('Select a thread to read it.');
    expect(document.querySelector('.ab-closed-toggle')?.textContent).toBe('Closed (1)');
  });

  it('collapses closed threads behind the Closed toggle and merges the state write', () => {
    pushState(
      stateMessage([
        boardThread('t-open2', 'Open two', 'open', 20, [postEvent(1, ownerFrom)]),
        boardThread('t-closed', 'Closed one', 'closed', 10, []),
      ]),
    );
    const toggle = document.querySelector('.ab-closed-toggle') as HTMLButtonElement;
    expect(toggle.textContent).toBe('Closed (1)');
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    expect(hasRow('Closed one')).toBe(false);
    act(() => toggle.click());
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    expect(hasRow('Closed one')).toBe(true);
    // The merged writer keeps the stored left width next to the new flag.
    expect(panelStateSets.at(-1)).toEqual({ leftWidth: 350, showClosed: true });
  });

  it('advances the selection on an accepted close and keeps it on a refused one', () => {
    pushState(
      stateMessage([
        boardThread('t-d', 'Thread D', 'open', 10, [postEvent(1, ownerFrom)]),
        boardThread('t-e', 'Thread E', 'open', 5, [postEvent(2, ownerFrom)]),
      ]),
    );
    expect(document.querySelector('.ab-head h1')?.textContent).toBe('Thread D');
    expect(rowFor('Thread D').classList.contains('selected')).toBe(true);
    // The close was accepted: D leaves the open list, so the selection moves on.
    pushState(
      stateMessage([
        boardThread('t-d', 'Thread D', 'closed', 30, [postEvent(1, ownerFrom)]),
        boardThread('t-e', 'Thread E', 'open', 5, [postEvent(2, ownerFrom)]),
      ]),
    );
    expect(document.querySelector('.ab-head h1')?.textContent).toBe('Thread E');
    expect(rowFor('Thread E').classList.contains('selected')).toBe(true);
    // The same push again is a refused close: the selection stays put.
    pushState(
      stateMessage([
        boardThread('t-d', 'Thread D', 'closed', 30, [postEvent(1, ownerFrom)]),
        boardThread('t-e', 'Thread E', 'open', 5, [postEvent(2, ownerFrom)]),
      ]),
    );
    expect(document.querySelector('.ab-head h1')?.textContent).toBe('Thread E');
  });
});
