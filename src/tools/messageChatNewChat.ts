/**
 * `message_chat action=new`: open a chat nobody has spoken in yet, pin it to a
 * model, name it after the sender and the first words of its task, and send that
 * task as its first message.
 *
 * The three sidebar calls are one operation, not three: a chat created and left
 * unpinned is a chat on the stale `config.active_model`, and loading that model
 * spawns a second engine beside the one already serving the conversation that
 * asked. So the create and its pin go through the lock the agent bus's `--new`
 * also takes (`src/chat/newChatPrologue.ts`), and a pin that fails is refused
 * **before** delivery, because delivering to an unpinned chat would start a turn
 * on the wrong model — the very second server this ordering exists to prevent.
 */

import { deriveTitle } from '../chat/conversationTitle';
import { shortChatTitle } from '../chat/chatMessageText';
import { inNewChatPrologueLock } from '../chat/newChatPrologue';
import {
  awaitConversationSettled,
  workerWakeSuppression,
  type AwaitedWorkerTurn,
} from '../chat/workerChatWake';
import { firstMissingModelFile } from '../config/modelFileCheck';
import { resolvesToConfiguredModel } from '../config/modelReferences';
import type { ForgeConfig } from '../config/types';
import { BUS_CHAT_TITLE_LIMIT } from '../backend/agentMessageOptions';
import type { ChatRef } from './chatMessageResolver';
import {
  atText,
  awaitMessageChatDelivery,
  emitDeliveryActivity,
  formatDeliveryResult,
  messageChatSendLimit,
  MESSAGE_CHAT_WINDOW_MINUTES,
  MESSAGE_CHAT_WINDOW_MS,
  nextAllowedAt,
  pruneMessageChatWindow,
  recordAction,
  rollbackAction,
  type MessageChatActionContext,
  type MessageChatActionSidebar,
} from './messageChatShared';

/** What {@link openWorkerChat} did: the chat it opened, what it is called now,
 *  the model it ended on, and — when the pin failed — why, as text the sender
 *  has to act on. */
interface WorkerChatOpening {
  id: string;
  title: string;
  model?: string;
  pinError?: string;
}

/** Which model to pin the new chat to, and the refusal that says why a name is
 *  not usable. `model` is checked against this window's config only when the
 *  chat opens in this window: for one opened in another, that window's own
 *  advertised list decides, and a worker model only it has configured is a
 *  worker this window can ask for and could never run itself. Checked before
 *  anything is opened, so a name that points at nothing costs no chat, no
 *  counter and no second engine. */
export function pickWorkerModel(input: {
  requested?: string;
  senderModel?: string;
  openedHere: boolean;
  config?: ForgeConfig;
}): { pinModel?: string } | { refusal: string } {
  const { requested, senderModel, openedHere, config } = input;
  if (requested === undefined) return senderModel ? { pinModel: senderModel } : {};
  if (openedHere) {
    if (!config)
      return {
        refusal:
          "Error: message_chat cannot check a `model` name without the loaded config. Omit `model` to open the new chat on this chat's own model.",
      };
    if (!resolvesToConfiguredModel(config, requested))
      return {
        refusal: `Error: "${requested}" is not in list_agent_targets (configured: ${
          config.models.map((model) => model.name).join(', ') || 'none'
        }). Nothing was created and no counter was used.`,
      };
    // Configured is not the same as runnable: a GGUF or a launcher that a rename
    // or a disk cleanup removed leaves the chat open, `running`, and its first
    // message dead with no reason. Checked here, before anything is opened.
    const missing = firstMissingModelFile(config, resolvesToConfiguredModel(config, requested));
    if (missing)
      return {
        refusal: `Error: "${requested}" is configured but its ${missing.field} names a file that does not exist (${missing.file}). Nothing was created and no counter was used.`,
      };
  }
  // Passed on as it was given, not as the base name it resolved to, so a
  // `model@profile` keeps its profile — the agent bus hands the same strings to
  // `setConversationModel` unchanged.
  return { pinModel: requested };
}

