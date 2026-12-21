// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

type HostToWebviewMsg = import('../../src/sidebar/messageBridge').HostToWebview;
type WebviewToHostMsg = import('../../src/sidebar/messageBridge').WebviewToHost;

const posted: WebviewToHostMsg[] = [];
(
  globalThis as unknown as {
    acquireVsCodeApi?: () => {
      postMessage: (msg: WebviewToHostMsg) => void;
      getState: () => undefined;
      setState: () => void;
    };
  }
).acquireVsCodeApi = () => ({
  postMessage: (msg) => void posted.push(msg),
  getState: () => undefined,
  setState: () => {},
});

const React = await import('react');
const { InputRow } = await import('../../webview-ui/src/components/InputRow');
const { hostMessageToAction } = await import('../../webview-ui/src/hostActions');
const { reducer, initialState } = await import('../../webview-ui/src/reducer');

let container: HTMLDivElement;
let root: Root;
let capturedPointers: number[];

beforeEach(() => {
  posted.length = 0;
  capturedPointers = [];
  // jsdom implements PointerEvent but no pointer capture (the AgentBoardDivider
  // tests do the same); a real browser has both, and the hold gesture asks for it.
  Element.prototype.setPointerCapture = (id: number): void => void capturedPointers.push(id);
  Element.prototype.releasePointerCapture = (): void => {};
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.useRealTimers();
  Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });
});

interface HarnessProps {
  activeConversationId: string;
  openIds: ReadonlySet<string>;
  onSend: ReturnType<typeof vi.fn<React.ComponentProps<typeof InputRow>['onSend']>>;
}

/**
 * Mirrors the app's wiring: the reducer owns `voiceEnabled`/`voiceMode` (the
 * models message) and `voiceStateById` (`voiceState` messages), and InputRow
 * receives them as props. The transcript path lives in the draft hook inside
 * InputRow, exactly as in App.tsx.
 */
function VoiceHarness(props: HarnessProps): React.ReactElement {
  const [state, dispatch] = React.useReducer(reducer, initialState);
  React.useEffect(() => {
    const handler = (event: MessageEvent<HostToWebviewMsg>): void => {
      const action = hostMessageToAction(event.data);
      if (action) dispatch(action);
    };
    window.addEventListener('message', handler);
    return () => window.removeEventListener('message', handler);
  }, []);
  return React.createElement(InputRow, {
    onSend: props.onSend,
    onCancel: vi.fn(),
    streaming: false,
    backendReady: true,
    prefillText: null,
    onPrefillConsumed: vi.fn(),
    clankerMode: false,
    onRunSlashCommand: vi.fn(),
    slashCommands: [],
    models: [],
    activeModel: null,
    onModelChange: vi.fn(),
    modelPickerDisabled: false,
    remote: { transports: [], paired: false },
    activeConversationId: props.activeConversationId,
    retentionReady: true,
    openConversationIds: props.openIds,
    onDraftBearingConversationIds: vi.fn(),
    nextSuggestion: undefined,
    onNextSuggestionCleared: vi.fn(),
    voiceEnabled: state.voiceEnabled,
    voiceMode: state.voiceMode,
    voiceState: state.voiceStateById.get(props.activeConversationId),
    budget: { tokenUsed: 129_000, tokenMax: 262_144 },
  });
}

function renderHarness(
  options: {
    activeConversationId?: string;
    openIds?: ReadonlySet<string>;
    onSend?: ReturnType<typeof vi.fn<React.ComponentProps<typeof InputRow>['onSend']>>;
  } = {},
): ReturnType<typeof vi.fn<React.ComponentProps<typeof InputRow>['onSend']>> {
  const onSend = options.onSend ?? vi.fn<React.ComponentProps<typeof InputRow>['onSend']>();
  act(() => {
    root.render(
      React.createElement(VoiceHarness, {
        activeConversationId: options.activeConversationId ?? 'test-conversation',
        openIds: options.openIds ?? new Set(['test-conversation']),
        onSend,
      }),
    );
  });
  return onSend;
}

