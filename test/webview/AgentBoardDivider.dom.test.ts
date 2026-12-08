// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const React = await import('react');
const { useAgentBoardDivider } = await import('../../webview-ui/src/agentBoard/useDivider');

let container: HTMLDivElement;
let root: Root;
let captured: number[];
let released: number[];
let saved: number[];

function Harness(): React.ReactElement {
  const [width, setWidth] = React.useState(300);
  const divider = useAgentBoardDivider(width, setWidth, (next: number) => saved.push(next));
  return React.createElement(
    'main',
    { className: 'ab-root' },
    React.createElement('div', {
      className: 'ab-divider',
      role: 'separator',
      onPointerDown: divider.start,
      onPointerMove: divider.move,
      onPointerUp: divider.finish,
      onPointerCancel: divider.finish,
      onLostPointerCapture: divider.finish,
    }),
    React.createElement('span', { id: 'width' }, String(width)),
  );
}

function pointer(type: string, pointerId: number, clientX: number): void {
  const target = container.querySelector('.ab-divider') as HTMLElement;
  act(() => {
    target.dispatchEvent(
      new PointerEvent(type, { bubbles: true, cancelable: true, pointerId, clientX }),
    );
  });
}

function widthText(): string {
  return container.querySelector('#width')?.textContent ?? '';
}

beforeEach(() => {
  captured = [];
  released = [];
  saved = [];
  // jsdom implements PointerEvent but no pointer capture; a real browser has
  // both, and the point of BL-061 is that the divider asks for the capture.
  Element.prototype.setPointerCapture = (id: number): void => void captured.push(id);
  Element.prototype.releasePointerCapture = (id: number): void => void released.push(id);
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => root.render(React.createElement(Harness)));
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

describe('agent board divider drag', () => {
  it('follows the pointer, then saves the width and clears the drag classes on pointerup', () => {
    pointer('pointerdown', 1, 300);
    expect(captured).toEqual([1]);
    expect(container.querySelector('.ab-divider')?.classList.contains('ab-drag')).toBe(true);
    expect(document.body.classList.contains('ab-dragging')).toBe(true);
    pointer('pointermove', 1, 420);
    expect(widthText()).toBe('420');
    expect(saved).toEqual([]);
    pointer('pointerup', 1, 420);
    expect(saved).toEqual([420]);
    expect(released).toEqual([1]);
    expect(container.querySelector('.ab-divider')?.classList.contains('ab-drag')).toBe(false);
    expect(document.body.classList.contains('ab-dragging')).toBe(false);
  });

  it('saves the width when the drag is cancelled instead of never ending', () => {
    // BL-061: the old drag had no cancel path at all, so a pointer that ended
    // without a `mouseup` reaching this webview never saved its width.
    pointer('pointerdown', 1, 300);
    pointer('pointermove', 1, 460);
    pointer('pointercancel', 1, 460);
    expect(saved).toEqual([460]);
    expect(released).toEqual([1]);
    expect(container.querySelector('.ab-divider')?.classList.contains('ab-drag')).toBe(false);
    expect(document.body.classList.contains('ab-dragging')).toBe(false);
  });

  it('saves the width when capture is lost without an up or a cancel', () => {
    pointer('pointerdown', 1, 300);
    pointer('pointermove', 1, 430);
    pointer('lostpointercapture', 1, 430);
    expect(saved).toEqual([430]);
    expect(container.querySelector('.ab-divider')?.classList.contains('ab-drag')).toBe(false);
    expect(document.body.classList.contains('ab-dragging')).toBe(false);
  });

  it('ignores another pointer and any move after the drag ended', () => {
    pointer('pointerdown', 1, 300);
    pointer('pointermove', 2, 500);
    expect(widthText()).toBe('300');
    pointer('pointermove', 1, 410);
    expect(widthText()).toBe('410');
    pointer('pointerup', 1, 410);
    pointer('pointermove', 1, 250);
    expect(widthText()).toBe('410');
    expect(saved).toEqual([410]);
    pointer('pointercancel', 1, 250);
    expect(saved).toEqual([410]);
  });

  it('clamps the dragged width to the panel range', () => {
    pointer('pointerdown', 1, 300);
    pointer('pointermove', 1, 900);
    expect(widthText()).toBe('520');
    pointer('pointerup', 1, 900);
    expect(saved).toEqual([520]);
    pointer('pointerdown', 2, 300);
    pointer('pointermove', 2, 10);
    expect(widthText()).toBe('200');
    pointer('pointercancel', 2, 10);
    expect(saved).toEqual([520, 200]);
  });
});

describe('agent board panel wiring', () => {
  // The panel module renders itself on import, so this mounts the real
  // `AgentBoard` and drives the divider it renders: the wiring, not just the hook.
  it('wires the divider so a cancelled drag still ends and saves', async () => {
    const stateSets: Array<{ leftWidth?: number }> = [];
    (globalThis as unknown as { acquireVsCodeApi: () => unknown }).acquireVsCodeApi = () => ({
      postMessage: (): void => undefined,
      getState: () => undefined,
      setState: (state: { leftWidth?: number }): void => void stateSets.push(state),
    });
    const app = document.createElement('div');
    app.id = 'app';
    document.body.appendChild(app);
    try {
      await act(async () => {
        await import('../../webview-ui/src/agentBoard/index');
      });
      const divider = app.querySelector('.ab-divider') as HTMLElement;
      divider.dispatchEvent(
        new PointerEvent('pointerdown', {
          bubbles: true,
          cancelable: true,
          pointerId: 7,
          clientX: 300,
        }),
      );
      divider.dispatchEvent(
        new PointerEvent('pointermove', {
          bubbles: true,
          cancelable: true,
          pointerId: 7,
          clientX: 470,
        }),
      );
      expect(stateSets).toEqual([]);
      divider.dispatchEvent(
        new PointerEvent('pointercancel', {
          bubbles: true,
          cancelable: true,
          pointerId: 7,
          clientX: 470,
        }),
      );
      expect(stateSets).toEqual([{ leftWidth: 470 }]);
      expect(divider.classList.contains('ab-drag')).toBe(false);
      expect(document.body.classList.contains('ab-dragging')).toBe(false);
      // A capture lost with no up and no cancel must end the drag too.
      divider.dispatchEvent(
        new PointerEvent('pointerdown', {
          bubbles: true,
          cancelable: true,
          pointerId: 8,
          clientX: 300,
        }),
      );
      divider.dispatchEvent(
        new PointerEvent('pointermove', {
          bubbles: true,
          cancelable: true,
          pointerId: 8,
          clientX: 500,
        }),
      );
      divider.dispatchEvent(
        new PointerEvent('lostpointercapture', {
          bubbles: true,
          cancelable: true,
          pointerId: 8,
          clientX: 500,
        }),
      );
      expect(stateSets).toEqual([{ leftWidth: 470 }, { leftWidth: 500 }]);
      expect(divider.classList.contains('ab-drag')).toBe(false);
      expect(document.body.classList.contains('ab-dragging')).toBe(false);
    } finally {
      app.remove();
    }
  });
});
