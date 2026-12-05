/** Builds a specific error sentence by walking the `cause` chain; transport
 * failures often share a generic wrapper message. Keep the outer message first
 * and include the distinguishing cause. (see f8825469)
 */

import { errorCode } from './errorCode';

/** Depth guard. A cause chain this long is a bug in the thrower, not a report. */
const MAX_CAUSE_DEPTH = 5;

function messageOf(value: unknown): string {
  if (value instanceof Error) {
    // Node's system errors carry the useful part in `code` (ECONNRESET,
    // UND_ERR_HEADERS_TIMEOUT) while `message` is often the same generic text
    // as the parent, so name the code when it adds something.
    const code = errorCode(value);
    const base = value.message.trim() || value.name;
    return code && !base.includes(code) ? `${base} (${code})` : base;
  }
  if (typeof value === 'string') return value.trim();
  return String(value);
}

/**
 * The message to show a user or write to a log. Never throws, and never returns
 * an empty string — an error that describes nothing is worse than its class
 * name.
 */
export function describeError(error: unknown): string {
  const parts: string[] = [];
  let current: unknown = error;
  for (
    let depth = 0;
    depth < MAX_CAUSE_DEPTH && current !== undefined && current !== null;
    depth++
  ) {
    const message = messageOf(current);
    // A cause that merely repeats its parent adds nothing to read.
    if (message && !parts.includes(message) && !parts.some((part) => part.includes(message))) {
      parts.push(message);
    }
    current = current instanceof Error ? current.cause : undefined;
  }
  return parts.join(': ') || 'unknown error';
}

/**
 * Rebuilds an Error whose `message` carries the whole chain, preserving the
 * original as `cause` so nothing downstream loses it. Use at the boundary where
 * a transport error becomes something a person reads.
 */
export function withDescribedCause(error: unknown): Error {
  const described = describeError(error);
  if (error instanceof Error && error.message === described) return error;
  return new Error(described, { cause: error });
}
