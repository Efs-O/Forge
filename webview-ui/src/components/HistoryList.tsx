import { useEffect, useMemo, useRef, useState } from 'react';
import type {
  CSSProperties,
  Dispatch,
  KeyboardEvent as ReactKeyboardEvent,
  ReactElement,
  RefObject,
  SetStateAction,
} from 'react';
import type {
  JobPanelMeta,
  SessionHistoryMeta,
  SessionTabMeta,
} from '../../../src/sidebar/messageBridge';
import { orderOpenItems } from '../openItemOrder';
import { useResizablePanel } from '../useResizablePanel';
import { failingJobCount } from '../historyFilter';
import { useSessionContentSearch } from '../sessionContentSearch';
import { HistoryPanelView, HISTORY_PANEL_TABS } from './historyPanelView';
import type { PanelTab } from './HistoryTabContent';

// The row-age wording is owned by the row that shows it; this re-export keeps
// `TranscriptPanes`'s resumed marker reading the same single source it always did.
export { relativeTime } from './HistoryChatRow';

interface Props {
  items: SessionHistoryMeta[];
  archived?: SessionHistoryMeta[];
  openItems?: SessionTabMeta[];
  activeId?: string;
  streamingIds?: ReadonlySet<string>;
  queuedIds?: ReadonlySet<string>;
  waitingIds?: ReadonlySet<string>;
  expanded: boolean;
  /** Escape or a click outside the panel. */
  onDismiss: () => void;
  onRestore: (id: string) => void;
  onDelete: (id: string) => void;
  onRename: (id: string, title: string) => void;
  onResetApprovals: (id: string) => void;
  onClose?: (id: string) => void;
  onSwitchOpen?: (id: string) => void;
  onSetKeepOpen?: (id: string, keepOpen: boolean) => void;
  /** The job store, as the host read it for this panel's generation. */
  jobs?: JobPanelMeta[];
  /** False until the host has answered the panel that is open. */
  jobsLoaded?: boolean;
  /**
   * The panel generation App is holding for this open panel; 0 means the panel
   * is closed, so the search box asks the host for nothing. It is App's, not
   * the panel's, because the same number already scopes the Jobs pushes and a
   * second counter here could disagree with the one the host is answering.
   */
  panelId?: number;
  /** A job row was clicked. App sends the navigation; the host's `jobOpened` is what dismisses the panel. */
  onOpenJob?: (id: string) => void;
}

function usePanelClock(expanded: boolean): Date {
  const [nowTick, setNowTick] = useState(() => new Date());
  useEffect(() => {
    if (!expanded) return;
    setNowTick(new Date());
    const timer = setInterval(() => setNowTick(new Date()), 60_000);
    return () => clearInterval(timer);
  }, [expanded]);
  return nowTick;
}

function usePanelReset(
  expanded: boolean,
  setTab: Dispatch<SetStateAction<PanelTab>>,
  setQuery: Dispatch<SetStateAction<string>>,
): void {
  useEffect(() => {
    if (expanded) return;
    setTab('chats');
    setQuery('');
  }, [expanded, setQuery, setTab]);
}

function usePanelDismissal(
  expanded: boolean,
  panelRef: RefObject<HTMLElement | null>,
  onDismiss: () => void,
): void {
  useEffect(() => {
    if (!expanded) return;
    const onDown = (event: MouseEvent): void => {
      if (!(event.target instanceof Node)) return;
      const target = event.target;
      if (panelRef.current?.contains(target)) return;
      if (target instanceof HTMLElement && target.closest('#history-toolbar-btn')) return;
      onDismiss();
    };
    const onKey = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') onDismiss();
    };
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [expanded, onDismiss, panelRef]);
}

function useOpenItemOrder(openItems: SessionTabMeta[], expanded: boolean): SessionTabMeta[] {
  const openOrderRef = useRef<string[] | null>(null);
  if (!expanded) {
    openOrderRef.current = null;
    return openItems;
  }
  const orderedOpenItems = orderOpenItems(openItems, openOrderRef.current ?? []);
  openOrderRef.current = orderedOpenItems.map((item) => item.id);
  return orderedOpenItems;
}

function useClosedRows(
  items: SessionHistoryMeta[],
  archived: SessionHistoryMeta[],
): SessionHistoryMeta[] {
  return useMemo(() => {
    const recentIds = new Set(items.map((item) => item.id));
    return [...items, ...archived.filter((row) => !recentIds.has(row.id))].sort(
      (a, b) => b.updatedAt - a.updatedAt,
    );
  }, [items, archived]);
}

