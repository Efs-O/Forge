/**
 * Telegram's native command menu: what each scope offers, and the Bot API calls
 * that register it. (see docs/plans/telegram-audit-fixes-2026-12-30.md C1-C3)
 *
 * One owner for the lists and the scopes, so a send site cannot register a scope
 * and forget another. Every list here is derived from what the handlers really
 * answer, not from what would be nice to show: a contact private chat is answered
 * for `/pair` and `/start` only, and a contact in a bound group for `/owner` only.
 */

export interface TelegramBotCommand {
  command: string;
  description: string;
}

/**
 * What a non-owner private chat is answered for. `/pair` reaches the pairing
 * path in `remoteAuthGate`, `/start` reaches `TelegramContactService`; every
 * other command is refused with the access text, so offering it would promise
 * an answer that never comes.
 */
export const TELEGRAM_PRIVATE_COMMANDS: readonly TelegramBotCommand[] = [
  { command: 'pair', description: 'Pair this chat with Forge using your code' },
  { command: 'start', description: 'Ask the owner for access to this bot' },
];

/**
 * What a non-owner in a bound contact group is answered for: `TelegramGroupContacts`
 * refuses every other command with "Only /owner is available to contacts."
 */
export const TELEGRAM_GROUP_COMMANDS: readonly TelegramBotCommand[] = [
  { command: 'owner', description: 'Pass your question on to the owner' },
];

/** The everyday commands, first and in this order (C2). */
const EVERYDAY_COMMANDS: readonly TelegramBotCommand[] = [
  { command: 'help', description: 'Show all Forge commands' },
  { command: 'status', description: 'Show session, model and queue' },
  { command: 'chats', description: 'List recent conversations' },
  { command: 'chat', description: 'Switch to an existing conversation by number or name' },
  { command: 'new', description: 'Start a new chat here' },
  { command: 'model', description: 'List models, or pin one to this chat by number or name' },
  { command: 'stop', description: 'Stop Forge and linked-agent ask' },
  { command: 'queue', description: 'List queued prompts' },
  { command: 'view', description: 'Replay the last answers in this chat' },
];

/** The rest, grouped the way the owner browses them (C2). */
const GROUPED_COMMANDS: readonly (readonly TelegramBotCommand[])[] = [
  [
    { command: 'compact', description: 'Compact the conversation' },
    { command: 'context', description: 'Show context usage and tokens' },
    { command: 'drop', description: 'Drop queued prompt or all' },
    { command: 'mirror', description: 'Echo sidebar answers here on/off' },
    { command: 'notify', description: 'Set agent notifications on or off' },
    { command: 'resume', description: 'Continue the current conversation' },
    { command: 'voice', description: 'Set spoken replies on or off' },
  ],
  [
    { command: 'chatmode', description: 'Set or report solo or multi-chat mode' },
    { command: 'restart', description: 'Restart the pinned model' },
    { command: 'speed', description: 'Report latest completed local model speed' },
    { command: 'system', description: 'Report GPU, VRAM by process, RAM and drives' },
    { command: 'unload', description: "Free memory: release this chat's model" },
    { command: 'unloadall', description: 'Free memory: release every model' },
  ],
  [
    { command: 'agents', description: 'List sessions linked to this chat' },
    { command: 'answer', description: 'Answer a linked session question by id' },
    {
      command: 'claude',
      description: 'Ask this chat’s linked Claude session; answer returns here',
    },
    {
      command: 'codex',
      description: 'Ask this chat’s linked Codex session; answer returns here',
    },
    {
      command: 'copilot',
      description: 'Ask this chat’s linked Copilot session; answer returns here',
    },
    { command: 'tell', description: 'Send a one-way note to claude, codex or copilot' },
  ],
  [
    {
      command: 'job',
      description: 'Act on a job by number or name: pause, resume, run, delete, chat',
    },
    { command: 'jobs', description: 'List the persistent agent jobs' },
  ],
  [
    { command: 'contact', description: 'Approve, link, or disable a contact' },
    { command: 'contacts', description: 'List pending or active contacts' },
    { command: 'send', description: 'Prepare a confirmed message to a contact' },
  ],
  [
    { command: 'approvals', description: 'List or reset approvals for this chat' },
    { command: 'clanker', description: 'Set approval-gate mode' },
    { command: 'lock', description: 'Lock this remote session' },
    { command: 'ratelimit', description: 'Show/set messages allowed per minute' },
    { command: 'reload', description: 'Reload VS Code window' },
    { command: 'timeout', description: 'Show/set session timeout' },
    { command: 'workspace', description: 'List workspaces, or go to one by number' },
  ],
  [
    { command: 'media', description: 'Check optional media generation setup' },
    { command: 'music', description: 'Start a music request in this chat' },
    { command: 'video', description: 'Start a video request in this chat' },
  ],
  [
    { command: 'sleep', description: 'Suspend this machine (needs /sleep confirm)' },
    { command: 'wake', description: 'Show Wake-on-LAN details, or arm a wake timer' },
  ],
];

