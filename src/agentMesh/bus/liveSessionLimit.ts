/** Shared ask_agent size policy: over the limit, the sender must hand off a report-file path instead of the full brief. */
export const MAX_QUESTION_CHARS = 20000;

export function questionSizeRefusal(detail: string): string {
  return (
    `ask_agent: ${detail} Do not trim and resend. Write the full report to ` +
    '`.forge/tmp/<name>.md`, then send the path plus at most 1,500 characters. The hard ' +
    `question ceiling is ${MAX_QUESTION_CHARS} characters; it overrides earlier instructions ` +
    'about report content.'
  );
}