function mic(): HTMLButtonElement | null {
  return container.querySelector('#mic-btn');
}

function prompt(): HTMLTextAreaElement {
  return container.querySelector('#prompt')!;
}

function pointer(type: string, target: EventTarget, pointerId = 1): void {
  act(() => {
    target.dispatchEvent(new PointerEvent(type, { bubbles: true, cancelable: true, pointerId }));
  });
}

function hostMessage(message: HostToWebviewMsg): void {
  act(() => {
    window.dispatchEvent(new MessageEvent('message', { data: message }));
  });
}

/** The models-message refresh that arms the mic button, as applyForgeConfig posts it. */
function enableVoice(mode: 'hold' | 'tap'): void {
  hostMessage({ type: 'models', models: [], active: null, voiceEnabled: true, voiceMode: mode });
}

function typeDraft(value: string): void {
  const textarea = prompt();
  const setValue = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(textarea), 'value')!.set!;
  act(() => {
    setValue.call(textarea, value);
    textarea.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

function voiceStarts(): number {
  return posted.filter((msg) => msg.type === 'voiceStart').length;
}
function voiceStops(): number {
  return posted.filter((msg) => msg.type === 'voiceStop').length;
}

describe('mic button visibility (AC7)', () => {
  it('is absent until the models message carries voiceEnabled', () => {
    renderHarness();
    expect(mic()).toBeNull();
    enableVoice('hold');
    expect(mic()).not.toBeNull();
  });

  it('sits in the lane before the send button', () => {
    renderHarness();
    enableVoice('hold');
    const laneEnd = container.querySelector('.lane-end')!;
    expect(laneEnd.querySelector('#mic-btn')).not.toBeNull();
    expect(laneEnd.querySelector('#btn-send')).not.toBeNull();
    // DOM order: mic first, then Send.
    expect(
      laneEnd
        .querySelector('.voice-cluster')!
        .compareDocumentPosition(laneEnd.querySelector('#btn-send')!),
    ).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
  });

  it('sits the context budget in the lane before the mic cluster when tokenMax > 0', () => {
    renderHarness();
    enableVoice('hold');
    const laneEnd = container.querySelector('.lane-end')!;
    const budget = laneEnd.querySelector<HTMLElement>('#token-budget');
    expect(budget).not.toBeNull();
    expect(laneEnd.firstElementChild).toBe(budget);
    expect(budget!.compareDocumentPosition(laneEnd.querySelector('.voice-cluster')!)).toBe(
      Node.DOCUMENT_POSITION_FOLLOWING,
    );
  });
});

describe('hold gestures (AC14)', () => {
  it('pointerdown starts and captures; pointerup stops, addressed to the conversation', () => {
    renderHarness();
    enableVoice('hold');
    pointer('pointerdown', mic()!);
    expect(voiceStarts()).toBe(1);
    expect(posted[0]).toEqual({ type: 'voiceStart', conversationId: 'test-conversation' });
    expect(capturedPointers).toHaveLength(1);
    pointer('pointerup', mic()!);
    expect(voiceStops()).toBe(1);
    expect(posted.at(-1)).toEqual({ type: 'voiceStop', conversationId: 'test-conversation' });
  });

  it('a release outside the button still stops (pointer capture / window listener)', () => {
    renderHarness();
    enableVoice('hold');
    pointer('pointerdown', mic()!);
    expect(voiceStarts()).toBe(1);
    pointer('pointerup', document.body);
    expect(voiceStops()).toBe(1);
  });

  it('pointercancel, window blur and visibilitychange→hidden all stop', () => {
    renderHarness();
    enableVoice('hold');
    pointer('pointerdown', mic()!);
    pointer('pointercancel', mic()!);
    expect(voiceStops()).toBe(1);

    pointer('pointerdown', mic()!);
    act(() => {
      window.dispatchEvent(new Event('blur'));
    });
    expect(voiceStops()).toBe(2);

    pointer('pointerdown', mic()!);
    Object.defineProperty(document, 'visibilityState', { value: 'hidden', configurable: true });
    act(() => {
      document.dispatchEvent(new Event('visibilitychange'));
    });
    expect(voiceStops()).toBe(3);
  });

  it('a visible document does not stop, and an unarmed button ignores stray releases', () => {
    renderHarness();
    enableVoice('hold');
    pointer('pointerdown', mic()!);
    Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });
    act(() => {
      document.dispatchEvent(new Event('visibilitychange'));
    });
    expect(voiceStops()).toBe(0);
    pointer('pointerup', mic()!);
    expect(voiceStops()).toBe(1);
    // No gesture armed now: a stray release must not post anything.
    pointer('pointerup', document.body);
    expect(voiceStops()).toBe(1);
  });

  it('hold mode ignores a plain click (only the pointer pair drives it)', () => {
    renderHarness();
    enableVoice('hold');
    act(() => mic()!.click());
    expect(voiceStarts()).toBe(0);
    expect(voiceStops()).toBe(0);
  });
});

