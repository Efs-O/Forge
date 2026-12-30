/**
 * The command map, read back from the handlers.
 *
 * The command map lives in three places that cannot see each other: the
 * handlers, `/help`, and Telegram's native menu. Two of them had already
 * drifted — `/mirror` was implemented and documented but absent from the menu,
 * so it never appeared to anyone browsing the bot. Reading the handlers back is
 * what makes the next omission fail in a test instead of on a phone.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

/**
 * Files where a `command === '/x'` literal means a handler answers it.
 *
 * Added late: /sleep and /wake shipped working but absent from the menu
 * precisely because they live in their own file and this list did not name
 * it. Any new file holding a `command === '/x'` line belongs here too.
 */
const HANDLER_SOURCES = [
  'src/remote/RemoteCommandHandler.ts',
  'src/remote/RemoteSessionCommands.ts',
  'src/remote/RemoteController.ts',
  'src/remote/RemoteMediaCommands.ts',
  // B3: /jobs and /job live in their own file, same reason as the power one.
  'src/remote/RemotePowerCommands.ts',
  'src/remote/RemoteJobCommands.ts',
  // max-lines split: the settings and model command families moved to their
  // own files, same reason as the power and job ones above.
  'src/remote/remoteSettingsCommands.ts',
  'src/remote/remoteModelCommands.ts',
  // /lock moved with the auth gate in the RemoteController split.
  'src/remote/remoteAuthGate.ts',
  // Contact management is intentionally isolated from the ordinary command
  // handler so non-owner users can never reach it.
  'src/remote/TelegramContactService.ts',
];

/**
 * Aliases that still answer but are hidden from the help text and native menu —
 * two names for one thing in the command map is what made the old one hard to
 * read. `/list` and `/select` were renamed to `/chats` and `/chat`; `/models`
 * was folded into `/model` (bare `/model` lists, `/model <n>` pins), but it
 * still pages the model list on a plain-text transport, so it answers.
 *
 * `/menu` is a second name for `/help` — both open the button grid — so it
 * stays hidden too; one visible name for the grid keeps the map readable.
 *
 * Contact onboarding (`/start`, `/owner`) is intentionally not an owner
 * command or menu entry.
 */
export const UNDOCUMENTED_ALIASES = new Set([
  '/commands',
  '/list',
  '/select',
  '/models',
  '/start',
  '/owner',
  '/menu',
]);

/**
 * Commands dispatched through an alias map (one entry per mesh alias) or a
 * shared handler, not a `command === '/x'` literal, so the scan below cannot
 * see them. Named here so the correspondence still holds: the menu offers them,
 * the handler answers them, and /help documents them.
 */
const NOT_VISIBLE_TO_THE_SCAN = [
  '/context',
  '/status',
  '/contact',
  '/contacts',
  '/send',
  '/music',
  '/claude',
  '/codex',
  '/copilot',
  '/answer',
  '/tell',
];

/** Every command a handler answers, with the undocumented aliases removed. */
export function handledCommands(): Set<string> {
  const found = new Set(
    HANDLER_SOURCES.flatMap((file) =>
      [...readFileSync(join(process.cwd(), file), 'utf8').matchAll(/=== '(\/[a-z]+)'/gu)].map(
        (match) => match[1]!,
      ),
    ),
  );
  for (const command of NOT_VISIBLE_TO_THE_SCAN) found.add(command);
  for (const alias of UNDOCUMENTED_ALIASES) found.delete(alias);
  return found;
}
