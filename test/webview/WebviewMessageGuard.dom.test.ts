// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentBoardStateMessage } from '../../src/agentMesh/board/AgentBoardPanelMessages';
import type { SessionSyncMsg } from '../../src/sidebar/messageBridge';
import { useConversationDrafts } from '../../webview-ui/src/components/useConversationDrafts';
import { isTypedMessage } from '../../webview-ui/src/messageGuard';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const posted: unknown[] = [];
(
  globalThis as unknown as {
    acquireVsCodeApi: () => {
      postMessage: (msg: unknown) => void;
      getState: () => undefined;
      setState: () => void;
    };
  }
).acquireVsCodeApi = () => ({
  postMessage: (msg: unknown) => posted.push(msg),
  getState: () => undefined,
  setState: () => undefined,
});

const React = await import('react');
const { App } = await import('../../webview-ui/src/App');

const MALFORMED_PAYLOADS: unknown[] = [null, undefined, 'noise', 42, {}];

function dispatchMalformedPayloads(): void {
  for (const payload of MALFORMED_PAYLOADS) {
    window.dispatchEvent(new MessageEvent('message', { data: payload }));
  }
}

describe('isTypedMessage', () => {
  it('rejects null, primitives, arrays, and objects without a string type', () => {
    for (const payload of [...MALFORMED_PAYLOADS, true, [], { type: 123 }, { type: null }]) {
      expect(isTypedMessage(payload)).toBe(false);
    }
  });

  it('accepts objects with a string type property', () => {
    expect(isTypedMessage({ type: 'setInput' })).toBe(true);
    expect(isTypedMessage({ type: 'notice', message: 'ok' })).toBe(true);
  });
});

describe('window message listener guards', () => {
  const uncaught: unknown[] = [];
  const onWindowError = (event: ErrorEvent): void => {
    uncaught.push(event.error ?? event.message);
    event.preventDefault();
  };

  beforeEach(() => {
    uncaught.length = 0;
    window.addEventListener('error', onWindowError);
  });

  afterEach(() => {
    window.removeEventListener('error', onWindowError);
  });

  it('useConversationDrafts ignores malformed messages and still handles setInput and voiceTranscript', () => {
    const container = document.createElement('div');
    const root = createRoot(container);
    const openIds = new Set(['conv-1']);
    const report = vi.fn();
    const prune = vi.fn();
    let draft!: ReturnType<typeof useConversationDrafts>;

    function Composer(): React.ReactElement {
      draft = useConversationDrafts({
        activeConversationId: 'conv-1',
        retentionReady: true,
        openConversationIds: openIds,
        onDraftBearingConversationIds: report,
        attachmentDraftIds: [],
        pruneAttachments: prune,
      });
      return React.createElement('span', null, draft.text);
    }

    try {
      act(() => {
        root.render(React.createElement(Composer));
      });
      act(() => {
        draft.setText('initial');
      });
      act(() => {
        dispatchMalformedPayloads();
      });
      expect(uncaught).toEqual([]);
      expect(container.textContent).toBe('initial');

      act(() => {
        window.dispatchEvent(
          new MessageEvent('message', {
            data: { type: 'setInput', conversationId: 'conv-1', text: 'recovered' },
          }),
        );
      });
      expect(container.textContent).toBe('initial\n\nrecovered');

      act(() => {
        window.dispatchEvent(
          new MessageEvent('message', {
            data: { type: 'voiceTranscript', conversationId: 'conv-1', text: 'spoken' },
          }),
        );
      });
      expect(container.textContent).toBe('initial\n\nrecovered spoken');
    } finally {
      act(() => {
        root.unmount();
      });
    }
  });

  it('App (useHostMessageListener and useJobsPanel) ignores malformed messages and processes valid host messages', () => {
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root: Root = createRoot(container);

    try {
      act(() => {
        root.render(React.createElement(App));
      });
      act(() => {
        dispatchMalformedPayloads();
      });
      expect(uncaught).toEqual([]);

      const syncMsg: SessionSyncMsg = {
        type: 'sessionSync',
        activeId: 'conv-1',
        tabs: [
          {
            id: 'conv-1',
            title: 'Test Session',
            createdAt: 1,
            updatedAt: 2,
            messageCount: 1,
          },
        ],
        history: [],
        rowWindowById: {},
        archived: [],
        waitingIds: [],
        messagesById: {
          'conv-1': [{ role: 'user', content: 'hello world' }],
        },
      };
      act(() => {
        window.dispatchEvent(new MessageEvent('message', { data: syncMsg }));
      });
      expect(uncaught).toEqual([]);
      expect(container.textContent).toContain('hello world');
    } finally {
      act(() => {
        root.unmount();
      });
      container.remove();
    }
  });

  it('AgentBoard (useAgentBoardPanelState) ignores malformed messages and processes valid board messages', async () => {
    const appRoot = document.createElement('div');
    appRoot.id = 'app';
    document.body.appendChild(appRoot);

    try {
      await act(async () => {
        await import('../../webview-ui/src/agentBoard/index');
      });

      act(() => {
        dispatchMalformedPayloads();
        window.dispatchEvent(new MessageEvent('message', { data: { type: 'unrelated' } }));
      });
      expect(uncaught).toEqual([]);

      act(() => {
        window.dispatchEvent(
          new MessageEvent('message', {
            data: { type: 'notice', message: 'Board notice ok' },
          }),
        );
      });
      expect(appRoot.textContent).toContain('Board notice ok');

      const stateMsg: AgentBoardStateMessage = {
        type: 'state',
        threads: [
          {
            id: 'thread-1',
            title: 'Guard Thread',
            state: 'open',
            lastActivity: 1000,
            events: [],
          },
        ],
        workspaceAvailable: true,
        busEnabled: true,
        chats: [],
        toOptions: {},
      };
      act(() => {
        window.dispatchEvent(new MessageEvent('message', { data: stateMsg }));
      });
      expect(uncaught).toEqual([]);
      expect(appRoot.textContent).toContain('Guard Thread');
    } finally {
      appRoot.remove();
    }
  });
});