/** A worker chat's name: who opened it and the first words of what they asked
 *  for, inside the cap `deriveTitle` enforces. The sender's title is cut to 16
 *  units so the task keeps the rest — a tab named `📨 Message from Sender (id
 *  sender): Ple…` tells a supervisor nothing about which worker it is. */
function workerTitle(sender: ChatRef, message: string): string {
  return deriveTitle(`${shortChatTitle(sender.title, 16)}: ${message.replace(/\s+/g, ' ').trim()}`);
}

/** The same name for a chat that opens in ANOTHER window: it has to fit the
 *  `title` field that request carries, which is shorter than a tab's name, so
 *  the tail is cut rather than the head — the sender's name is the part that
 *  says whose worker it is. */
export function peerWorkerTitle(sender: ChatRef, message: string): string {
  const title = workerTitle(sender, message);
  return title.length <= BUS_CHAT_TITLE_LIMIT
    ? title
    : `${title.slice(0, BUS_CHAT_TITLE_LIMIT - 1)}…`;
}

/** Open the chat, pin its model, name it: the sidebar calls that must not
 *  interleave with another opener's. A pin failure is returned rather than
 *  thrown, because the chat exists either way and a throw would lose its id from
 *  the refusal the sender has to act on. */
async function openWorkerChat(
  facade: ReturnType<MessageChatActionSidebar['getHostFacade']>,
  input: MessageChatActionContext,
): Promise<WorkerChatOpening> {
  const created = await facade.createConversation({
    activate: false,
    openedBy: input.selfId,
    ...(input.workFolder ? { workFolder: input.workFolder } : {}),
    // C4: `clanker: false` is the one direction a tool may move this flag. The
    // inheritance itself lives in `sidebarFacadeWiring.ts`; this only says "do
    // not inherit", so a worker opened by a Clanker chat can still be a plain
    // chat, and a worker opened by a plain chat is never a Clanker chat.
    ...(input.clankerOff ? { clanker: false } : {}),
  });
  const wantedTitle = workerTitle(input.sender, input.message);
  if (input.pinModel === undefined) {
    return {
      id: created.id,
      title: facade.applyAutoTitle?.(created.id, wantedTitle) ? wantedTitle : created.title,
      ...(created.activeModel ? { model: created.activeModel } : {}),
    };
  }
  try {
    await facade.setConversationModel(created.id, input.pinModel);
  } catch (error) {
    return {
      id: created.id,
      title: created.title,
      ...(created.activeModel ? { model: created.activeModel } : {}),
      pinError: error instanceof Error ? error.message : String(error),
    };
  }
  return {
    id: created.id,
    title: facade.applyAutoTitle?.(created.id, wantedTitle) ? wantedTitle : created.title,
    model: input.pinModel,
  };
}

/** End a worker wait whose result will never be read: the settled listener goes
 *  and the wake comes back, so a worker that does start still wakes its opener
 *  the way it did before this wait existed. */
function stopAwaitingWorker(
  workerId: string,
  awaited: { promise: Promise<AwaitedWorkerTurn>; dispose(): void } | undefined,
): void {
  if (!awaited) return;
  awaited.dispose();
  workerWakeSuppression.clear(workerId);
}

/** The awaited worker's turn, turned into the result of the `new` that opened it.
 *  Every outcome kind ends the wait, and only `completed` with a non-empty answer
 *  counts as an answer: `cancelled`, `interrupted`, `failed`, and a completed
 *  turn that wrote nothing, all answer with the same sentence, the kind in it.
 *  The worker's own transcript is the source — the same projection `view` reads —
 *  so what the job gets is what the tab shows, compaction included. */
