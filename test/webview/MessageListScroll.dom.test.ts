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

let container: HTMLDivElement;
let root: Root;
let scrollTop: number;

function render(
  messages: Array<{ id: string; role: 'assistant'; content: string }>,
  active = true,
  conversationId = 'chat-1',
  streaming = true,
): void {
  act(() => {
    root.render(
      React.createElement(MessageList, {
        messages,
        queuedPrompts: [],
        onCancelQueuedPrompt: () => undefined,
        onSendQueuedPromptNow: () => undefined,
        streaming,
        conversationId,
        active,
        activityView: 'full',
        thinkingDisplay: 'preview',
      }),
    );
  });
}

beforeEach(() => {
  scrollTop = 0;
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

function setScrollGeometry(pane: HTMLElement): void {
  Object.defineProperties(pane, {
    scrollHeight: { configurable: true, get: () => 1200 },
    clientHeight: { configurable: true, get: () => 300 },
    scrollTop: {
      configurable: true,
      get: () => scrollTop,
      set: (value: number) => {
        scrollTop = value;
      },
    },
  });
}

/**
 * Hands requestAnimationFrame to the test: frames sit in a map until
 * `stepFrame()` runs them with a moving timestamp, so a glide is observed
 * frame by frame with no real timers. `cancelled()` records every
 * cancelAnimationFrame call, which is how a test sees a running loop being
 * killed and re-armed.
 */
function stubFrames(): { stepFrame: () => void; pending: () => number; cancelled: () => number[] } {
  let nextId = 1;
  const frames = new Map<number, FrameRequestCallback>();
  const cancelled: number[] = [];
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
    const id = nextId++;
    frames.set(id, callback);
    return id;
  });
  vi.stubGlobal('cancelAnimationFrame', (id: number) => {
    cancelled.push(id);
    frames.delete(id);
  });
  let frameTime = 0;
  return {
    stepFrame: () => {
      const callbacks = [...frames.values()];
      frames.clear();
      frameTime += 17;
      act(() => callbacks.forEach((callback) => callback(frameTime)));
    },
    pending: () => frames.size,
    cancelled: () => cancelled,
  };
}