describe('tap gestures (AC14)', () => {
  it('tap starts, and a second tap while recording stops', () => {
    renderHarness();
    enableVoice('tap');
    act(() => mic()!.click());
    expect(voiceStarts()).toBe(1);
    expect(posted[0]).toEqual({ type: 'voiceStart', conversationId: 'test-conversation' });
    hostMessage({ type: 'voiceState', conversationId: 'test-conversation', state: 'recording' });
    expect(mic()!.className).toContain('is-recording');
    act(() => mic()!.click());
    expect(voiceStops()).toBe(1);
  });

  it('tap mode ignores the pointer pair', () => {
    renderHarness();
    enableVoice('tap');
    pointer('pointerdown', mic()!);
    pointer('pointerup', mic()!);
    expect(voiceStarts()).toBe(0);
    expect(voiceStops()).toBe(0);
  });

  it('a config refresh switches the mode: hold gestures stop working, taps take over', () => {
    renderHarness();
    enableVoice('hold');
    pointer('pointerdown', mic()!);
    expect(voiceStarts()).toBe(1);
    // The host re-posts the models message with the new mode; the button
    // follows the same refresh path as the model picker.
    enableVoice('tap');
    pointer('pointerdown', mic()!);
    expect(voiceStarts()).toBe(1);
    act(() => mic()!.click());
    expect(voiceStarts()).toBe(2);
  });
});

describe('mode mapping through the reducer (config refresh path)', () => {
  it('models messages carry voiceEnabled and voiceMode into the state', () => {
    const action = hostMessageToAction({
      type: 'models',
      models: [],
      active: null,
      voiceEnabled: true,
      voiceMode: 'tap',
    } as HostToWebviewMsg);
    expect(action).toEqual({
      type: 'MODELS',
      models: [],
      active: null,
      voiceEnabled: true,
      voiceMode: 'tap',
    });
    const enabled = reducer(initialState, action!);
    expect(enabled.voiceEnabled).toBe(true);
    expect(enabled.voiceMode).toBe('tap');
    // A refresh without the flags (voice off) turns the button back off.
    const refreshed = reducer(
      enabled,
      hostMessageToAction({ type: 'models', models: [], active: null } as HostToWebviewMsg)!,
    );
    expect(refreshed.voiceEnabled).toBe(false);
    expect(refreshed.voiceMode).toBe('hold');
  });

  it('voiceState messages land per conversation, and the error rides the idle', () => {
    const action = hostMessageToAction({
      type: 'voiceState',
      conversationId: 'conv-b',
      state: 'idle',
      error: 'Microphone blocked',
    } as HostToWebviewMsg);
    expect(action).toEqual({
      type: 'VOICE_STATE',
      conversationId: 'conv-b',
      state: 'idle',
      error: 'Microphone blocked',
    });
    const state = reducer(initialState, action!);
    expect(state.voiceStateById.get('conv-b')).toEqual({
      state: 'idle',
      error: 'Microphone blocked',
    });
  });
});