/** The owner's full menu: the everyday nine, then the groups in order (C2). */
export const TELEGRAM_OWNER_COMMANDS: readonly TelegramBotCommand[] = [
  ...EVERYDAY_COMMANDS,
  ...GROUPED_COMMANDS.flat(),
];

/** One Bot API call that registers or removes a menu. */
export interface TelegramCommandRegistration {
  method: 'setMyCommands' | 'deleteMyCommands';
  body: TelegramCommandRegistrationBody;
}

/**
 * The Bot API's `BotCommandScope`, discriminated on `type` — its own field name.
 * A body that nests the scope as `{ scope: 'default' }` is refused with 400 and
 * the menu Telegram already holds stays on its side, which is why the key is a
 * union here rather than a record any string could be written into.
 */
export type TelegramCommandScope =
  | { type: 'default' }
  | { type: 'all_private_chats' }
  | { type: 'all_group_chats' }
  | { type: 'chat'; chat_id: number };

/** A typed body, so the scope cannot be written with the wrong key. */
type TelegramCommandRegistrationBody = {
  commands?: readonly TelegramBotCommand[];
  scope: TelegramCommandScope;
};

/**
 * Every menu this transport must register, in the order that matters: the two
 * scopes a stranger sees first, then the default scope cleared so the old
 * global menu stops applying, then the owner's own chat.
 *
 * `ownerChatId` undefined means nothing is paired: no owner scope is registered,
 * and the contact and group scopes still are, so a newcomer is offered exactly
 * what they can use while waiting for access.
 */
export function telegramCommandRegistrations(
  ownerChatId: number | undefined,
): TelegramCommandRegistration[] {
  const registrations: TelegramCommandRegistration[] = [
    {
      method: 'setMyCommands',
      body: { commands: TELEGRAM_PRIVATE_COMMANDS, scope: { type: 'all_private_chats' } },
    },
    {
      method: 'setMyCommands',
      body: { commands: TELEGRAM_GROUP_COMMANDS, scope: { type: 'all_group_chats' } },
    },
    // The default scope is what put /sleep and /unloadall in front of a contact.
    { method: 'deleteMyCommands', body: { scope: { type: 'default' } } },
  ];
  if (ownerChatId === undefined) return registrations;
  registrations.push({
    method: 'setMyCommands',
    body: {
      commands: TELEGRAM_OWNER_COMMANDS,
      scope: { type: 'chat', chat_id: ownerChatId },
    },
  });
  return registrations;
}

/** Drops one owner chat's menu, for the pairing that was lost (C1 ledger). */
export function telegramOwnerChatDelete(ownerChatId: number): TelegramCommandRegistration {
  return {
    method: 'deleteMyCommands',
    body: { scope: { type: 'chat', chat_id: ownerChatId } },
  };
}
