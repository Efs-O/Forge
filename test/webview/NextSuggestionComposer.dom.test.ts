// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// jsdom has no layout engine; the slash menu scrolls its highlighted row into view.
Element.prototype.scrollIntoView = () => undefined;

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
(
  globalThis as unknown as {
    acquireVsCodeApi?: () => {
      postMessage: () => void;
      getState: () => undefined;
      setState: () => void;
    };
  }
).acquireVsCodeApi = () => ({ postMessage: vi.fn(), getState: () => undefined, setState: vi.fn() });

const { InputRow } = await import('../../webview-ui/src/components/InputRow');
const { useNextSuggestion } = await import('../../webview-ui/src/components/useNextSuggestion');
const { reducer, initialState } = await import('../../webview-ui/src/reducer');
const { selectNextSuggestion } = await import('../../webview-ui/src/nextSuggestionState');
const { hostMessageToAction } = await import('../../webview-ui/src/hostActions');
const React = await import('react');

let container: HTMLDivElement;
let root: Root;
let onSend: ReturnType<typeof vi.fn<React.ComponentProps<typeof InputRow>['onSend']>>;
let onRunSlashCommand: ReturnType<
  typeof vi.fn<React.ComponentProps<typeof InputRow>['onRunSlashCommand']>
>;
let onNextSuggestionCleared: ReturnType<
  typeof vi.fn<NonNullable<React.ComponentProps<typeof InputRow>['onNextSuggestionCleared']>>
>;

const COMMANDS: import('../../webview-ui/src/slashCommands').SlashCommand[] = [
  { id: 'newChat', trigger: 'new', title: 'New Chat', description: 'Open a tab.' },
];

/** A host state with one conversation active, and whatever hints it holds. */
function hostState(
  hints: Record<string, string> = {},
  active = 'chat-a',
): ReturnType<typeof reducer> {
  return {
    ...initialState,
    activeConversationId: active,
    nextSuggestionById: new Map(Object.entries(hints)),
  };
}

function renderComposer(hint: string | undefined): void {
  act(() => {
    root.render(
      React.createElement(InputRow, {
        onSend,
        onCancel: vi.fn(),
        streaming: false,
        backendReady: true,
        prefillText: null,
        onPrefillConsumed: vi.fn(),
        clankerMode: false,
        onRunSlashCommand,
        slashCommands: COMMANDS,
        models: [],
        activeModel: null,
        onModelChange: vi.fn(),
        modelPickerDisabled: false,
        remote: { transports: [], paired: false },
        activeConversationId: 'chat-a',
        retentionReady: true,
        openConversationIds: new Set(['chat-a']),
        onDraftBearingConversationIds: vi.fn(),
        nextSuggestion: hint,
        onNextSuggestionCleared,
      }),
    );
  });
}

const prompt = (): HTMLTextAreaElement => container.querySelector('#prompt')!;

