/** `/tell` durably queues a one-way note into a live session's FIFO. Report
 * acceptance, not delivery or execution; no reply is promised. Telegram commands
 * are attended, so the unattended-CLI gate does not apply.
 */

/** Telegram command token to the agent kind linked to the bound Forge chat. */
const SESSION_ASK_COMMANDS = {
  '/claude': 'claude',
  '/codex': 'codex',
  '/copilot': 'copilot',
} as const;

export type RemoteSessionTarget = 'claude' | 'codex' | 'copilot';

/** Maximum text accepted by session-bound Telegram agent commands. */
export const MAX_AGENT_SESSION_MESSAGE_CHARS = 4000;

/** Exact Telegram parsing; a prefixed token such as /codexy stays an ordinary command. */
export function remoteSessionAskFromText(
  text: string,
): { target: 'claude' | 'codex' | 'copilot'; message: string; tell: boolean } | undefined {
  const [command, ...words] = text.trim().split(/\s+/u);
  if (command === '/tell') {
    const [target, ...message] = words;
    if (target !== 'claude' && target !== 'codex' && target !== 'copilot') return undefined;
    return { target, message: message.join(' ').trim(), tell: true };
  }
  if (!command || !isSessionAskCommand(command)) return undefined;
  return { target: SESSION_ASK_COMMANDS[command], message: words.join(' ').trim(), tell: false };
}

function isSessionAskCommand(command: string): command is keyof typeof SESSION_ASK_COMMANDS {
  return Object.hasOwn(SESSION_ASK_COMMANDS, command);
}
