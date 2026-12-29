/**
 * BL-113: the host answers a `loadOlderRows` request with an `olderRows`
 * message, and `processHostMessage` must dispatch it into the reducer as
 * `OLDER_ROWS`. The case was dropped when the listener moved out of App.tsx
 * (6c904c9a), so every chat longer than the 200-message tail stuck at
 * "Loading earlier messages…". The reducer itself is tested in
 * TranscriptTailMerge.test.ts; this file covers the inbound mapping.
 */
import { describe, expect, it, vi } from 'vitest';
import type { Dispatch } from 'react';
import type { HostToWebview } from '../../src/sidebar/messageBridge';
import type { Action } from '../../webview-ui/src/reducer';
import type { HostMessageListenerOptions } from '../../webview-ui/src/hostMessageHandler';

// webview-ui/src/vscode.ts calls acquireVsCodeApi() at module load.
(
  globalThis as unknown as { acquireVsCodeApi: () => { postMessage: (msg: unknown) => void } }
).acquireVsCodeApi = () => ({ postMessage: () => {} });

const { processHostMessage } = await import('../../webview-ui/src/hostMessageHandler');

const reply: HostToWebview = {
  type: 'olderRows',
  conversationId: 'chat-1',
  beforeMsg: 200,
  firstMsg: 150,
  totalMsgs: 300,
  epoch: 2,
  rows: [],
};

function listenerOptions(dispatch: ReturnType<typeof vi.fn>): HostMessageListenerOptions {
  return {
    dialogs: { handleHostMessage: () => false } as unknown as HostMessageListenerOptions['dialogs'],
    dispatch: dispatch as unknown as Dispatch<Action>,
    clearTellPrompts: () => {},
    reconcileSessionSync: () => {},
    setWorkspace: () => {},
    setWaitingIds: () => {},
    setTokenBudget: () => {},
  };
}

describe('processHostMessage — the olderRows reply reaches the reducer', () => {
  it('dispatches OLDER_ROWS carrying the whole host reply (BL-113)', () => {
    const dispatch = vi.fn();
    processHostMessage(reply, listenerOptions(dispatch));
    expect(dispatch).toHaveBeenCalledTimes(1);
    expect(dispatch).toHaveBeenCalledWith({ type: 'OLDER_ROWS', reply });
  });

  it('dispatches a stale refusal too, so the reducer clears the pending id', () => {
    const dispatch = vi.fn();
    const stale = { ...reply, error: 'stale' } as const;
    processHostMessage(stale, listenerOptions(dispatch));
    expect(dispatch).toHaveBeenCalledWith({ type: 'OLDER_ROWS', reply: stale });
  });
});
