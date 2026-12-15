/** Shared title and sender-badge projection for panel rendering and host search. */
import type { TitleSource } from '../chat/conversationTitle';
import type { RemoteOriginChannel } from '../remote/remoteInboundSchema';

/** The agents the bus can start a chat, keyed by the name the bus writes. */
const KNOWN_AGENT_LABELS: ReadonlyMap<string, string> = new Map([
  ['claude', 'Claude'],
  ['codex', 'Codex'],
  ['copilot', 'Copilot'],
  ['antigravity', 'Antigravity'],
]);

/** A `<agent>: ` prefix that is the sender's name rather than part of the name. */
const AGENT_TITLE_PREFIX = /^(claude|codex|copilot|antigravity):\s*/i;

/** The small outlined label beside a row: who this chat is answering, or `You`. */
export interface RowBadge {
  label: string;
  /**
   * `agent` takes the badge colour, `you` the quiet description colour. A chat
   * bound to a phone is `agent` too: the colour marks "this was not opened at
   * this machine", not "a model wrote it".
   */
  kind: 'agent' | 'you';
  /** The agent class the badge's colour comes from; absent for `You`. */
  agentClass?: string;
  /** Only where the label could be misread: a channel badge says what is bound, not how the chat began. */
  tooltip?: string;
}

/** The fields a row needs to name its sender — an open tab or a closed chat. */
export interface ChatProvenance {
  title: string;
  title_source?: TitleSource | undefined;
  origin_agent?: string | undefined;
  /** Stored: a Telegram create site stamped the chat at creation, never changed. */
  origin_channel?: RemoteOriginChannel | undefined;
  /** Stored: the conversation id that opened this chat through `message_chat`
   *  `new_chat`. Only its presence badges the row; the id rides along as it was. */
  opened_by?: string | undefined;
  /** Live: the remote binding this chat currently has. Not stored, and moved
   *  to another chat when `/new`, `/chat` or a hand-off rebinds. */
  bound_channel?: RemoteOriginChannel | undefined;
}

/** A chat's title and label: the prefix an old bus chat was named with is not part of its name. */
export function chatRowView(item: ChatProvenance): { title: string; badge: RowBadge } {
  if (item.origin_agent) {
    const name = item.origin_agent.trim();
    const known = KNOWN_AGENT_LABELS.get(name.toLowerCase());
    // An unfamiliar bus peer keeps the name it sent. `You` would be a lie: a
    // person did not open this chat, and a silent badge would make it look like
    // the seven Claude chats beside it.
    return {
      title: item.title,
      badge: known
        ? { label: known, kind: 'agent', agentClass: `history-row-badge-${known.toLowerCase()}` }
        : { label: name, kind: 'agent' },
    };
  }
  // A chat another Forge chat opened (`message_chat` `new_chat`) reads Forge:
  // the opener's title is not a bus sender, so `origin_agent` never names it,
  // and without this the worker read `You`. The opener id is kept as it was;
  // only its presence is read here.
  if (item.opened_by) {
    return {
      title: item.title,
      badge: {
        label: 'Forge',
        kind: 'agent',
        agentClass: 'history-row-badge-forge',
        tooltip: 'Opened by another Forge chat',
      },
    };
  }
  // A chat a Telegram conversation started keeps its stamp for life: the badge
  // says how it began, so it still reads Telegram after the binding has moved
  // to another chat or the chat was archived. Above the legacy prefix on
  // purpose: a stamped row cannot predate `title_source`, so no existing row
  // changes badge here.
  if (item.origin_channel === 'telegram') {
    return {
      title: item.title,
      badge: {
        label: 'Telegram',
        kind: 'agent',
        agentClass: 'history-row-badge-telegram',
        tooltip: 'Started from Telegram',
      },
    };
  }
  const match = AGENT_TITLE_PREFIX.exec(item.title);
  const prefixLabel = match ? KNOWN_AGENT_LABELS.get(match[1].toLowerCase()) : undefined;
  // Chats written before `title_source` existed carry no field, and neither do
  // archive rows rebuilt from session logs — insisting on `prompt` there would
  // leave every old agent chat wearing the prefix this change exists to remove.
  // A name a person typed (`user`) or the retitle job gave (`auto`) is shown
  // exactly as written, prefix and all: nobody but a person chose that text.
  if (prefixLabel && match && item.title_source !== 'user' && item.title_source !== 'auto') {
    return {
      title: item.title.slice(match[0].length),
      badge: {
        label: prefixLabel,
        kind: 'agent',
        agentClass: `history-row-badge-${prefixLabel.toLowerCase()}`,
      },
    };
  }
  // A chat bound to a phone conversation is not `You` — nobody at this machine
  // opened it — and it is not an agent chat either, so it names the channel
  // rather than a model. The tooltip says what the badge actually means: the
  // binding is live state, so a row a person picked with `/chat` is bound too,
  // and the badge may not claim the phone started it. Telegram is the only
  // channel that can badge, and a binding an older build wrote for a retired
  // transport is gone before this is asked, so such a row reads `You`. An
  // unknown channel (`fake` is the test transport's) falls through for the same
  // reason: nothing here proves otherwise.
  if (item.bound_channel === 'telegram') {
    return {
      title: item.title,
      badge: {
        label: 'Telegram',
        kind: 'agent',
        agentClass: 'history-row-badge-telegram',
        tooltip: 'Bound to a Telegram chat',
      },
    };
  }
  return { title: item.title, badge: { label: 'You', kind: 'you' } };
}

/**
 * The rows that came in from a phone: the channel the remote store binds to a
 * conversation id, stamped onto the row that panel is about to draw as
 * `bound_channel` — live state, apart from the stored `origin_channel` a
 * Telegram create site wrote. The caller's reader may name any channel (`fake`
 * is the test transport's); a channel outside `RemoteOriginChannel` leaves its
 * row exactly as it was, since a badge that says the wrong thing is worse than
 * a badge that is missing.
 */
export function withOriginChannel<T extends { id: string }>(
  rows: T[],
  originChannelOf?: (conversationId: string) => string | undefined,
): Array<T & { bound_channel?: RemoteOriginChannel }> {
  if (!originChannelOf) return rows;
  return rows.map((row): T & { bound_channel?: RemoteOriginChannel } => {
    const channel = originChannelOf(row.id);
    return channel === 'telegram' ? { ...row, bound_channel: channel } : row;
  });
}
