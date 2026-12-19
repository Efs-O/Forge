// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
(
  globalThis as unknown as { acquireVsCodeApi: () => { postMessage: (message: unknown) => void } }
).acquireVsCodeApi = () => ({ postMessage: () => undefined });

const React = await import('react');
const { MessageList } = await import('../../webview-ui/src/components/MessageList');
const { streamReveal } = await import('../../webview-ui/src/streamReveal');

let container: HTMLDivElement;
let root: Root;

function render(content: string): void {
  act(() => {
    root.render(
      React.createElement(MessageList, {
        messages: [{ id: 'a1', role: 'assistant', content }],
        queuedPrompts: [],
        onCancelQueuedPrompt: () => undefined,
        onSendQueuedPromptNow: () => undefined,
        streaming: true,
        conversationId: 'chat-1',
        active: true,
        activityView: 'full',
        thinkingDisplay: 'preview',
      }),
    );
  });
}

beforeEach(() => {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  streamReveal.clear();
  vi.unstubAllGlobals();
});

/** Hands requestAnimationFrame to the test; frames run on demand, no timers. */
function stubFrames(): { stepFrame: () => void } {
  let nextId = 1;
  const frames = new Map<number, FrameRequestCallback>();
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
    const id = nextId++;
    frames.set(id, callback);
    return id;
  });
  vi.stubGlobal('cancelAnimationFrame', (id: number) => frames.delete(id));
  let frameTime = 0;
  return {
    stepFrame: () => {
      const callbacks = [...frames.values()];
      frames.clear();
      frameTime += 17;
      act(() => callbacks.forEach((callback) => callback(frameTime)));
    },
  };
}

const shown = (): string => container.querySelector('.msg.assistant')?.textContent ?? '';

describe('stream reveal display', () => {
  it('shows a burst a few characters per frame while the stored text stays whole', () => {
    const glide = stubFrames();
    const burst = 'The quick brown fox jumps over the lazy dog and keeps running.';
    streamReveal.enqueue('chat-1', 'content', burst, '');
    render(burst);

    // The display starts empty: the first frame has not run.
    expect(shown()).toBe('');
    glide.stepFrame();
    // A burst reveals over several frames - the first frame shows a few
    // characters, never the whole clump.
    const afterFirst = shown();
    expect(afterFirst.length).toBeGreaterThan(0);
    expect(afterFirst.length).toBeLessThan(burst.length);
    for (let i = 0; i < 40 && shown().length < burst.length; i++) glide.stepFrame();
    expect(shown()).toBe(burst);
  });

  it('shows everything at once when the turn ends', () => {
    const glide = stubFrames();
    const burst = 'The quick brown fox jumps over the lazy dog and keeps running.';
    streamReveal.enqueue('chat-1', 'content', burst, '');
    render(burst);
    glide.stepFrame();
    expect(shown().length).toBeLessThan(burst.length);
    // The turn's end flushes the queue: no frames needed, the rest shows now.
    act(() => {
      streamReveal.flush('chat-1');
    });
    expect(shown()).toBe(burst);
  });
});
