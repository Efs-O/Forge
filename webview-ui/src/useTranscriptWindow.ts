import {
  useCallback,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type MutableRefObject,
  type RefObject,
} from 'react';
import type { AppMessage } from './messageOps';
import { toRows, type ActivityViewMode } from './activityRows';
import type { OlderRemote } from './transcriptTailMerge';

const TRANSCRIPT_PAGE_SIZE = 100;
const TRANSCRIPT_MAX_HELD = 300;

interface Anchor {
  key: string;
  top: number;
}

interface TranscriptWindowStart {
  conversationId: string;
  starts: string[];
  ends: string[];
}

function transcriptWindowBounds(
  messages: AppMessage[],
  conversationId: string,
  windowStart: TranscriptWindowStart | undefined,
) {
  const pinnedId =
    windowStart?.conversationId === conversationId ? windowStart.starts[0] : undefined;
  const pinnedIndex = pinnedId ? messages.findIndex((message) => message.id === pinnedId) : -1;
  const start =
    pinnedIndex >= 0 ? pinnedIndex : Math.max(0, messages.length - TRANSCRIPT_PAGE_SIZE);
  const pinnedEndId =
    windowStart?.conversationId === conversationId ? windowStart.ends.at(-1) : undefined;
  const pinnedEndIndex = pinnedEndId
    ? messages.findIndex((message) => message.id === pinnedEndId)
    : -1;
  const heldLimitIndex = Math.min(messages.length - 1, start + TRANSCRIPT_MAX_HELD - 1);
  const end =
    pinnedIndex >= 0
      ? Math.max(pinnedEndIndex >= start ? pinnedEndIndex : start - 1, heldLimitIndex)
      : messages.length - 1;
  const renderedEnd = Math.min(messages.length, end + 1);
  return { pinnedId, pinnedIndex, start, renderedEnd, newerCount: messages.length - renderedEnd };
}

function buildTranscriptRows(
  messages: AppMessage[],
  activityView: ActivityViewMode,
  start: number,
  renderedEnd: number,
  pinnedIndex: number,
  conversationId: string,
  windowStart: TranscriptWindowStart | undefined,
) {
  // Fold each loaded page separately: prepending must not merge its first
  // group into an existing card and change that card's key/disclosure state.
  const boundaries =
    pinnedIndex >= 0 && windowStart?.conversationId === conversationId ? windowStart.starts : [];
  const indexes = boundaries.map((id) => messages.findIndex((message) => message.id === id));
  const starts = [
    start,
    ...indexes.filter((index) => index > start && index < renderedEnd),
    renderedEnd,
  ];
  return starts.slice(0, -1).flatMap((pageStart, pageIndex) =>
    toRows(messages.slice(pageStart, starts[pageIndex + 1]), activityView).map((row, rowIndex) => {
      if (row.kind === 'message') return { ...row, index: row.index + pageStart - start };
      // The group cut by the window's top edge has no stable first message
      // while the tail streams: mark that row so its key and reveal choice stay
      // with the page (`rowKey`, and `ActivityGroup`'s `disclosureId`).
      if (start > 0 && pageIndex === 0 && rowIndex === 0 && row.kind === 'activityGroup') {
        return { ...row, head: true as const };
      }
      return row;
    }),
  );
}

/** The row at the top of the messages pane, and where it sits, to restore after a prepend. */
function captureTranscriptAnchor(el: HTMLElement): Anchor | undefined {
  const top = el.getBoundingClientRect().top;
  const row = Array.from(el.querySelectorAll<HTMLElement>('[data-transcript-row]')).find(
    (candidate) => candidate.getBoundingClientRect().bottom > top,
  );
  const rowKey = row?.dataset.transcriptRow;
  return row && rowKey ? { key: rowKey, top: row.getBoundingClientRect().top - top } : undefined;
}

interface RemoteRequest {
  id: string;
  earlier: number;
}

/** Once a requested page lands (the host's earlier count drops), pin the view to the row that was first. */
function usePinToRemotePage(
  remoteRequest: MutableRefObject<RemoteRequest | undefined>,
  remoteEarlier: number,
  messages: AppMessage[],
  conversationId: string,
  setWindowStart: (next: TranscriptWindowStart) => void,
): void {
  useLayoutEffect(() => {
    const pending = remoteRequest.current;
    if (!pending || remoteEarlier >= pending.earlier) return;
    remoteRequest.current = undefined;
    const lastId = messages.at(-1)?.id;
    setWindowStart({ conversationId, starts: [pending.id], ends: lastId ? [lastId] : [] });
  }, [remoteEarlier, messages, conversationId, remoteRequest, setWindowStart]);
}

