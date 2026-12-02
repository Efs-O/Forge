const MAX_MIRRORED_PROMPT_CHARS = 500;

/** Clip prompt text to the same limit used by every mirrored sidebar prompt. */
export function clipMirroredPrompt(text: string): string {
  return text.length > MAX_MIRRORED_PROMPT_CHARS
    ? `${text.slice(0, MAX_MIRRORED_PROMPT_CHARS - 1)}…`
    : text;
}