async function workerAnswerText(
  wait: Promise<AwaitedWorkerTurn>,
  facade: ReturnType<MessageChatActionSidebar['getHostFacade']>,
  target: ChatRef,
  name: string,
  deliveryResult: string,
): Promise<string> {
  const settled = await wait;
  if (settled.kind === 'aborted') {
    // The worker was never asked to stop: only this turn gave up on the wait.
    return (
      `${deliveryResult}\n` +
      `Still running: ${name} (id ${target.id}) had not answered when this turn stopped waiting. ` +
      `It is not a second send — read it later with \`view\` (id ${target.id}).`
    );
  }
  if (settled.kind !== 'completed') {
    return `the worker chat ${target.id} ended without an answer (${settled.kind})`;
  }
  const answer = facade.recentExchanges(target.id, 1)[0]?.answer?.trim();
  if (!answer) return `the worker chat ${target.id} ended without an answer (completed)`;
  return `${deliveryResult}\n\n${name} answered:\n${answer}`;
}

function preflightNewChatCap(
  input: MessageChatActionContext,
): { facade: ReturnType<MessageChatActionSidebar['getHostFacade']> } | { refusal: string } {
  const { sidebar, window, at } = input;
  pruneMessageChatWindow(window, at);
  const sendLimit = messageChatSendLimit(window, true);
  if (sendLimit) return { refusal: input.refuse(sendLimit) };
  if (window.newChatsAt.length >= input.newChatsPerHour) {
    return {
      refusal: input.refuse(
        `Error: the ${input.newChatsPerHour}-new-chat-per-${MESSAGE_CHAT_WINDOW_MINUTES}-min limit for this chat was reached; the next new chat is allowed at ${atText(nextAllowedAt(window.newChatsAt, MESSAGE_CHAT_WINDOW_MS))}.`,
      ),
    };
  }
  try {
    const facade = sidebar.getHostFacade();
    const blockers = facade.chatCapBlockers({ activate: false });
    if (blockers.length > 0) {
      return {
        refusal: input.refuse(`Error: a new chat cannot be opened yet:\n${blockers.join('\n')}`),
      };
    }
    return { facade };
  } catch (error) {
    return {
      refusal: input.refuse(`Error: message_chat could not check the chat cap: ${String(error)}.`),
    };
  }
}

function appendInheritedClankerNotice(
  input: MessageChatActionContext,
  facade: ReturnType<MessageChatActionSidebar['getHostFacade']>,
  openedId: string,
  name: string,
  deliveryResult: string,
): string {
  if (!facade.clankerMode(openedId)) return deliveryResult;
  const hint = input.steerAvailable
    ? `Clanker is on in ${name}, inherited from this chat: it runs without approval cards, except at Clanker's three stops (destructive actions, Forge guard files, a secret read followed by egress). Tell the user. While it works, check on it with message_chat \`view\`; if it runs commands you did not ask for, interrupt it with \`steer\` and tell the user what you saw.`
    : `Clanker is on in ${name}, inherited from this chat: it runs without approval cards, except at Clanker's three stops (destructive actions, Forge guard files, a secret read followed by egress). Tell the user. While it works, check on it with message_chat \`view\`; if it runs commands you did not ask for, tell the user what you saw.`;
  try {
    facade.showConversationNotice(
      input.selfId,
      `Opened ${name} with Clanker on, inherited from this chat. Its three stops still hold; turn it off there with /clanker.`,
    );
  } catch {
    // The worker and its first message already exist; a notice is decoration.
  }
  return `${deliveryResult}\n${hint}`;
}

/** Preflight the chat cap, open the chat, then deliver its first message. Every
 *  failure path refunds the counters it burned, so a refused `new` costs the
 *  sender nothing it did not actually do. */