describe('MessageList scroll intent', () => {
  it('continues following after a layout-driven upward scroll event', async () => {
    const glide = stubFrames();
    render([]);
    const pane = container.querySelector<HTMLElement>('.messages-pane')!;
    setScrollGeometry(pane);
    scrollTop = 400;
    act(() => {
      pane.dispatchEvent(new Event('scroll'));
    });

    render([{ id: 'a1', role: 'assistant', content: 'New streamed text' }]);
    // The streaming follow is a glide, not a snap: it travels over frames.
    await act(async () => {});
    expect(scrollTop).toBe(400);
    glide.stepFrame();
    expect(scrollTop).toBeGreaterThan(400);
    expect(scrollTop).toBeLessThan(900);
    for (let i = 0; i < 60 && glide.pending() > 0; i++) glide.stepFrame();
    // It lands on the true bottom - scrollHeight - clientHeight, the clamp a
    // browser applies to the instant path's scrollTo overshoot.
    expect(scrollTop).toBe(900);
    expect(glide.pending()).toBe(0);
  });

  it('stops the glide when the reader moves the view mid-flight', async () => {
    const glide = stubFrames();
    render([]);
    const pane = container.querySelector<HTMLElement>('.messages-pane')!;
    setScrollGeometry(pane);
    render([{ id: 'a1', role: 'assistant', content: 'New streamed text' }]);
    await act(async () => {});
    glide.stepFrame();
    const written = scrollTop;
    expect(written).toBeGreaterThan(0);
    // A drag or flick the intent listeners did not see: the view moved by more
    // than the write tolerance, so the glide yields and the reader keeps it.
    scrollTop = written - 100;
    glide.stepFrame();
    expect(glide.pending()).toBe(0);
    expect(scrollTop).toBe(written - 100);
  });

  // An expanded thinking block streams a DOM change every frame while the
  // model thinks. Each change re-triggers the streaming follow; the running
  // glide must survive it and keep reading the new target instead of being
  // cancelled and restarted from scratch - a restart clears the write
  // tolerance and the frame clock, and when changes land every frame the
  // loop never completes a step and the view stops following. jsdom steps
  // frames by hand, so the browser's same-frame cancel race is not
  // observable here; the decision this test pins is the one the fix changes.
  it('keeps a running follow glide alive across streamed mutations', async () => {
    const glide = stubFrames();
    render([]);
    const pane = container.querySelector<HTMLElement>('.messages-pane')!;
    let height = 1200;
    Object.defineProperties(pane, {
      scrollHeight: { configurable: true, get: () => height },
      clientHeight: { configurable: true, get: () => 300 },
      scrollTop: {
        configurable: true,
        get: () => scrollTop,
        set: (value: number) => {
          scrollTop = value;
        },
      },
    });
    scrollTop = 400;

    // The first mutation arms the glide (and cancels the mount-time settle);
    // one frame carries it partway to the bottom of 1200 - 300 = 900.
    render([{ id: 'a1', role: 'assistant', content: 'First streamed line' }]);
    await act(async () => {});
    glide.stepFrame();
    const midFlight = scrollTop;
    expect(midFlight).toBeGreaterThan(400);
    expect(midFlight).toBeLessThan(900);
    expect(glide.pending()).toBe(1);
    const cancelsAfterFirstMutation = glide.cancelled().length;

    // A second mutation lands while the glide is still in flight, with the
    // transcript taller than before: no cancel, still exactly one frame
    // pending - the same loop, re-reading the target.
    height = 1500;
    render([
      { id: 'a1', role: 'assistant', content: 'First streamed line' },
      { id: 'a2', role: 'assistant', content: 'Second streamed line' },
    ]);
    await act(async () => {});
    expect(glide.cancelled()).toHaveLength(cancelsAfterFirstMutation);
    expect(glide.pending()).toBe(1);

    // The reader nudges the view further than the write tolerance mid-glide:
    // the surviving loop sees the move against its last write and yields.
    scrollTop = midFlight - 2.5;
    act(() => {
      pane.dispatchEvent(new Event('scroll'));
    });
    glide.stepFrame();
    expect(glide.pending()).toBe(0);
    expect(scrollTop).toBe(midFlight - 2.5);

    // The next mutation re-arms from the reader's position and lands on the
    // new bottom of 1500 - 300 = 1200.
    render([
      { id: 'a1', role: 'assistant', content: 'First streamed line' },
      { id: 'a2', role: 'assistant', content: 'Second streamed line' },
      { id: 'a3', role: 'assistant', content: 'Third streamed line' },
    ]);
    await act(async () => {});
    for (let i = 0; i < 60 && glide.pending() > 0; i++) glide.stepFrame();
    expect(scrollTop).toBe(1200);
    expect(glide.pending()).toBe(0);
  });

  it('settles instantly under reduced motion', async () => {
    vi.stubGlobal('matchMedia', (query: string) => ({
      matches: query.includes('prefers-reduced-motion: reduce'),
      media: query,
      onchange: null,
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
      dispatchEvent: () => false,
    }));
    stubFrames();
    render([]);
    const pane = container.querySelector<HTMLElement>('.messages-pane')!;
    setScrollGeometry(pane);
    render([{ id: 'a1', role: 'assistant', content: 'New streamed text' }]);
    await act(async () => {});
    // No glide: the instant settle already wrote the bottom, and no frame has
    // run to move anything.
    expect(scrollTop).toBe(1200);
  });

  it('jumps to the bottom instantly when switching tabs', () => {
    render([{ id: 'a1', role: 'assistant', content: 'Old chat' }]);
    const pane = container.querySelector<HTMLElement>('.messages-pane')!;
    setScrollGeometry(pane);
    scrollTop = 0;
    // Switching tabs settles the new transcript instantly - streaming or not,
    // a switch never glides.
    render([{ id: 'b1', role: 'assistant', content: 'New chat' }], true, 'chat-2');
    expect(scrollTop).toBe(1200);
  });

  it('stops following after the reader wheels up and preserves their position', () => {
    render([]);
    const pane = container.querySelector<HTMLElement>('.messages-pane')!;
    setScrollGeometry(pane);
    act(() => {
      pane.dispatchEvent(new WheelEvent('wheel', { deltaY: -80 }));
    });
    scrollTop = 400;
    act(() => {
      pane.dispatchEvent(new Event('scroll'));
    });

    render([{ id: 'a1', role: 'assistant', content: 'New streamed text' }]);
    expect(scrollTop).toBe(400);
  });

  it('stops following after keyboard navigation in the transcript', () => {
    render([]);
    const pane = container.querySelector<HTMLElement>('.messages-pane')!;
    setScrollGeometry(pane);
    act(() => {
      pane.dispatchEvent(new KeyboardEvent('keydown', { key: 'PageUp', bubbles: true }));
    });
    scrollTop = 400;
    act(() => {
      pane.dispatchEvent(new Event('scroll'));
    });

    render([{ id: 'a1', role: 'assistant', content: 'New streamed text' }]);
    expect(scrollTop).toBe(400);
  });

  it('keeps settling through delayed height corrections until several stable frames', () => {
    let nextId = 1;
    let height = 1000;
    const frames = new Map<number, FrameRequestCallback>();
    vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
      const id = nextId++;
      frames.set(id, callback);
      return id;
    });
    vi.stubGlobal('cancelAnimationFrame', (id: number) => frames.delete(id));

    render([]);
    const pane = container.querySelector<HTMLElement>('.messages-pane')!;
    setScrollGeometry(pane);
    Object.defineProperty(pane, 'scrollHeight', { configurable: true, get: () => height });
    render([], false);
    render([], true);

    const stepFrame = () => {
      const pending = [...frames.values()];
      frames.clear();
      act(() => pending.forEach((callback) => callback(0)));
    };
    stepFrame();
    height = 1400;
    stepFrame();
    for (let i = 0; i < 4; i++) stepFrame();

    expect(scrollTop).toBe(1400);
    expect(frames.size).toBe(0);
  });

  it('glides to the bottom on image load while streaming instead of snapping', () => {
    const glide = stubFrames();
    render([{ id: 'a1', role: 'assistant', content: 'Streaming' }], true);
    const pane = container.querySelector<HTMLElement>('.messages-pane')!;
    let height = 1200;
    Object.defineProperty(pane, 'clientHeight', { configurable: true, get: () => 500 });
    Object.defineProperty(pane, 'scrollHeight', { configurable: true, get: () => height });
    Object.defineProperty(pane, 'scrollTop', {
      configurable: true,
      get: () => scrollTop,
      set: (value: number) => {
        scrollTop = value;
      },
    });
    scrollTop = 700;

    height = 1500;
    act(() => {
      pane.dispatchEvent(new Event('load'));
    });

    // Mid-glide: has not snapped to the new bottom (1000) before frames step.
    expect(scrollTop).toBe(700);
    glide.stepFrame();
    expect(scrollTop).toBeGreaterThan(700);
    expect(scrollTop).toBeLessThan(1000);

    for (let i = 0; i < 60 && glide.pending() > 0; i++) glide.stepFrame();
    expect(scrollTop).toBe(1000);
  });

  it('still snaps to the bottom on image load outside streaming', () => {
    stubFrames();
    render([{ id: 'a1', role: 'assistant', content: 'Settled' }], true, 'chat-1', false);
    const pane = container.querySelector<HTMLElement>('.messages-pane')!;
    let height = 1200;
    Object.defineProperty(pane, 'clientHeight', { configurable: true, get: () => 500 });
    Object.defineProperty(pane, 'scrollHeight', { configurable: true, get: () => height });
    Object.defineProperty(pane, 'scrollTop', {
      configurable: true,
      get: () => scrollTop,
      set: (value: number) => {
        scrollTop = value;
      },
    });
    scrollTop = 700;

    height = 1500;
    act(() => {
      pane.dispatchEvent(new Event('load'));
    });

    expect(scrollTop).toBe(1500);
  });
});