describe('recording and transcribing states', () => {
  it('recording shows the red ring and an elapsed timer that counts', () => {
    vi.useFakeTimers();
    renderHarness();
    enableVoice('hold');
    hostMessage({ type: 'voiceState', conversationId: 'test-conversation', state: 'recording' });
    expect(mic()!.className).toContain('is-recording');
    expect(container.querySelector('.voice-timer')?.textContent).toBe('0:00');
    act(() => {
      vi.advanceTimersByTime(4000);
    });
    expect(container.querySelector('.voice-timer')?.textContent).toBe('0:04');
  });

  it('transcribing shows the spinner and text, and holds past the 120 s startup budget', () => {
    vi.useFakeTimers();
    renderHarness();
    enableVoice('hold');
    hostMessage({ type: 'voiceState', conversationId: 'test-conversation', state: 'transcribing' });
    expect(mic()!.className).toContain('is-transcribing');
    expect(container.querySelector('.mic-spinner')).not.toBeNull();
    expect(container.textContent).toContain('Whisper is listening…');
    // No client-side timeout shorter than the whisper-server startup budget:
    // the state must still stand after 130 s (confirm-modal territory).
    act(() => {
      vi.advanceTimersByTime(130_000);
    });
    expect(mic()!.className).toContain('is-transcribing');
    expect(container.textContent).toContain('Whisper is listening…');
  });

  it('an idle state clears the recording UI', () => {
    renderHarness();
    enableVoice('hold');
    hostMessage({ type: 'voiceState', conversationId: 'test-conversation', state: 'recording' });
    hostMessage({ type: 'voiceState', conversationId: 'test-conversation', state: 'idle' });
    expect(mic()!.className).not.toContain('is-recording');
    expect(container.querySelector('.voice-timer')).toBeNull();
  });
});

describe('error states (AC8)', () => {
  it('an error clears the recording state and reaches the UI, until the next message', () => {
    renderHarness();
    enableVoice('hold');
    hostMessage({ type: 'voiceState', conversationId: 'test-conversation', state: 'recording' });
    hostMessage({
      type: 'voiceState',
      conversationId: 'test-conversation',
      state: 'idle',
      error: 'Microphone blocked: Windows Settings → Privacy & security → Microphone',
    });
    expect(mic()!.className).not.toContain('is-recording');
    expect(container.querySelector('.voice-error')?.textContent).toContain('Microphone blocked');
    hostMessage({ type: 'voiceState', conversationId: 'test-conversation', state: 'recording' });
    expect(container.querySelector('.voice-error')).toBeNull();
  });

  it('an error rides a non-idle state (rejected start keeps the ring), cleared by the next message', () => {
    renderHarness();
    enableVoice('hold');
    hostMessage({ type: 'voiceState', conversationId: 'test-conversation', state: 'recording' });
    hostMessage({
      type: 'voiceState',
      conversationId: 'test-conversation',
      state: 'recording',
      error: 'Already recording',
    });
    expect(mic()!.className).toContain('is-recording');
    expect(container.querySelector('.voice-error')?.textContent).toContain('Already recording');
    hostMessage({ type: 'voiceState', conversationId: 'test-conversation', state: 'idle' });
    expect(container.querySelector('.voice-error')).toBeNull();
    expect(mic()!.className).not.toContain('is-recording');
  });
});

