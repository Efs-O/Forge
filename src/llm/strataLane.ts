/**
 * The chat label a request to a local Strata engine carries.
 *
 * One Strata server can serve two Forge chats at once, and its Monitor page could
 * not tell them apart: every request row was unlabelled and the draft and speed
 * figures were one number for both. The server therefore accepts a chat label on
 * the request (`X-Strata-Lane`, percent-encoded because a title is free-form text)
 * and reports per-chat figures back on `GET /metrics`.
 *
 * Only a Strata engine on THIS machine is asked. Any other endpoint would receive
 * a chat title, which is private, so the tests for "does this endpoint understand
 * the header" and "is it ours" live here once: the Monitor reads the looser
 * `isStrataEngine` (reading another host's numbers leaks nothing) and the sender
 * reads the stricter `isLocalStrataEngine`.
 */
import type { ModelConfig } from '../config/types';
import { isUntitled } from '../chat/conversationTitle';
import { endpointHostOf, isLoopbackHost } from '../config/policyYamlNodes';
import { sliceCodePoints } from '../util/codePoints';

/** The request header that names the chat a Strata request came from. */
export const STRATA_LANE_HEADER = 'X-Strata-Lane';

/** How much of a title a label keeps, in code points. With the id suffix the label is
 *  at most 48 code points, the most the server keeps. Code points and not UTF-16 units on
 *  purpose: the label is percent-encoded before it is sent, and `encodeURIComponent`
 *  throws on half a surrogate pair, so a cut that split one would fail the request. */
const LANE_TITLE_MAX = 40;

/** How much of the conversation id names a chat that has no title yet. */
const LANE_ID_MAX = 8;

/** How much of the conversation id is appended to a titled label. The LAST characters,
 *  not the first: the fallback id `c-<Date.now()>` shares its prefix across chats made
 *  close together, so only its tail tells two same-titled chats apart. */
const LANE_TITLE_ID_MAX = 6;

/**
 * Whether `model` is served by a local Strata engine — the same test the Monitor
 * uses to pick its Strata reader (`src/monitor/monitorReaders.ts`), so the header
 * and the page agree on which engine understands `X-Strata-Lane`.
 */
export function isStrataEngine(
  model: Pick<ModelConfig, 'stats' | 'endpoint'> | undefined,
): boolean {
  return !!model && model.stats === 'strata' && !!model.endpoint;
}

/**
 * Whether a request may carry the label: a Strata engine whose endpoint is THIS
 * machine. The sender's gate is stricter than `isStrataEngine` on purpose — reading
 * another host's numbers leaks nothing, but a chat title sent to a Tailscale or LAN
 * Strata server travels further than this machine should send it.
 */
export function isLocalStrataEngine(
  model: Pick<ModelConfig, 'stats' | 'endpoint'> | undefined,
): boolean {
  if (!isStrataEngine(model)) return false;
  return isLoopbackHost(endpointHostOf(model?.endpoint) ?? '');
}

/**
 * The label for one chat. A titled chat gets its title cut to 40 code points plus
 * ` #<last 6 of the conversation id>`, so two chats with the same title still get
 * different labels (Strata merges lanes that share one). A chat with no title yet is
 * `Chat <first 8 of the conversation id>`. Made per request from what the conversation
 * already holds — nothing stores it, and a rename is picked up by the next request.
 */
export function strataLaneLabel(conversation: { id: string; title: string }): string {
  const title = conversation.title.trim();
  if (!title || isUntitled(title)) {
    return `Chat ${conversation.id.slice(0, LANE_ID_MAX)}`;
  }
  const tail = conversation.id.slice(-LANE_TITLE_ID_MAX);
  return `${sliceCodePoints(title, LANE_TITLE_MAX)} #${tail}`;
}