function useRestoreTranscriptAnchor(
  windowStart: TranscriptWindowStart | undefined,
  container: RefObject<HTMLDivElement | null>,
  anchor: MutableRefObject<Anchor | undefined>,
): void {
  useLayoutEffect(() => {
    const el = container.current;
    const saved = anchor.current;
    if (!el || !saved) return;
    anchor.current = undefined;
    // Disable native anchoring only while restoring ours, after newly inserted
    // rows have their measured positions rather than estimated heights.
    el.style.overflowAnchor = 'none';
    el.classList.add('cv-warm');
    const restore = () => {
      const row = Array.from(el.querySelectorAll<HTMLElement>('[data-transcript-row]')).find(
        (candidate) => candidate.dataset.transcriptRow === saved.key,
      );
      if (row) {
        el.scrollTop +=
          row.getBoundingClientRect().top - el.getBoundingClientRect().top - saved.top;
      }
    };
    restore();
    let frame = 0;
    if (typeof requestAnimationFrame === 'function') {
      frame = requestAnimationFrame(() => {
        restore();
        frame = requestAnimationFrame(() => {
          el.classList.remove('cv-warm');
          restore();
          el.style.overflowAnchor = '';
        });
      });
    } else {
      el.classList.remove('cv-warm');
      el.style.overflowAnchor = '';
    }
    return () => {
      if (frame) cancelAnimationFrame(frame);
      el.classList.remove('cv-warm');
      el.style.overflowAnchor = '';
    };
  }, [windowStart, container]);
}

/** Page before folding: a single activity row can contain thousands of messages. */
export function useTranscriptWindow(
  messages: AppMessage[],
  conversationId: string,
  activityView: ActivityViewMode,
  container: RefObject<HTMLDivElement | null>,
  userScrolledUp: React.MutableRefObject<boolean>,
  cancelSettling: React.MutableRefObject<(() => void) | undefined>,
  olderRemote?: OlderRemote | undefined,
) {
  const [windowStart, setWindowStart] = useState<TranscriptWindowStart>();
  const { pinnedId, pinnedIndex, start, renderedEnd, newerCount } = transcriptWindowBounds(
    messages,
    conversationId,
    windowStart,
  );
  const view = { messages, start, renderedEnd, conversationId, pinnedId, windowStart, olderRemote };
  const current = useRef(view);
  current.current = view;
  const anchor = useRef<Anchor | undefined>(undefined);
  // A page requested from the host, with the first held message and the host's
  // earlier count at the time. When the page lands, the view pins to that message
  // so the rows just loaded sit above it, as a local reveal does.
  const remoteRequest = useRef<RemoteRequest | undefined>(undefined);
  const remoteEarlier = olderRemote?.earlier ?? 0;
  usePinToRemotePage(remoteRequest, remoteEarlier, messages, conversationId, setWindowStart);
  const rows = useMemo(
    () =>
      buildTranscriptRows(
        messages,
        activityView,
        start,
        renderedEnd,
        pinnedIndex,
        conversationId,
        windowStart,
      ),
    [messages, activityView, start, renderedEnd, pinnedIndex, conversationId, windowStart],
  );

  // Stable callbacks are used by MessageList's once-installed native listeners.
  const holdWindow = useCallback(() => {
    const view = current.current;
    const firstId = view.messages[view.start]?.id;
    if (firstId && firstId !== view.pinnedId) {
      const lastId = view.messages[view.renderedEnd - 1]?.id;
      setWindowStart({
        conversationId: view.conversationId,
        starts: [firstId],
        ends: lastId ? [lastId] : [],
      });
    }
  }, []);

  const followTail = useCallback(() => {
    if (current.current.pinnedId) setWindowStart(undefined);
  }, []);

  const loadEarlier = useCallback(() => {
    const el = container.current;
    const view = current.current;
    if (!el) return;
    if (view.start === 0) {
      // Nothing held above: ask the host for the page before the held rows.
      const remote = view.olderRemote;
      if (!remote || remote.earlier === 0 || remote.pending) return;
      userScrolledUp.current = true;
      cancelSettling.current?.();
      anchor.current = captureTranscriptAnchor(el);
      const firstHeld = view.messages[0];
      if (firstHeld) remoteRequest.current = { id: firstHeld.id, earlier: remote.earlier };
      remote.request();
      return;
    }
    userScrolledUp.current = true;
    cancelSettling.current?.();
    anchor.current = captureTranscriptAnchor(el);
    const firstId = view.messages[Math.max(0, view.start - TRANSCRIPT_PAGE_SIZE)].id;
    const starts =
      view.pinnedId && view.windowStart ? view.windowStart.starts : [view.messages[view.start].id];
    const ends =
      view.pinnedId && view.windowStart
        ? view.windowStart.ends
        : [view.messages[view.renderedEnd - 1].id];
    setWindowStart({ conversationId: view.conversationId, starts: [firstId, ...starts], ends });
  }, [container, userScrolledUp, cancelSettling]);

  useRestoreTranscriptAnchor(windowStart, container, anchor);

  return {
    rows,
    visibleMessageCount: messages.length - start,
    newerCount,
    hiddenCount: start + remoteEarlier,
    loadEarlier,
    holdWindow,
    followTail,
  };
}
