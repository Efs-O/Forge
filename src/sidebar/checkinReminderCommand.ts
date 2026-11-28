import * as vscode from 'vscode';
import { updateConfigFile } from '../config/ConfigWriter';
import type { SlashCommandDeps } from './SlashCommandHandler';

/** Input box for `/checkin`: sets or clears `elapsed_time_note.after_minutes`. */
export async function runCheckinReminderPicker(deps: SlashCommandDeps): Promise<void> {
  const configPath = deps.getConfigPath?.();
  if (!configPath) {
    deps.post({ type: 'error', message: 'Check-in reminder: config path is unavailable.' });
    return;
  }
  const current = deps.getConfig().elapsed_time_note?.after_minutes ?? 'off';
  const input = await vscode.window.showInputBox({
    title: 'Check-in Reminder',
    prompt: 'Enter 5-240 minutes, or off.',
    value: String(current),
    validateInput: (value) => validateCheckinValue(value),
  });
  if (input === undefined) return;
  const value = input.trim().toLowerCase();
  const minutes = value === 'off' ? undefined : Number(value);
  const invalid = validateCheckinValue(value);
  if (invalid) {
    deps.post({ type: 'error', message: invalid });
    return;
  }
  try {
    updateConfigFile(configPath, (doc) => {
      if (minutes === undefined) doc.delete('elapsed_time_note');
      else doc.set('elapsed_time_note', { after_minutes: minutes });
    });
    const message =
      minutes === undefined
        ? 'Check-in reminder: off'
        : `Check-in reminder: after ${minutes} minutes`;
    deps.post({
      type: 'notice',
      message,
      conversationId: deps.getActiveConv().id,
    });
  } catch (error) {
    deps.post({
      type: 'error',
      message: `Could not update check-in reminder: ${error instanceof Error ? error.message : String(error)}`,
    });
  }
}

function validateCheckinValue(input: string): string | undefined {
  const value = input.trim().toLowerCase();
  if (value === 'off') return undefined;
  if (!/^\d+$/u.test(value)) return 'Enter a whole number from 5 to 240, or off.';
  const minutes = Number(value);
  if (minutes < 5 || minutes > 240) return 'Enter a whole number from 5 to 240, or off.';
  return undefined;
}