function type(text: string): void {
  const field = prompt();
  // React tracks the value it wrote; assigning `.value` directly leaves the
  // controlled input's own copy unchanged, so React ignores the event.
  const setter = Object.getOwnPropertyDescriptor(
    window.HTMLTextAreaElement.prototype,
    'value',
  )!.set!;
  setter.call(field, text);
  act(() => {
    field.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

function key(name: string): boolean {
  // Inside `act`, or the state the handler changes is applied after the
  // assertions that follow it.
  let notPrevented = true;
  act(() => {
    notPrevented = prompt().dispatchEvent(
      new KeyboardEvent('keydown', { key: name, bubbles: true, cancelable: true }),
    );
  });
  return notPrevented;
}

beforeEach(() => {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  onSend = vi.fn();
  onRunSlashCommand = vi.fn();
  onNextSuggestionCleared = vi.fn();
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

describe('the suggested next prompt in the composer', () => {
  it('shows it as the placeholder of an empty box, with the key that takes it', () => {
    renderComposer('run the tests');
    expect(prompt().placeholder).toBe('run the tests   ⇥ Tab');
  });

  it('shows the ordinary placeholder when the host offered nothing', () => {
    renderComposer(undefined);
    expect(prompt().placeholder).toBe('Ask, or / for commands…');
  });

  it('Tab puts it in the box and sends nothing', () => {
    renderComposer('run the tests');
    expect(key('Tab')).toBe(false); // the default was prevented
    expect(prompt().value).toBe('run the tests');
    expect(onSend).not.toHaveBeenCalled();
    expect(onNextSuggestionCleared).toHaveBeenCalled();
  });

  it('leaves a typed draft alone rather than overwriting it', () => {
    renderComposer('run the tests');
    type('wait ');
    onNextSuggestionCleared.mockClear();
    expect(key('Tab')).toBe(true); // nothing handled it: dispatchEvent returns true
    expect(prompt().value).toBe('wait ');
    expect(onSend).not.toHaveBeenCalled();
    expect(onNextSuggestionCleared).not.toHaveBeenCalled();
  });

  it('gives Tab to the slash menu while the menu is open', () => {
    // The menu owns Tab first, exactly as before this feature: accepting a
    // highlighted command must not be beaten by a hint sitting in the box.
    act(() => {
      root.render(
        React.createElement(InputRow, {
          onSend,
          onCancel: vi.fn(),
          streaming: false,
          backendReady: true,
          prefillText: '/new',
          onPrefillConsumed: vi.fn(),
          clankerMode: false,
          onRunSlashCommand,
          slashCommands: COMMANDS,
          models: [],
          activeModel: null,
          onModelChange: vi.fn(),
          modelPickerDisabled: false,
          remote: { transports: [], paired: false },
          activeConversationId: 'chat-a',
          retentionReady: true,
          openConversationIds: new Set(['chat-a']),
          onDraftBearingConversationIds: vi.fn(),
          nextSuggestion: 'run the tests',
          onNextSuggestionCleared,
        }),
      );
    });
    expect(container.querySelector('#slash-menu')).not.toBeNull();
    key('Tab');
    expect(onRunSlashCommand).toHaveBeenCalledWith('newChat', undefined);
    expect(prompt().value).not.toBe('run the tests');
  });

  it('comes back when the owner types, changes their mind and clears the box', () => {
    renderComposer('run the tests');
    type('fix th');
    expect(prompt().placeholder).toBe('Ask, or / for commands…');
    type('');
    expect(onNextSuggestionCleared).not.toHaveBeenCalled();
    expect(prompt().placeholder).toBe('run the tests   ⇥ Tab');
    expect(key('Tab')).toBe(false);
    expect(prompt().value).toBe('run the tests');
  });

  it('is forgotten when the owner sends', () => {
    renderComposer('run the tests');
    type('commit it');
    onNextSuggestionCleared.mockClear();
    key('Enter');
    expect(onSend).toHaveBeenCalledWith('commit it', []);
    expect(onNextSuggestionCleared).toHaveBeenCalled();
  });
});

describe('the hint in webview state', () => {
  it('ignores a late DONE from an inactive chat instead of storing a stale hint', () => {
    // A background chat finishes while the owner looks at another tab: its
    // `DONE` carries a suggestion, and the active composer must stay blank.
    const first = reducer(initialState, {
      type: 'DONE',
      convId: 'chat-b',
      finishReason: 'stop',
      nextSuggestion: 'run the tests',
    });
    expect(first.nextSuggestionById.get('chat-b')).toBeUndefined();
    // The chat on screen is still not offered anything.
    expect(selectNextSuggestion(first)).toBeUndefined();
    expect(
      reducer(first, { type: 'DONE', convId: 'chat-b', finishReason: 'stop' }).nextSuggestionById
        .size,
    ).toBe(0);
  });

  it('a new turn clears it immediately, before its first token', () => {
    const hinted = reducer(hostState({ 'chat-a': 'run the tests' }), {
      type: 'DONE',
      convId: 'chat-a',
      finishReason: 'stop',
      nextSuggestion: 'run the tests',
    });
    const started = reducer(hinted, { type: 'GENERATION_STARTED', convId: 'chat-a' });
    expect(started.nextSuggestionById.size).toBe(0);
    expect(started.streamingIds.has('chat-a')).toBe(true);
  });

  it('a reload starts with none, because nothing here is persisted', () => {
    expect(initialState.nextSuggestionById.size).toBe(0);
  });

  it('maps the host field through, and only when the host sent one', () => {
    const withHint = hostMessageToAction({
      type: 'done',
      finishReason: 'stop',
      conversationId: 'chat-a',
      nextSuggestion: 'commit it',
    });
    expect(withHint).toMatchObject({ type: 'DONE', nextSuggestion: 'commit it' });
    const without = hostMessageToAction({
      type: 'done',
      finishReason: 'tool_calls',
      conversationId: 'chat-a',
    });
    expect(
      without && 'nextSuggestion' in without ? without.nextSuggestion : undefined,
    ).toBeUndefined();
  });
});

describe('switching chat forgets every hint', () => {
  let dispatch: ReturnType<
    typeof vi.fn<(action: import('../../webview-ui/src/appState').Action) => void>
  >;

  function Harness({ state }: { state: ReturnType<typeof reducer> }) {
    const hint = useNextSuggestion(state, dispatch);
    return React.createElement('span', { id: 'hint' }, hint.nextSuggestion ?? '');
  }

  beforeEach(() => {
    dispatch = vi.fn();
  });

  it('shows the hint for the chat on screen, then drops it on the way to another', () => {
    const hinted = hostState({ 'chat-a': 'run the tests' });
    act(() => {
      root.render(React.createElement(Harness, { state: hinted }));
    });
    expect(container.querySelector('#hint')?.textContent).toBe('run the tests');

    // The owner switches tab. The hint written for chat-a, and any a background
    // chat picked up meanwhile, are all out of context now.
    act(() => {
      root.render(
        React.createElement(Harness, { state: hostState({ 'chat-a': 'run the tests' }, 'chat-b') }),
      );
    });
    expect(dispatch).toHaveBeenCalledWith({ type: 'NEXT_SUGGESTION_CLEARED_ALL' });
    expect(container.querySelector('#hint')?.textContent).toBe('');
  });

  it('clear is a no-op when this chat was never offered a hint', () => {
    const clean = hostState();
    let api: { onNextSuggestionCleared: () => void } | undefined;
    function Silent() {
      api = useNextSuggestion(clean, dispatch);
      return React.createElement('span', null, 'silent');
    }
    act(() => {
      root.render(React.createElement(Silent));
    });
    api!.onNextSuggestionCleared();
    expect(dispatch).not.toHaveBeenCalled();
  });
});
