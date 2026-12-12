/**
 * The `message_chat` tool's advertised actions, request shape and pinned
 * definition — the owner-approved eager schema the tool-schema budget test
 * (`test/unit/ToolSchemaBudget.test.ts`) measures, with no handler in it.
 *
 * Split out of `messageChatTool.ts` for the 500-line `max-lines` cap: the tool
 * file owns dispatch and delivery, this one owns what the model is told it may
 * ask for. Keeping the two apart is also what makes the gated additions testable
 * without a sidebar: `actionFlags` reads config, `actionList` turns flags into
 * the enum, and `messageChatDefinition` turns both into text.
 */

import { z } from 'zod';
import type { ForgeConfig } from '../config/types';
import type { RegisteredTool } from './ToolRegistry';

/** How long one `message_chat` message may be. It was 4,000 with no recorded
 *  reason, and a worker's final report is long by nature: one chat tried to send
 *  a 5,495-character report five times and was refused every time. 16,000 is the
 *  cap, and `MESSAGE_CHAT_MESSAGE_PART_CHARS` is what the refusal counts parts
 *  against, so a part a model measures by eye still fits under it. The number is
 *  in the description as well as the schema, because a model that cannot see the
 *  limit cannot plan around it. */
export const MESSAGE_CHAT_MESSAGE_MAX_CHARS = 16_000;
export const MESSAGE_CHAT_MESSAGE_PART_CHARS = 10_000;

/** Every field `message_chat` accepts, whatever the flags currently advertise.
 *  `model` is only ever offered with `new`, and `requestSchema` refuses it for
 *  the other actions, so a stale client call is refused rather than ignored. */
export const requestShapeSchema = z
  .object({
    action: z.string().min(1),
    to: z.string().max(200).optional(),
    message: z.string().min(1).max(MESSAGE_CHAT_MESSAGE_MAX_CHARS).optional(),
    model: z.string().min(1).max(200).optional(),
    /** Which OTHER window a `new` should open its chat in. Not a blob: it is
     *  matched against the closed set of windows answering on this machine. */
    window: z.string().min(1).max(200).optional(),
    folder: z.string().min(1).max(4096).optional(),
    /** Only ever `false` (C4): Clanker is inherited from the parent chat, and
     *  this is the one way to take it AWAY from a worker. Turning it on is the
     *  owner's (`/clanker`, the prompt, or an `ask_user` card they answer), so
     *  `true` is refused rather than ignored. */
    clanker: z.boolean().optional(),
  })
  .strict();

export interface MessageChatActionFlags {
  newChat: boolean;
  steer: boolean;
}

/** Which of the two opt-in capabilities this window has. `view` is read-only and
 *  needs no flag, so it is not here: it is in the list every configuration gets.
 *  `newChat` and `steer` both default TRUE: `chats` is `.optional()`, so a
 *  config with no `chats` block never applies the schema default and this read
 *  is what decides it — and a fresh install is supposed to have both. `steer`
 *  ships on because a CI hold has to be able to stop the running turn; an
 *  explicit `false` still turns either capability off. */
export function actionFlags(getConfig: (() => ForgeConfig) | undefined): MessageChatActionFlags {
  const permissions = getConfig?.().permissions?.chats;
  return { newChat: permissions?.new_chat ?? true, steer: permissions?.steer ?? true };
}

/** The actions this window offers, in the order the schema lists them. */
export function actionList(flags: MessageChatActionFlags): string[] {
  return [
    'list',
    'send',
    'view',
    ...(flags.newChat ? ['new'] : []),
    ...(flags.steer ? ['steer'] : []),
  ];
}

function refineNewChatOnlyOptions(
  request: z.infer<typeof requestShapeSchema>,
  context: z.RefinementCtx,
): void {
  const newOnlyMessages: Array<readonly [unknown, string, string]> = [
    [request.model, 'model', 'model is only for new: a chat already open keeps its own model.'],
    // `send`, `steer` and `view` aim at a chat, and a chat in another window is
    // already named by its id — a `window` there would say nothing they do not
    // already know, and a model that guesses a window can only guess wrong.
    [
      request.window,
      'window',
      'window is only for new: send, steer and view address a chat by its id.',
    ],
    [request.folder, 'folder', 'folder is only for new.'],
    [
      request.clanker,
      'clanker',
      'clanker is only for new: a chat already open keeps its own Clanker setting.',
    ],
  ];
  if (request.action !== 'new') {
    for (const [value, field, message] of newOnlyMessages) {
      if (value !== undefined) context.addIssue({ code: 'custom', path: [field], message });
    }
  } else if (request.folder !== undefined && request.window !== undefined) {
    context.addIssue({
      code: 'custom',
      path: ['folder'],
      message: 'folder cannot be used with window: a work folder belongs to this window.',
    });
  }
  if (request.clanker === true) {
    context.addIssue({
      code: 'custom',
      path: ['clanker'],
      message:
        'clanker takes false only: it opens the new chat with Clanker off. ' +
        "Turning Clanker on is the owner's call (/clanker in that chat), never a tool argument.",
    });
  }
}

/** Validate an action against the flags, so a call that raced a config change
 *  gets a refusal naming the action instead of a handler that ignores it. */
