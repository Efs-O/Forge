// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PendingPrompts } from '../../webview-ui/src/usePendingPrompts';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const posted: unknown[] = [];
(
  globalThis as unknown as { acquireVsCodeApi: () => { postMessage: (message: unknown) => void } }
).acquireVsCodeApi = () => ({ postMessage: (message: unknown) => posted.push(message) });

const React = await import('react');
const { usePendingPrompts } = await import('../../webview-ui/src/usePendingPrompts');

let container: HTMLDivElement;
let root: Root;
let latest: PendingPrompts | undefined;

function Probe(): null {
  latest = usePendingPrompts({
    dispatch: vi.fn(),
    activeConversationId: 'c1',
    streamingIds: new Set(['c1']),
    clearResumed: () => undefined,
  });
  return null;
}

beforeEach(() => {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  latest = undefined;
  posted.length = 0;
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

describe('mid-turn tell bubble', () => {
  it('leaves the queue when a sync carries the midTurn user row of that chat', () => {
    act(() => root.render(React.createElement(Probe)));
    act(() => latest?.handleSend('also check the tests', []));
    expect(latest?.queuedPrompts).toHaveLength(1);
    expect(latest?.queuedPrompts[0]).toMatchObject({ tell: true, conversationId: 'c1' });

    // A sync that does not carry c1 (the host left its rows out) keeps the bubble.
    act(() => latest?.reconcileSessionSync({}));
    expect(latest?.queuedPrompts).toHaveLength(1);

    // The sync that carries the tell as a midTurn user row clears it mid-turn.
    act(() =>
      latest?.reconcileSessionSync({
        c1: [{ role: 'user', content: 'also check the tests', midTurn: true }],
      }),
    );
    expect(latest?.queuedPrompts).toHaveLength(0);
  });
});
