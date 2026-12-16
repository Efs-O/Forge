import React, { useEffect, useRef, useState } from 'react';

export type VoiceGestureMode = 'hold' | 'tap';

interface MicButtonProps {
  /** From the models message; a config refresh re-posts it (plan MEDIUM-1). */
  mode: VoiceGestureMode;
  /** Host-driven: the webview never guesses a state, it renders `voiceState`. */
  state: 'idle' | 'recording' | 'transcribing';
  /**
   * The last `voiceState` error for this conversation; cleared by the next
   * message. Rendered in ANY state: a rejected second start rides the current
   * state (recording/transcribing) with the error attached, so the ring stays
   * up while the error shows (validator LOW-1).
   */
  error?: string | undefined;
  onStart: () => void;
  onStop: () => void;
}

/**
 * The sidebar dictation button (SIDEBAR_VOICE_INPUT_PLAN §1): gestures here,
 * every state from the host. Hold mode arms on pointerdown and stops on any
 * release path — the button's own pointerup/pointercancel, a window pointerup
 * (capture retargets the release here, the window hears it too), window blur,
 * and a hidden document — so a recording never sticks on. Tap mode toggles.
 * `transcribing` holds until a terminal message arrives: no client-side timer,
 * because the 120 s whisper-server startup budget (and a confirm modal) can be
 * longer than any timeout we could pick.
 */
export function MicButton(props: MicButtonProps): React.ReactElement {
  const gestureActive = useRef(false);
  // The window listeners register once; they read the latest handlers here.
  const latest = useRef(props);
  latest.current = props;
  const [elapsedSeconds, setElapsedSeconds] = useState(0);

  useEffect(() => {
    if (props.state !== 'recording') return;
    setElapsedSeconds(0);
    const timer = setInterval(() => setElapsedSeconds((seconds) => seconds + 1), 1000);
    return () => clearInterval(timer);
  }, [props.state]);

  const endGesture = (): void => {
    if (!gestureActive.current) return;
    gestureActive.current = false;
    latest.current.onStop();
  };

  const startGesture = (event: React.PointerEvent<HTMLButtonElement>): void => {
    if (props.mode !== 'hold' || gestureActive.current) return;
    try {
      // Capture so a release outside the button still lands on it.
      event.currentTarget.setPointerCapture(event.pointerId);
    } catch {
      // jsdom and synthetic events carry no active pointer id.
    }
    gestureActive.current = true;
    props.onStart();
  };

  useEffect(() => {
    const onWindowPointerEnd = (): void => endGesture();
    const onBlur = (): void => endGesture();
    const onVisibility = (): void => {
      if (document.visibilityState === 'hidden') endGesture();
    };
    window.addEventListener('pointerup', onWindowPointerEnd);
    window.addEventListener('pointercancel', onWindowPointerEnd);
    window.addEventListener('blur', onBlur);
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      window.removeEventListener('pointerup', onWindowPointerEnd);
      window.removeEventListener('pointercancel', onWindowPointerEnd);
      window.removeEventListener('blur', onBlur);
      document.removeEventListener('visibilitychange', onVisibility);
    };
    // Registered once: endGesture reads the refs by design, and re-registering
    // per render would churn listeners.
  }, []);

  const handleClick = (): void => {
    if (props.mode !== 'tap') return;
    if (props.state === 'recording') props.onStop();
    else if (props.state === 'idle') props.onStart();
  };

  const hold = props.mode === 'hold';
  const stateClass =
    props.state === 'recording'
      ? 'is-recording'
      : props.state === 'transcribing'
        ? 'is-transcribing'
        : undefined;
  const title = hold
    ? 'Hold to record — release to transcribe (max seconds stops automatically)'
    : 'Tap to record — tap again to stop';
  return (
    <div className="voice-cluster">
      {props.error !== undefined ? (
        <span className="voice-error" title={props.error} role="status">
          {props.error}
        </span>
      ) : null}
      {props.state === 'recording' ? (
        <span className="voice-timer" role="timer">
          {formatElapsed(elapsedSeconds)}
        </span>
      ) : null}
      {props.state === 'transcribing' ? (
        <span className="voice-trx-text">Whisper is listening…</span>
      ) : null}
      <button
        id="mic-btn"
        type="button"
        className={stateClass}
        title={title}
        aria-label={props.state === 'recording' ? 'Stop dictation' : 'Start dictation'}
        aria-pressed={props.state === 'recording'}
        onPointerDown={hold ? startGesture : undefined}
        onPointerUp={hold ? endGesture : undefined}
        onPointerCancel={hold ? endGesture : undefined}
        onClick={handleClick}
      >
        {props.state === 'transcribing' ? (
          <span className="mic-spinner" aria-hidden="true" />
        ) : (
          <MicIcon />
        )}
      </button>
    </div>
  );
}

function formatElapsed(seconds: number): string {
  const minutes = Math.floor(seconds / 60);
  return `${minutes}:${String(seconds % 60).padStart(2, '0')}`;
}

function MicIcon(): React.ReactElement {
  return (
    <svg
      width="14"
      height="14"
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="3.2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <rect x="5.7" y="1.5" width="4.6" height="7.6" rx="2.3" />
      <path d="M3.4 7.8a4.6 4.6 0 0 0 9.2 0" />
      <path d="M8 12.4v2.1" />
    </svg>
  );
}
