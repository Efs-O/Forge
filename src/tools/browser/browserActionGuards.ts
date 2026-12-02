/** Stateless guards for browser input; session state and Playwright transport stay in `BrowserSessionManager`. */

/** Selector and index actions share a five-second bound; navigation keeps its separate 30-second budget. Adjust only from measured valid-page evidence, documented in `docs/BROWSER_DESKTOP_TOOLS.md`. */
export const LOCATOR_ACTION_TIMEOUT_MS = 5000;

/** A viewport the caller has resolved (CSS px, == device px at scale 1). */
export interface ViewportSize {
  width: number;
  height: number;
}

/**
 * Refuse a coordinate the viewport cannot receive, BEFORE dispatching it.
 * `page.mouse` accepts any number and reports success, so an out-of-viewport
 * point used to be a silent no-op with a success message (report §3.8).
 */
export function requireViewportPoint(
  viewport: ViewportSize,
  x: number,
  y: number,
  action: string,
): void {
  const inBounds =
    Number.isFinite(x) &&
    Number.isFinite(y) &&
    x >= 0 &&
    y >= 0 &&
    x < viewport.width &&
    y < viewport.height;
  if (inBounds) return;
  throw new Error(
    `${action}: (${x},${y}) is outside the ${viewport.width}×${viewport.height} viewport ` +
      '(valid x: 0-' +
      (viewport.width - 1) +
      ', y: 0-' +
      (viewport.height - 1) +
      '). Use browser_inspect for an element target, or a point inside a browser_screenshot.',
  );
}

/** Returns the remaining shared action budget; `null` means no further attempt may start. */
export function remainingActionTimeout(deadlineMs: number, nowMs: number): number | null {
  const left = deadlineMs - nowMs;
  return left > 0 ? left : null;
}

/** One `<option>` as the page reports it, for a refusal that lists the choices. */
export interface SelectOptionFact {
  value: string;
  label: string;
}

/** How many options a refusal will list before saying "and more". */
export const MAX_LISTED_OPTIONS = 12;

/** Refuses unavailable dropdown choices with the real options, target, and optional Playwright cause so the caller can correct the choice. */
export function selectOptionRefusal(
  who: string,
  text: string,
  options: SelectOptionFact[],
  cause: unknown,
): string {
  const shown = options
    .slice(0, MAX_LISTED_OPTIONS)
    .map((o) => (o.value === o.label ? o.label : `${o.label} (value: ${o.value})`));
  const list = options.length
    ? ` Its options are: ${shown.join(', ')}${options.length > MAX_LISTED_OPTIONS ? `, +${options.length - MAX_LISTED_OPTIONS} more` : ''}.`
    : ' It has no options at all.';
  const why =
    cause === null || cause === undefined
      ? ''
      : ` (Playwright: ${cause instanceof Error ? cause.message : String(cause)})`;
  return (
    `browser_type: element ${who} is a dropdown and "${text}" matches no option — ` +
    `no value or label equals it.${list} Type an option's exact label or value, or ` +
    `browser_click to open it.${why}`
  );
}

/** Runs one action within the shared bound and preserves its target and cause on failure; timeouts are refused without retry. */
export async function withLocatorActionTimeout<T>(
  action: string,
  target: string,
  run: () => Promise<T>,
): Promise<T> {
  try {
    return await run();
  } catch (err) {
    const cause = err instanceof Error ? err.message : String(err);
    const next = new Error(
      `browser_${action}: ${target} failed within ${LOCATOR_ACTION_TIMEOUT_MS} ms (${cause}). ` +
        'The element may be missing, hidden, or detached — call browser_inspect and use its index.',
      { cause: err },
    );
    throw next;
  }
}
