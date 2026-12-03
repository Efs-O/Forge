/** Closed spoken-command grammar and correlation rule for authorization.
 * Keep recognized words explicit and matched commands subject to correlation.
 */

export type VoiceCommand = 'approve' | 'deny' | 'stop' | 'status';

/** Whole-utterance matching keeps the authorization vocabulary deliberately
 * small; every added phrase creates another way to authorize an action.
 */
const GRAMMAR: ReadonlyArray<readonly [VoiceCommand, readonly string[]]> = [
  ['approve', ['approve', 'yes', 'ok', 'εγκρίνω', 'ναι', 'εντάξει']],
  ['deny', ['deny', 'no', 'reject', 'απόρριψη', 'όχι']],
  ['stop', ['stop', 'cancel', 'abort', 'σταμάτα', 'ακύρωση']],
  ['status', ['status', 'κατάσταση']],
];

/** Fold case and Greek diacritics; strip trailing punctuation without broadening phrase matches. */
function normalizeUtterance(text: string): string {
  return text
    .trim()
    .toLowerCase()
    .normalize('NFD')
    .replace(/\p{M}+/gu, '')
    .replace(/[.!;:,·]+$/u, '')
    .trim();
}

/**
 * Matches the WHOLE utterance or nothing.
 *
 * Never a substring, prefix, or fuzzy match. "Do not approve that" must not
 * match `approve` -- this is the substring-guard trap from CLAUDE.md, and it is
 * more dangerous here than anywhere else in the codebase because a false match
 * takes an action rather than refusing one.
 */
export function matchVoiceCommand(text: string): VoiceCommand | undefined {
  const probe = normalizeUtterance(text);
  if (!probe) return undefined;
  for (const [command, words] of GRAMMAR) {
    if (words.some((word) => normalizeUtterance(word) === probe)) return command;
  }
  return undefined;
}

/** A gate a spoken command could resolve, with the window it has been open for. */
export interface PendingGate {
  readonly id: string;
  readonly chatId: string;
  /** When the gate opened. */
  readonly openedAt: number;
  /** Set once resolved, so a gate that closed mid-recording is detectable. */
  readonly resolvedAt?: number;
  /** The transport messages that showed this gate, so a reply to one names it. */
  readonly messageIds?: readonly string[];
}

export type CorrelationResult =
  | { kind: 'resolve'; gate: PendingGate }
  | { kind: 'refuse'; reason: 'none-open' | 'ambiguous' }
  | { kind: 'not-a-command' };

/**
 * The recording window an utterance was spoken into, derived from Telegram's
 * send timestamp and the client-reported clip duration.
 *
 * This is a RACE-CONDITION GUARD, NOT A SECURITY BOUNDARY. `date` is Telegram's
 * clock and `durationMs` is client-reported; neither is trustworthy against an
 * adversary. That is acceptable only because the sender is already
 * owner-authenticated and TOTP-gated well before this point. What it prevents is
 * a late "approve" landing on a request the user never saw -- not a forged one.
 * Do not let it drift into carrying authentication weight.
 */
export interface RecordingWindow {
  readonly startedAt: number;
  readonly endedAt: number;
}

export function recordingWindow(sentAtMs: number, durationMs: number): RecordingWindow {
  return { startedAt: sentAtMs - Math.max(0, durationMs), endedAt: sentAtMs };
}

/** Resolve only one unresolved gate open for the full recording; explicit replies take precedence. */
export function correlateGate(
  gates: readonly PendingGate[],
  chatId: string,
  window: RecordingWindow,
  replyTo?: string,
): CorrelationResult {
  const mine = gates.filter((gate) => gate.chatId === chatId);
  if (replyTo) {
    const explicit = mine.find(
      (gate) =>
        (gate.id === replyTo || gate.messageIds?.includes(replyTo)) &&
        gate.resolvedAt === undefined,
    );
    return explicit ? { kind: 'resolve', gate: explicit } : { kind: 'refuse', reason: 'none-open' };
  }
  const spanning = mine.filter(
    (gate) => gate.openedAt <= window.startedAt && gate.resolvedAt === undefined,
  );
  // A gate that opened or closed inside the window is precisely the race this
  // guards: the user cannot have been speaking about it for the whole clip.
  const disturbed = mine.some(
    (gate) =>
      (gate.openedAt > window.startedAt && gate.openedAt <= window.endedAt) ||
      (gate.resolvedAt !== undefined &&
        gate.resolvedAt >= window.startedAt &&
        gate.resolvedAt <= window.endedAt),
  );
  if (spanning.length === 0) return { kind: 'refuse', reason: 'none-open' };
  if (spanning.length > 1 || disturbed) return { kind: 'refuse', reason: 'ambiguous' };
  return { kind: 'resolve', gate: spanning[0] };
}
