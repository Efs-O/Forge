import * as vscode from 'vscode';
import { logDetachedRejection } from '../util/detachedPromise';

/** How long a self-closing notice stays up, counting only the time the window
 *  has focus. Ten seconds is long enough to read a line and click a link. */
export const TRANSIENT_NOTICE_MS = 10_000;

/** A notice that takes itself away: `dispose()` closes it now, `closed` says
 *  when it went. */
export interface TransientNotice {
  dispose(): void;
  /** Settles once, when the notice is gone for any reason: the timer,
   *  dispose(), the owner's X, or VS Code closing it. Never rejects. */
  readonly closed: Promise<void>;
}

/**
 * Show a VS Code notification that disappears by itself.
 *
 * `showInformationMessage` has no timeout argument, and the timer VS Code
 * hides a popup on runs only while the window has focus — a popup raised from a
 * background window therefore sits in the bell list until someone opens it, one
 * per finished chat. `withProgress` at `ProgressLocation.Notification` is the
 * only notification an extension can close itself: it vanishes when its task
 * resolves and leaves nothing in the bell list. It has no buttons, so anything
 * the owner can act on has to be a link in the text.
 *
 * The count runs only while the window has focus: a notice raised in a window
 * the owner is not looking at stays up until they look at it, because they have
 * not seen it yet.
 */
export function showTransientNotice(text: string, ms = TRANSIENT_NOTICE_MS): TransientNotice {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let stateListener: vscode.Disposable | undefined;
  let tokenListener: vscode.Disposable | undefined;
  let resolveTask: () => void = () => undefined;
  const taskSettled = new Promise<void>((resolve) => {
    resolveTask = resolve;
  });
  let finish: () => void = () => undefined;
  const closed = new Promise<void>((resolve) => {
    finish = resolve;
  });

  const clearTimer = (): void => {
    if (timer === undefined) return;
    clearTimeout(timer);
    timer = undefined;
  };
  /** The one ending, whichever way it came: clear the timer, drop both
   *  listeners, let the task and `closed` settle. Idempotent, so calling it
   *  twice (a `dispose()` after the timer already fired) is safe. */
  const settle = (): void => {
    clearTimer();
    stateListener?.dispose();
    tokenListener?.dispose();
    stateListener = undefined;
    tokenListener = undefined;
    resolveTask();
    finish();
  };
  /** Full `ms` from now, every time it is called: focus arriving restarts the
   *  count rather than resuming one a part-spent. */
  const startTimer = (): void => {
    clearTimer();
    timer = setTimeout(settle, ms);
  };

  const notice = vscode.window.withProgress(
    { location: vscode.ProgressLocation.Notification, title: text, cancellable: true },
    async (_progress, token) => {
      // The X on a notification only asks for cancellation: without listening
      // to the token it closes nothing the helper is waiting on.
      tokenListener = token.onCancellationRequested(settle);
      await taskSettled;
    },
  );
  if (vscode.window.state.focused) startTimer();
  // Registered whichever way the window state reads now, so the notice that
  // has to wait for focus is still the one that asked for it. The event's own
  // argument is read, not `vscode.window.state`, so a listener cannot see a
  // state some other window already moved on from.
  stateListener = vscode.window.onDidChangeWindowState((state) => {
    if (state.focused) startTimer();
    else clearTimer();
  });
  // The task's promise is not left floating, and either way it is an ending:
  // `settle()` clears the timer and drops both listeners before `closed`
  // settles. A rejection matters most here — VS Code can answer a notification
  // it never showed, in which case the task below never ran and nothing else
  // would take the timer away. The error is re-thrown so the detached-promise
  // helper logs it. `withProgress` answers `PromiseLike`, so it becomes a real
  // promise before it reaches that helper.
  logDetachedRejection(
    Promise.resolve(notice).then(
      () => settle(),
      (error: unknown) => {
        settle();
        throw error;
      },
    ),
    'vscode: transient notice',
  );
  return { dispose: settle, closed };
}