export function requestSchema(flags: MessageChatActionFlags) {
  const actions = new Set(actionList(flags));
  return requestShapeSchema.superRefine((request, context) => {
    if (!actions.has(request.action)) {
      context.addIssue({ code: 'custom', path: ['action'], message: 'Action is not available.' });
    }
    if (request.action === 'new' && request.to !== undefined) {
      context.addIssue({ code: 'custom', path: ['to'], message: 'new does not take to.' });
    }
    if ((request.action === 'new' || request.action === 'steer') && request.message === undefined) {
      context.addIssue({
        code: 'custom',
        path: ['message'],
        message: `${request.action} requires message.`,
      });
    }
    // `view` reads one named chat: an omitted `to` would otherwise fall through
    // to "the other running chat", and a sender supervising two workers would
    // read whichever chat happened to be busy rather than the one it asked for.
    if (request.action === 'view' && request.to === undefined) {
      context.addIssue({
        code: 'custom',
        path: ['to'],
        message: 'view requires to: name the chat with its id, tab number (#N), or title words.',
      });
    }
    if (request.action === 'view' && request.message !== undefined) {
      context.addIssue({
        code: 'custom',
        path: ['message'],
        message: 'view does not take message.',
      });
    }
    refineNewChatOnlyOptions(request, context);
  });
}

export function messageChatDefinition(flags: MessageChatActionFlags): RegisteredTool['definition'] {
  const actions = actionList(flags);
  const additions = [
    '`view`: read what one named chat has done — its last prompt/answer pairs, at most 10; `to` is required, and reading changes nothing. `view` also reads a closed chat by id or title, and marks the result `closed`.',
    flags.newChat
      ? '`new`: open a fresh chat and send its first message. `model` is optional (a name from list_agent_targets); without it the new chat follows the model this chat is on, so no second engine loads. `folder` optionally selects a git worktree of this repository, created with `git worktree add`; the new chat reads, writes and runs commands there. `clanker: false` opens it with Clanker off. A title cannot be set here — the new chat is named after you and the first words of your message.'
      : '',
    flags.steer
      ? '`steer`: send a message to a chat, interrupting its active turn when it is busy; an idle chat here starts a turn, while one in another window is queued there and read when that chat next runs.'
      : '',
  ].filter(Boolean);
  return {
    type: 'function',
    function: {
      name: 'message_chat',
      description:
        'Message a Forge chat: start a new one on any configured model (`list_agent_targets`), ' +
        'or talk to one already open. `to` is a chat id, `#N` from `list`, or words from its ' +
        "title; an omitted `to` means this window's other open chat when exactly one fits, so " +
        'pass `to` whenever there is any doubt. A running chat reads a send at its next tool ' +
        'round; an idle chat starts a turn; replies arrive the same way. `list`: show every ' +
        'chat in every window, open ones first.' +
        ' `action` defaults to `send` when a `message` is given, so a message alone is enough.' +
        ' A chat that has ingested untrusted content (a web page, a web search) is asked to ' +
        'approve an outgoing send, so a card may sit between the read and the send.' +
        (additions.length > 0 ? ` ${additions.join(' ')}` : '') +
        // The same choice rule `ask_agent` carries: who to hand the work to is
        // the owner's call, and a silent pick is a model they never chose.
        " Use the agent or model the user named. If none: ask with `ask_user`, this chat's " +
        'model recommended; if `ask_user` is not available or this chat runs in Clanker, ' +
        "use this chat's model.",
      parameters: {
        type: 'object',
        properties: {
          action: {
            type: 'string',
            enum: actions,
            // C5: the list is drawn from `actionList` itself, so the words a
            // model reads always match the enum it is choosing from — the static
            // definition (no `new`, no `steer`) included.
            description:
              `What to do: ${actions.join(' | ')}. ` +
              'It defaults to `send` when a `message` is given; `new` and `steer` must be said.',
          },
          to: {
            type: 'string',
            maxLength: 200,
            description:
              'Another chat only: its chat id, its #N tab number from list, or words from its title — never this chat. A chat in another window takes its id or a unique prefix of 8 or more characters. A closed chat must be read with action: view.',
          },
          message: {
            type: 'string',
            minLength: 1,
            maxLength: MESSAGE_CHAT_MESSAGE_MAX_CHARS,
            description:
              `Write it as you would to a coworker: first person, call the other chat 'you', ` +
              `no formalities, no reports about yourself in the third person. At most ` +
              `${MESSAGE_CHAT_MESSAGE_MAX_CHARS.toLocaleString('en-US')} characters; send a ` +
              `longer message in parts.`,
          },
          ...(flags.newChat
            ? {
                model: {
                  type: 'string',
                  minLength: 1,
                  maxLength: 200,
                  description:
                    'The model to open the new chat on: a name or alias from list_agent_targets. Omit it to follow the model this chat is on, so a worker does not load a second engine.',
                },
                window: {
                  type: 'string',
                  minLength: 1,
                  maxLength: 200,
                  description:
                    'Open the new chat in ANOTHER Forge window on this machine: name it the way `list` prints it. Omit it to open the chat here.',
                },
                folder: {
                  type: 'string',
                  minLength: 1,
                  maxLength: 4096,
                  description:
                    'A git worktree of this repository, created with `git worktree add`; the new chat reads, writes and runs commands there. Relative paths resolve from this chat’s workspace.',
                },
                clanker: {
                  type: 'boolean',
                  description:
                    'false opens the new chat with Clanker off; it can never be turned on here',
                },
              }
            : {}),
        },
        // No required field: a call that carries a `message` and no `action` is
        // the common slip (ten refused calls in seven chats)
        // and `send` is the least powerful action that takes a message. `new`
        // and `steer` create or interrupt a chat, so they stay explicit.
        required: [],
        additionalProperties: false,
      },
    },
  };
}
