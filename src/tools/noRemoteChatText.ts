/**
 * One wording for "the file was written, but there is no remote chat to receive
 * it". Five tools used to write this sentence themselves, in five slightly
 * different ways, and three of them did not say where the file went — so a model
 * that read the refusal had nothing to name to the user, even though the
 * per-turn file-limit refusal two lines above it has always named the path.
 */

/**
 * `what` is what was not delivered (a file name, or a count of files) and
 * `where` is the path the caller would show the user — the same displayed path
 * the rest of the result uses, not a re-derived one.
 *
 * `opts.plural` picks "were" for a plural subject ("3 thumbnails"), and
 * `opts.detail` is any tool-specific follow-up that belongs to the caller's own
 * wording. Both are options rather than positional so a caller cannot pass a
 * follow-up where the plural flag goes.
 */
export function noRemoteChatDeliveryText(
  what: string,
  where: string,
  opts?: { detail?: string; plural?: boolean },
): string {
  const base =
    `No remote chat is watching this turn, so ${what} ${opts?.plural ? 'were' : 'was'} not ` +
    `queued to a phone. It is still on disk at ${where} — give the user that path instead of ` +
    'sending it.';
  return opts?.detail ? `${base} ${opts.detail}` : base;
}