export async function createNewChat(input: MessageChatActionContext): Promise<string> {
  const preflight = preflightNewChatCap(input);
  if ('refusal' in preflight) return preflight.refusal;
  const { facade } = preflight;
  const { sidebar, window, at } = input;

  recordAction(window, at, true, true, false);
  // The same prologue lock the agent bus's `--new` takes, so a create and its pin
  // cannot interleave with another opener's (`src/chat/newChatPrologue.ts`).
  let opened: WorkerChatOpening;
  try {
    opened = await inNewChatPrologueLock(() => openWorkerChat(facade, input));
  } catch (error) {
    rollbackAction(window, at, true, true, false);
    return input.refuse(`Error: message_chat could not create a new chat: ${String(error)}.`);
  }

  const target: ChatRef = {
    id: opened.id,
    title: opened.title,
    position: input.chats.length + 1,
    running: false,
    ...(opened.model ? { model: opened.model } : {}),
  };
  const name = input.formatName(target);
  if (opened.pinError) {
    rollbackAction(window, at, true, true, false);
    return input.refuse(
      `Error: ${name} is open but could not be pinned to ${input.pinModel}: ${opened.pinError} ` +
        `The first message was not sent, because a chat left on the window's default model loads a second engine. ` +
        `Close ${name}, or pin it by hand and send again.`,
    );
  }

  // C3 (`AGENT_HANDOFF_SIMPLIFY_PLAN.md`): an unattended opener gets the worker's
  // first answer as THIS tool result, so the settled listener goes in before the
  // message is delivered — a worker that answers fast settles in front of a
  // listener that does not exist yet, and the wait would then run to the parent's
  // abort. While it waits, the wake to this opener is suppressed: the answer is
  // already in its hands, and a job has no owner to read the second copy.
  const awaited = input.unattended ? awaitConversationSettled(target.id, input.signal) : undefined;
  if (awaited) workerWakeSuppression.suppress(target.id);

  let result: Awaited<ReturnType<typeof awaitMessageChatDelivery>>;
  try {
    result = await awaitMessageChatDelivery(
      input.unattended
        ? sidebar.deliverChatMessage(input.formatMessage(), target.id, false, input.unattended)
        : sidebar.deliverChatMessage(input.formatMessage(), target.id),
      input.signal,
    );
  } catch (error) {
    stopAwaitingWorker(target.id, awaited);
    rollbackAction(window, at, true, true, false);
    return input.refuse(
      `Error: message_chat could not route the first message: ${String(error)}. The empty chat ${name} remains open; you can close it.`,
    );
  }
  if (result.kind === 'refused') {
    stopAwaitingWorker(target.id, awaited);
    rollbackAction(window, at, true, true, false);
    return input.refuse(
      `Error: ${name} did not accept the first message: ${result.error} Nothing was delivered; the empty chat remains open and can be closed.`,
    );
  }
  // An unconfirmed delivery means the worker may never start, and the only bound
  // on this wait is the parent turn's abort: waiting on a turn that was never
  // admitted would hang a job for nothing. The opener gets today's text, and the
  // wake if the turn does start after all.
  const waitingForAnswer = awaited && result.kind !== 'unconfirmed' ? awaited : undefined;
  if (awaited && !waitingForAnswer) stopAwaitingWorker(target.id, awaited);

  emitDeliveryActivity(input, target, result, false);
  // The model belongs in the result: not pinning a worker is what makes it load a
  // second engine, and the sender cannot learn that from a chat id.
  const deliveryResult = formatDeliveryResult(
    name,
    result,
    'new',
    `model ${target.model ?? 'the window default'}`,
  );
  if (waitingForAnswer) {
    try {
      return await workerAnswerText(waitingForAnswer.promise, facade, target, name, deliveryResult);
    } finally {
      // Whatever ended the wait — an answer, any outcome kind, or the parent's
      // abort — the listener goes and the wake comes back. A parent that dies
      // mid-wait loses both in memory only, and the worker then wakes its
      // opener as it always did: a duplicate at worst.
      waitingForAnswer.dispose();
      workerWakeSuppression.clear(target.id);
    }
  }
  return appendInheritedClankerNotice(input, facade, opened.id, name, deliveryResult);
}