function useHistoryTabNavigation(
  tab: PanelTab,
  setTab: Dispatch<SetStateAction<PanelTab>>,
): (event: ReactKeyboardEvent<HTMLDivElement>) => void {
  const moveTab = (step: number): void => {
    const index = HISTORY_PANEL_TABS.findIndex((entry) => entry.id === tab);
    const next =
      HISTORY_PANEL_TABS[(index + step + HISTORY_PANEL_TABS.length) % HISTORY_PANEL_TABS.length];
    setTab(next.id);
    document.getElementById(`history-tab-${next.id}`)?.focus();
  };
  return (event) => {
    if (event.key === 'ArrowRight' || event.key === 'ArrowDown') {
      event.preventDefault();
      moveTab(1);
    } else if (event.key === 'ArrowLeft' || event.key === 'ArrowUp') {
      event.preventDefault();
      moveTab(-1);
    } else if (event.key === 'Home' || event.key === 'End') {
      event.preventDefault();
      const edge =
        event.key === 'Home'
          ? HISTORY_PANEL_TABS[0]
          : HISTORY_PANEL_TABS[HISTORY_PANEL_TABS.length - 1];
      setTab(edge.id);
      document.getElementById(`history-tab-${edge.id}`)?.focus();
    }
  };
}

/**
 * The sessions panel's shell: search box, tab strip, one scroll container, the
 * resize grip, and the dismissal contract an overlay floating over the
 * transcript needs. What each tab shows is `HistoryTabContent`'s.
 */
export function HistoryList({
  items,
  archived = [],
  expanded,
  onDismiss,
  onRestore,
  onDelete,
  onRename,
  onResetApprovals,
  openItems = [],
  activeId = '',
  streamingIds = new Set<string>(),
  queuedIds = new Set<string>(),
  waitingIds = new Set<string>(),
  onClose = () => undefined,
  onSwitchOpen,
  onSetKeepOpen = () => undefined,
  jobs = [],
  jobsLoaded = true,
  panelId = 0,
  onOpenJob = () => undefined,
}: Props): ReactElement {
  const [tab, setTab] = useState<PanelTab>('chats');
  const [query, setQuery] = useState('');
  // The saved chats the host has read so far for the text in the box. Titles
  // and badges are matched in `historyFilter.ts`; only the host can say which
  // transcripts contain a phrase, so this is the half that comes back from it.
  const contentSearch = useSessionContentSearch({ panelId, tab, query });
  const nowTick = usePanelClock(expanded);
  usePanelReset(expanded, setTab, setQuery);

  const panelRef = useRef<HTMLElement>(null);
  const { size, gripProps } = useResizablePanel(panelRef, expanded);
  const orderedOpenItems = useOpenItemOrder(openItems, expanded);
  usePanelDismissal(expanded, panelRef, onDismiss);

  // Chats is what is open as a tab; Archived is every closed chat. The host
  // keeps closed chats in two lists — the recent history and the overflow past
  // it — but that split is by age only, and the owner read a chat closed an
  // hour ago under "Chats" as an archived chat shown in the wrong place.
  // The host already drops overflow rows that duplicate a recent one; the id
  // check here keeps a transient overlap from drawing a row twice.
  const closedRows = useClosedRows(items, archived);
  // The badges count what a tab holds, not what the search box is leaving in: a
  // number that moved with every typed letter would read as a different panel.
  const counts: Record<PanelTab, { total: number; failing: number }> = {
    chats: { total: orderedOpenItems.length, failing: 0 },
    archived: { total: closedRows.length, failing: 0 },
    jobs: { total: jobs.length, failing: failingJobCount(jobs) },
  };

  const onTabListKeyDown = useHistoryTabNavigation(tab, setTab);

  const panelStyle: CSSProperties | undefined = size
    ? { width: `${size.width}px`, height: `${size.height}px` }
    : undefined;

  return (
    <HistoryPanelView
      expanded={expanded}
      panelRef={panelRef}
      panelStyle={panelStyle}
      query={query}
      setQuery={setQuery}
      tab={tab}
      setTab={setTab}
      counts={counts}
      onTabListKeyDown={onTabListKeyDown}
      content={{
        tab,
        query,
        closed: closedRows,
        openItems: orderedOpenItems,
        activeId,
        streamingIds,
        queuedIds,
        waitingIds,
        jobs,
        jobsLoaded,
        contentMatches: contentSearch.ids,
        contentHits: contentSearch.hits,
        contentSearchPending: contentSearch.pending,
        contentSearchUnreadable: contentSearch.unreadable,
        nowTick,
        onRestore,
        onDelete,
        onRename,
        onResetApprovals,
        onClose,
        onSetKeepOpen,
        onSwitchOpen,
        onOpenJob,
      }}
      gripProps={gripProps}
    />
  );
}
