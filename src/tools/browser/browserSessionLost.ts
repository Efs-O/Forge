/**
 * The error a browser tool call answers with when there is no live session.
 * Split out of `BrowserSessionManager.ts` so the class keeps the session state
 * and these two pure message builders live apart; the manager inlines
 * `browserSessionLostError` at its four no-session throws.
 */

/** The exact text every page call answers once the connection closed. */
function browserLostText(lastCloseError: string | null): string {
  const base =
    'browser session ended (the Chrome connection closed). Call browser_open to start a new one; ' +
    'if the old Chrome window is still open, close it by hand — Forge can no longer drive it.';
  return lastCloseError === null
    ? base
    : `${base} (cleaning up the old profile also failed: ${lastCloseError})`;
}

/**
 * What a call answers with no live session: the loss text when Chrome's
 * connection closed, the old expired text after a deliberate close.
 */
export function browserSessionLostError(
  lostReason: string | null,
  lastCloseError: string | null,
): Error {
  return lostReason === null
    ? new Error('browser session expired; call browser_open again')
    : new Error(browserLostText(lastCloseError));
}
