import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type * as vscode from 'vscode';
import { ForgeOpening, OPENING_DAY_KEY } from '../../src/sidebar/forgeOpening';
import type { HostToWebview } from '../../src/sidebar/messageBridge';
import {
  createProviderWebviewActions,
  type ProviderWebviewCapabilities,
} from '../../src/sidebar/providerWebviewActions';
import { routeWebviewMessage } from '../../src/sidebar/webviewMessageRouter';
import { fireWindowFocus, windowStateListenerCount } from '../support/vscode';

const ASK = { type: 'opening', step: 'ask' };
const PLAY = { type: 'opening', step: 'play' };

/** One store for every window, the way VS Code shares `globalState`. */
function memento(initial: Record<string, unknown> = {}): vscode.Memento {
  const data = new Map(Object.entries(initial));
  return {
    keys: () => [...data.keys()],
    get: (key: string) => data.get(key),
    update: (key: string, value: unknown) => {
      data.set(key, value);
      return Promise.resolve();
    },
  } as unknown as vscode.Memento;
}

const open: ForgeOpening[] = [];

function sidebar(state: vscode.Memento | undefined) {
  const posted: HostToWebview[] = [];
  const screen = { visible: true, empty: true };
  const opening = new ForgeOpening({
    state,
    view: () => ({ visible: screen.visible }) as unknown as vscode.WebviewView,
    activeChatIsEmpty: () => screen.empty,
    post: (message) => posted.push(message),
  });
  open.push(opening);
  const actions = createProviderWebviewActions({
    openingReady: () => opening.ready(),
    promptRouter: { route: () => undefined },
  } as unknown as ProviderWebviewCapabilities);
  return {
    opening,
    posted,
    screen,
    /** Exactly what the webview sends. */
    ready: () => routeWebviewMessage(actions, { type: 'openingReady' }),
  };
}

beforeEach(() => {
  vi.useFakeTimers({ now: new Date(2026, 11, 22, 23, 59) });
});

afterEach(() => {
  for (const opening of open.splice(0)) opening.dispose();
  fireWindowFocus(true);
  vi.useRealTimers();
});

describe('the once-a-day opening', () => {
  it('plays once a local day, also in a window that was open all along', () => {
    const state = memento();
    const { posted, ready } = sidebar(state);
    ready();
    expect(posted).toEqual([PLAY]);
    expect(state.get(OPENING_DAY_KEY)).toBe('2026-12-22');
    ready();
    expect(posted).toHaveLength(1);

    vi.setSystemTime(new Date(2026, 11, 23, 0, 1));
    ready();
    expect(posted).toEqual([PLAY, PLAY]);
  });

  it('plays in one window only', () => {
    const state = memento();
    const first = sidebar(state);
    const second = sidebar(state);
    first.ready();
    second.ready();
    expect(second.posted).toEqual([]);
  });

  it('does not use the day up while nobody can see it', () => {
    const state = memento();
    const { opening, posted, screen, ready } = sidebar(state);

    screen.visible = false;
    ready();
    screen.visible = true;
    screen.empty = false;
    ready();
    screen.empty = true;
    fireWindowFocus(false);
    ready();
    expect(posted).toEqual([]);
    expect(state.get(OPENING_DAY_KEY)).toBeUndefined();

    // Back in view: the host asks, and the webview answers if a chat is still empty.
    fireWindowFocus(true);
    opening.seen();
    expect(posted).toEqual([ASK, ASK]);
    expect(state.get(OPENING_DAY_KEY)).toBeUndefined();
    ready();
    expect(posted.at(-1)).toEqual(PLAY);
    fireWindowFocus(true);
    expect(posted).toHaveLength(3);
  });

  it('treats an unreadable stored value as not shown, and never plays without a store', () => {
    const unreadable = sidebar(memento({ [OPENING_DAY_KEY]: 7 }));
    unreadable.ready();
    expect(unreadable.posted).toEqual([PLAY]);
    const storeless = sidebar(undefined);
    storeless.ready();
    expect(storeless.posted).toEqual([]);
  });

  it('stops watching the window when disposed', () => {
    const before = windowStateListenerCount();
    const { opening } = sidebar(memento());
    expect(windowStateListenerCount()).toBe(before + 1);
    opening.dispose();
    expect(windowStateListenerCount()).toBe(before);
  });
});
