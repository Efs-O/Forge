import type { VoiceRejectionReason } from './VoiceTypes';

/** Admission checks for transcript text before it becomes a user prompt. */

/** Admission rule for transcripts that may become user prompts. It cannot
 * detect cleanly transcribed cut-off audio; the draft echo lets the sender
 * review and correct it before submission.
 */
const MARKER_TOKENS = [
  '[BLANK_AUDIO]',
  '[SILENCE]',
  '[MUSIC]',
  '[music]',
  '[NOISE]',
  '(silence)',
  '[INAUDIBLE]',
];

/** Common refusal text that must not be admitted as a user prompt. */
const REFUSAL_PATTERNS = [
  /^i (?:can(?:no|')t|am unable to|cannot) (?:transcribe|hear|make out|understand)/i,
  /^(?:there is |there's )?no (?:audible )?(?:speech|audio|sound)\b/i,
  /^(?:sorry|unfortunately)[,.]? (?:i )?(?:can(?:no|')t|cannot|am unable)/i,
  /^(?:the )?audio (?:is |was )?(?:empty|silent|unintelligible|inaudible)\b/i,
  /^δεν (?:μπορώ να )?(?:ακούω|καταλαβαίνω|μεταγράψω)/i,
];

/**
 * Instruction-tuned backends echo their own prompt back before the transcript.
 * Only leading echoes are stripped: the same words appearing mid-sentence are
 * the user's, not the model's.
 */
const ECHO_PREFIXES = [
  /^transcribe the following audio[:.]?\s*/i,
  /^(?:here is|this is) the transcription[:.]?\s*/i,
  /^transcription[:.]\s*/i,
  /^output only the transcription text[^:]*[:.]?\s*/i,
];

/**
 * Joins whisper's per-segment lines into one line of speech.
 *
 * A segment that starts a new word begins with a space; a segment continuing
 * a word the decoder split mid-way begins with NO space (a real transcript:
 * "τι συμβαίν\nει."). A line break followed by a non-whitespace character is
 * deleted and the word glued back; every remaining break separates words and
 * collapses to a single space. CRLF behaves like LF. Leading and trailing
 * spaces survive the join, so callers trim.
 */
export function joinWhisperSegments(raw: string): string {
  return raw.replace(/\r?\n(?=\S)/g, '').replace(/\s+/g, ' ');
}

/**
 * A marker alone on its own line — start of the text or after a line break,
 * end of the line or before another — vanishes WITH one of its line breaks so
 * the segments around it meet as if it had never been there. Replacing it with
 * a space first (the old rule) destroys the no-space signal a split word
 * carries: 'τι συμβαίν\n[BLANK_AUDIO]\nει.' must still join to 'τι συμβαίνει.'.
 * Spaces or tabs around the marker on its line are part of the match:
 * whisper-server begins every segment with a space, so a marker line arrives
 * as ' [BLANK_AUDIO]'. A marker inside a line is not matched here; it becomes
 * a space below.
 */
const MARKER_ALTERNATION = MARKER_TOKENS.map((token) =>
  token.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'),
).join('|');
const MARKER_ON_ITS_LINE = new RegExp(
  `(^|\\r?\\n)[ \\t]*(?:${MARKER_ALTERNATION})[ \\t]*(?=\\r?\\n|$)`,
  'gi',
);

export function stripMarkers(text: string): string {
  let out = text.replace(MARKER_ON_ITS_LINE, '');
  for (const marker of MARKER_TOKENS) out = out.split(marker).join(' ');
  return joinWhisperSegments(out).trim();
}

export function stripPromptEcho(text: string): string {
  let out = text.trim();
  for (const pattern of ECHO_PREFIXES) out = out.replace(pattern, '');
  return out.trim();
}

export function looksLikeTranscriptionRefusal(text: string): boolean {
  const probe = text.trim();
  // A refusal is the whole output. Long text that merely opens this way is a
  // user dictating a sentence about not being able to hear something.
  if (probe.length > 200) return false;
  return REFUSAL_PATTERNS.some((pattern) => pattern.test(probe));
}

export type AcceptanceResult =
  | { ok: true; text: string }
  | {
      ok: false;
      reason: Extract<VoiceRejectionReason, 'empty' | 'refusal' | 'echo'>;
      detail: string;
    };

/**
 * Applies conditions 3-5 of the admission rule to a transcript whose process
 * already exited 0 and whose artifact was read in full after exit.
 *
 * Conditions 1, 2 and 6 (exit status, read-after-exit, cancellation) belong to
 * the runner and ingress -- they are about the process, not the text.
 */
export function acceptTranscript(raw: string): AcceptanceResult {
  const echoStripped = stripPromptEcho(raw);
  if (echoStripped.length === 0) {
    return { ok: false, reason: 'echo', detail: 'transcript was prompt echo only' };
  }
  if (looksLikeTranscriptionRefusal(echoStripped)) {
    return {
      ok: false,
      reason: 'refusal',
      detail: `looksLikeTranscriptionRefusal matched: ${echoStripped.slice(0, 120)}`,
    };
  }
  const normalized = stripMarkers(echoStripped);
  if (normalized.length === 0) {
    return { ok: false, reason: 'empty', detail: 'transcript was silence markers only' };
  }
  return { ok: true, text: normalized };
}