describe('mic styling (VOICE_FIXES_BATCH_PLAN item 2)', () => {
  it('the idle mic SVG stroke is the owner-chosen 1.6 (2 read too heavy)', () => {
    renderHarness();
    enableVoice('hold');
    const svg = container.querySelector('#mic-btn svg');
    expect(svg).not.toBeNull();
    expect(svg?.getAttribute('stroke-width')).toBe('1.6');
  });

  it('the CSS pins the transparent idle, the one-icon gap and both state behaviors', () => {
    // jsdom never loads the webview stylesheet, so the boundaries are asserted
    // at the source (the ChatHeader/HistoryList DOM-test precedent).
    const css = readFileSync('webview-ui/styles/input.css', 'utf8');
    // Idle: transparent background, the 1 px border kept.
    expect(/#mic-btn\s*{[^}]*\bbackground:\s*transparent/.test(css)).toBe(true);
    expect(/#mic-btn\s*{[^}]*\bborder:\s*1px solid/.test(css)).toBe(true);
    // One-icon gap to Send (was two icons at 26px).
    expect(/\.voice-cluster\s*{[^}]*margin-right:\s*10px/.test(css)).toBe(true);
    expect(css).not.toContain('two-icon');
    // Recording keeps the red ring and the tinted fill.
    const recording = /#mic-btn\.is-recording\s*{([^}]*)}/.exec(css)?.[1] ?? '';
    expect(recording).toContain('color-mix');
    expect(recording).toContain('box-shadow');
    // Transcribing keeps its border + spinner on transparent: no background override.
    const transcribing = /#mic-btn\.is-transcribing\s*{([^}]*)}/.exec(css)?.[1] ?? '';
    expect(transcribing).toContain('border: 2px solid');
    expect(transcribing).not.toContain('background');
  });
});

describe('transcript insertion (AC7)', () => {
  it('appends to the existing draft of its own conversation with a separating space', () => {
    renderHarness();
    enableVoice('hold');
    typeDraft('hello');
    hostMessage({ type: 'voiceTranscript', conversationId: 'test-conversation', text: 'world' });
    expect(prompt().value).toBe('hello world');
  });

  it('lands as editable text when the draft is empty', () => {
    renderHarness();
    enableVoice('hold');
    hostMessage({
      type: 'voiceTranscript',
      conversationId: 'test-conversation',
      text: 'book the flight',
    });
    expect(prompt().value).toBe('book the flight');
  });

  it('never touches the visible composer for another conversation; queues it as a pending draft', () => {
    const openIds = new Set(['test-conversation', 'other-conversation']);
    renderHarness({ openIds });
    enableVoice('hold');
    typeDraft('typed here');
    hostMessage({
      type: 'voiceTranscript',
      conversationId: 'other-conversation',
      text: 'dictated there',
    });
    expect(prompt().value).toBe('typed here');
    // Switching to the queued tab shows the pending draft, not a lost message.
    renderHarness({ openIds, activeConversationId: 'other-conversation' });
    expect(prompt().value).toBe('dictated there');
  });

  it('autoSend submits the merged composer for the visible conversation and clears it', () => {
    const onSend = renderHarness();
    enableVoice('hold');
    typeDraft('hello');
    hostMessage({
      type: 'voiceTranscript',
      conversationId: 'test-conversation',
      text: 'world',
      autoSend: true,
    });
    expect(onSend).toHaveBeenCalledWith('hello world', []);
    expect(prompt().value).toBe('');
  });

  it('autoSend for a background tab keeps the appended draft instead of misfiling the send', () => {
    const openIds = new Set(['test-conversation', 'other-conversation']);
    const onSend = renderHarness({ openIds });
    enableVoice('hold');
    typeDraft('typed here');
    hostMessage({
      type: 'voiceTranscript',
      conversationId: 'other-conversation',
      text: 'world',
      autoSend: true,
    });
    expect(onSend).not.toHaveBeenCalled();
    renderHarness({ openIds, activeConversationId: 'other-conversation', onSend });
    expect(prompt().value).toBe('world');
  });
});
