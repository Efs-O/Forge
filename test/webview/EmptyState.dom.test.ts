// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const posted: unknown[] = [];
(
  globalThis as unknown as { acquireVsCodeApi: () => { postMessage: (message: unknown) => void } }
).acquireVsCodeApi = () => ({ postMessage: (message: unknown) => posted.push(message) });

const { EmptyState, describeBackend } = await import('../../webview-ui/src/components/EmptyState');
const { App } = await import('../../webview-ui/src/App');
const React = await import('react');

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  posted.length = 0;
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

describe('describeBackend', () => {
  it('reports a resident local model with its per-slot window', () => {
    expect(
      describeBackend({ modelName: 'qwen3.8-27b', residency: 'ready', contextMax: 32768 }),
    ).toEqual({ tone: 'ok', primary: 'qwen3.8-27b · resident', secondary: '32.8k ctx per slot' });
  });

  it('replaces the ctx line while a model is still spawning', () => {
    expect(
      describeBackend({ modelName: 'qwen3.8-27b', residency: 'loading', contextMax: 32768 }),
    ).toEqual({
      tone: 'warn',
      primary: 'qwen3.8-27b · loading',
      secondary: 'spawning llama-server…',
    });
  });

  it('says a cold model is not loaded without claiming it is unavailable', () => {
    expect(describeBackend({ modelName: 'gemma3', residency: 'cold', contextMax: 8192 })).toEqual({
      tone: 'idle',
      primary: 'gemma3 · not loaded',
      secondary: '8.2k ctx per slot',
    });
  });

  it('names the provider for a remote route rather than inventing a load state', () => {
    // Absent residency is the remote case by design — rendering it as `cold`
    // would advertise a VRAM load cost that does not exist.
    expect(
      describeBackend({ modelName: 'grok-4', provider: 'openrouter', contextMax: 131072 }),
    ).toEqual({
      tone: 'ok',
      primary: 'grok-4 · openrouter',
      secondary: '131.1k ctx per slot',
    });
  });

  it('drops the ctx line when the per-slot window is unknown', () => {
    expect(describeBackend({ modelName: 'gemma3', residency: 'ready', contextMax: 0 })).toEqual({
      tone: 'ok',
      primary: 'gemma3 · resident',
    });
  });

  it('reports no selection rather than guessing one', () => {
    expect(describeBackend({ modelName: null, contextMax: 0 })).toEqual({
      tone: 'idle',
      primary: 'no model selected',
    });
  });
});

describe('EmptyState', () => {
  it('renders the mark and the backend lines, reusing the picker residency dot', () => {
    act(() => {
      root.render(
        React.createElement(EmptyState, {
          modelName: 'qwen3.8-27b',
          residency: 'ready',
          contextMax: 32768,
          onScreen: false,
        }),
      );
    });

    expect(container.querySelector('#empty-mark')).not.toBeNull();
    expect(container.textContent).toContain('qwen3.8-27b · resident');
    expect(container.textContent).toContain('32.8k ctx per slot');
    // The same class the model picker uses, so the two can never disagree.
    expect(container.querySelector('.ms-dot--ready')).not.toBeNull();
  });

  it('asks only while it is on screen, and plays when the host says so', () => {
    const show = (key: string, onScreen: boolean): void =>
      act(() => {
        root.render(
          React.createElement(EmptyState, { key, modelName: 'gemma3', contextMax: 0, onScreen }),
        );
      });
    const host = (step: 'ask' | 'play'): void =>
      act(() => {
        window.dispatchEvent(new MessageEvent('message', { data: { type: 'opening', step } }));
      });
    const opening = (): Element | null => container.querySelector('#forge-opening');

    // Behind the history panel: silent, and a stray answer is not for it.
    show('first', false);
    host('ask');
    host('play');
    expect(posted).toEqual([]);
    expect(opening()).toBeNull();

    show('first', true);
    expect(posted).toEqual([{ type: 'openingReady' }]);
    expect(opening()).toBeNull();
    host('ask');
    expect(posted).toHaveLength(2);

    host('play');
    const first = opening();
    expect(first).not.toBeNull();
    expect(container.querySelector('#empty-mark')).toBeNull();
    // Left open overnight: the next day starts again from the first letter.
    host('play');
    expect(opening()).not.toBeNull();
    expect(opening()).not.toBe(first);

    // The next empty chat is a fresh mount: the watermark, not a second opening.
    show('second', true);
    expect(opening()).toBeNull();
    expect(container.querySelector('#empty-mark')).not.toBeNull();
  });

  it('asks again at the first movement or key of a new day', () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(new Date(2026, 11, 22, 18, 0));
      const show = (onScreen: boolean): void =>
        act(() => {
          root.render(
            React.createElement(EmptyState, { modelName: 'gemma3', contextMax: 0, onScreen }),
          );
        });
      const user = (type: string): void => void window.dispatchEvent(new Event(type));
      show(true);
      user('pointermove');
      user('keydown');
      expect(posted).toHaveLength(1);

      vi.setSystemTime(new Date(2026, 11, 23, 8, 0));
      user('pointermove');
      user('pointermove');
      expect(posted).toHaveLength(2);

      vi.setSystemTime(new Date(2026, 11, 24, 8, 0));
      user('keydown');
      expect(posted).toHaveLength(3);

      vi.setSystemTime(new Date(2026, 11, 25, 8, 0));
      show(false);
      user('pointermove');
      expect(posted).toHaveLength(3);
    } finally {
      vi.useRealTimers();
    }
  });

  it('waits for the session, and for the history panel to close', () => {
    const asks = (): number =>
      posted.filter((message) => (message as { type: string }).type === 'openingReady').length;
    act(() => root.render(React.createElement(App)));
    // Drawn empty before the session arrives: the chat may turn out to be an old one.
    expect(container.querySelector('#empty-state')).not.toBeNull();
    expect(asks()).toBe(0);

    act(() => {
      window.dispatchEvent(
        new MessageEvent('message', {
          data: {
            type: 'sessionSync',
            activeId: 'chat-1',
            tabs: [{ id: 'chat-1', title: 'Chat', createdAt: 1, updatedAt: 1 }],
            history: [],
            archived: [],
            waitingIds: [],
            messagesById: { 'chat-1': [] },
            rowWindowById: {},
          },
        }),
      );
    });
    expect(asks()).toBe(1);

    const history = container.querySelector<HTMLElement>('#history-toolbar-btn')!;
    act(() => history.click());
    expect(asks()).toBe(1);
    act(() => history.click());
    expect(asks()).toBe(2);
  });

  it('keeps the finished picture under reduced motion', () => {
    const css = readFileSync('webview-ui/styles/empty-state.css', 'utf8');
    const reduced = css.slice(css.indexOf('@media (prefers-reduced-motion: reduce)'));
    for (const part of ['#empty-mark', '#forge-opening > span', '.opening-o > svg']) {
      expect(reduced).toContain(`${part},`);
    }
    expect(reduced).toContain('animation: none;');
    // The chip stands where the O was, so the O must be gone.
    expect(reduced).toMatch(/\.opening-o > span \{\s*opacity: 0;/u);
  });
});
