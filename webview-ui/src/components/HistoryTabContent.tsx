/**
 * What one tab of the sessions panel shows: its rows, and the empty or
 * no-match line that stands in for them.
 *
 * Split out of `HistoryList.tsx`, which is the panel's shell — search box, tab
 * strip, the one scroll container, the resize grip, dismissal — and would
 * otherwise carry both jobs at once past this repo's 350-line split point. The
 * row-management state (one menu, one rename at a time) lives here with the
 * rows it names; the shell never sees a row id.
 */
import { useState } from 'react';
import type { ReactElement } from 'react';
import type {
  JobPanelMeta,
  SessionHistoryMeta,
  SessionTabMeta,
} from '../../../src/sidebar/messageBridge';
import { filterChatRows, filterJobRows, noMatchMessage } from '../historyFilter';
import { HistoryChatRow, HistoryOpenRow } from './HistoryChatRow';
import { HistoryJobRow } from './HistoryJobRow';
import type { SessionSearchHit } from '../../../src/sidebar/conversation/sessionSearchMessages';

/** The three sections the panel shows as tabs rather than as three scroll boxes. */
export type PanelTab = 'chats' | 'archived' | 'jobs';

export interface HistoryTabContentProps {
  tab: PanelTab;
  /** The search box's text. Empty means show everything. */
  query: string;
  /** Every closed chat — recent history and older overflow — newest first. */
  closed: SessionHistoryMeta[];
  /** The open tabs, already in the order the panel captured when it opened. */
  openItems: SessionTabMeta[];
  activeId: string;
  streamingIds: ReadonlySet<string>;
  queuedIds: ReadonlySet<string>;
  waitingIds: ReadonlySet<string>;
  jobs: JobPanelMeta[];
  jobsLoaded: boolean;
  /**
   * Ids the host reported for saved text that matches the box. Empty and
   * `contentSearchPending` false is a complete answer; pending true means the
   * walk is still going and an empty set proves nothing yet.
   */
  contentMatches: ReadonlySet<string>;
  contentHits?: ReadonlyMap<string, SessionSearchHit>;
  /** True while the host has not finished reading the chats this tab shows. */
  contentSearchPending: boolean;
  /** Archived chats the host could not read; a no-match must not be read as proof. */
  contentSearchUnreadable?: number;
  /** The minute the relative labels were last drawn. */
  nowTick: Date;
  onRestore: (id: string) => void;
  onDelete: (id: string) => void;
  onRename: (id: string, title: string) => void;
  onResetApprovals: (id: string) => void;
  onClose: (id: string) => void;
  onSetKeepOpen: (id: string, keepOpen: boolean) => void;
  onSwitchOpen?: ((id: string) => void) | undefined;
  onOpenJob: (id: string) => void;
}

function HistoryChatRows({
  rows,
  listId,
  query,
  contentHits,
  menuId,
  renamingId,
  setMenuId,
  setRenamingId,
  onRestore,
  onDelete,
  onRename,
  onResetApprovals,
}: {
  rows: SessionHistoryMeta[];
  listId: string;
  query: string;
  contentHits: ReadonlyMap<string, SessionSearchHit> | undefined;
  menuId: string | null;
  renamingId: string | null;
  setMenuId: (id: string | null) => void;
  setRenamingId: (id: string | null) => void;
  onRestore: (id: string) => void;
  onDelete: (id: string) => void;
  onRename: (id: string, title: string) => void;
  onResetApprovals: (id: string) => void;
}): ReactElement {
  return (
    <div id={listId}>
      {rows.map((item) => (
        <HistoryChatRow
          key={item.id}
          item={item}
          query={query}
          snippet={contentHits?.get(item.id)?.snippet}
          renaming={renamingId === item.id}
          menuOpen={menuId === item.id}
          onOpenMenu={setMenuId}
          onStartRename={setRenamingId}
          onRestore={onRestore}
          onDelete={onDelete}
          onRename={onRename}
          onResetApprovals={onResetApprovals}
        />
      ))}
    </div>
  );
}

function HistorySearchFootnote({
  pending,
  unreadable,
}: {
  pending: boolean;
  unreadable: number;
}): ReactElement | null {
  if (pending) return <p id="history-search-partial">Still searching saved chats…</p>;
  if (unreadable > 0)
    return (
      <p id="history-search-unreadable">
        Search could not read {unreadable} saved
        {unreadable === 1 ? ' chat' : ' chats'}.
      </p>
    );
  return null;
}

function HistoryNoMatchOrSearching({
  query,
  pending,
  unreadable,
}: {
  query: string;
  pending: boolean;
  unreadable: number;
}): ReactElement {
  return pending ? (
    <p id="history-search-pending">Searching saved chats…</p>
  ) : (
    <>
      <p id="history-no-match">{noMatchMessage(query)}</p>
      <HistorySearchFootnote pending={pending} unreadable={unreadable} />
    </>
  );
}

function HistoryJobsTabContent({
  jobs,
  jobsLoaded,
  query,
  searching,
  streamingIds,
  nowTick,
  onOpenJob,
}: {
  jobs: JobPanelMeta[];
  jobsLoaded: boolean;
  query: string;
  searching: boolean;
  streamingIds: ReadonlySet<string>;
  nowTick: Date;
  onOpenJob: (id: string) => void;
}): ReactElement {
  const rows = filterJobRows(jobs, query);
  if (rows.length > 0)
    return (
      <div id="history-jobs-list">
        {rows.map((job) => (
          <HistoryJobRow
            key={job.id}
            job={job}
            now={nowTick}
            running={
              job.runningConversationId !== null && streamingIds.has(job.runningConversationId)
            }
            onOpen={onOpenJob}
          />
        ))}
      </div>
    );
  if (jobs.length > 0 && searching) return <p id="history-no-match">{noMatchMessage(query)}</p>;
  return <p id="history-jobs-empty">{jobsLoaded ? 'No jobs yet.' : 'Loading jobs…'}</p>;
}

function HistoryArchivedTabContent({
  closed,
  query,
  contentMatches,
  contentHits,
  searching,
  contentSearchPending,
  contentSearchUnreadable,
  menuId,
  renamingId,
  setMenuId,
  setRenamingId,
  onRestore,
  onDelete,
  onRename,
  onResetApprovals,
}: {
  closed: SessionHistoryMeta[];
  query: string;
  contentMatches: ReadonlySet<string>;
  contentHits: ReadonlyMap<string, SessionSearchHit> | undefined;
  searching: boolean;
  contentSearchPending: boolean;
  contentSearchUnreadable: number;
  menuId: string | null;
  renamingId: string | null;
  setMenuId: (id: string | null) => void;
  setRenamingId: (id: string | null) => void;
  onRestore: (id: string) => void;
  onDelete: (id: string) => void;
  onRename: (id: string, title: string) => void;
  onResetApprovals: (id: string) => void;
}): ReactElement {
  const rows = filterChatRows(closed, query, contentMatches, contentHits);
  if (rows.length > 0)
    return (
      <>
        <HistoryChatRows
          rows={rows}
          listId="history-list"
          query={query}
          contentHits={contentHits}
          menuId={menuId}
          renamingId={renamingId}
          setMenuId={setMenuId}
          setRenamingId={setRenamingId}
          onRestore={onRestore}
          onDelete={onDelete}
          onRename={onRename}
          onResetApprovals={onResetApprovals}
        />
        <HistorySearchFootnote
          pending={contentSearchPending}
          unreadable={contentSearchUnreadable}
        />
      </>
    );
  if (closed.length > 0 && searching)
    return (
      <HistoryNoMatchOrSearching
        query={query}
        pending={contentSearchPending}
        unreadable={contentSearchUnreadable}
      />
    );
  return <p id="history-archive-empty">Nothing archived yet.</p>;
}

function HistoryOpenTabContent({
  openItems,
  query,
  contentMatches,
  contentHits,
  contentSearchPending,
  contentSearchUnreadable,
  activeId,
  streamingIds,
  queuedIds,
  waitingIds,
  searching,
  onRestore,
  onClose,
  onSetKeepOpen,
  onSwitchOpen,
}: {
  openItems: SessionTabMeta[];
  query: string;
  contentMatches: ReadonlySet<string>;
  contentHits: ReadonlyMap<string, SessionSearchHit> | undefined;
  contentSearchPending: boolean;
  contentSearchUnreadable: number;
  activeId: string;
  streamingIds: ReadonlySet<string>;
  queuedIds: ReadonlySet<string>;
  waitingIds: ReadonlySet<string>;
  searching: boolean;
  onRestore: (id: string) => void;
  onClose: (id: string) => void;
  onSetKeepOpen: (id: string, keepOpen: boolean) => void;
  onSwitchOpen: ((id: string) => void) | undefined;
}): ReactElement {
  const rows = filterChatRows(openItems, query, contentMatches, contentHits);
  if (rows.length === 0) {
    if (openItems.length === 0) return <p id="history-empty">No open chats.</p>;
    return (
      <HistoryNoMatchOrSearching
        query={query}
        pending={contentSearchPending}
        unreadable={contentSearchUnreadable}
      />
    );
  }
  return (
    <>
      <div id="history-open-list">
        {rows.map((item) => (
          <HistoryOpenRow
            key={item.id}
            item={item}
            query={query}
            snippet={contentHits?.get(item.id)?.snippet}
            active={item.id === activeId}
            live={
              streamingIds.has(item.id)
                ? 'running'
                : waitingIds.has(item.id)
                  ? 'waiting'
                  : queuedIds.has(item.id)
                    ? 'queued'
                    : 'open'
            }
            onSwitch={(id) => (onSwitchOpen ?? onRestore)(id)}
            onClose={onClose}
            onSetKeepOpen={onSetKeepOpen}
          />
        ))}
      </div>
      {rows.length > 0 && searching && (
        <HistorySearchFootnote
          pending={contentSearchPending}
          unreadable={contentSearchUnreadable}
        />
      )}
    </>
  );
}

export function HistoryTabContent({
  tab,
  query,
  closed,
  openItems,
  activeId,
  streamingIds,
  queuedIds,
  waitingIds,
  jobs,
  jobsLoaded,
  contentMatches,
  contentHits,
  contentSearchPending,
  contentSearchUnreadable = 0,
  nowTick,
  onRestore,
  onDelete,
  onRename,
  onResetApprovals,
  onClose,
  onSetKeepOpen,
  onSwitchOpen,
  onOpenJob,
}: HistoryTabContentProps): ReactElement {
  // Only one row may be open or editing at a time, so both live here as an id
  // rather than as per-row state that would survive the row being re-keyed.
  const [menuId, setMenuId] = useState<string | null>(null);
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const searching = query.trim() !== '';

  if (tab === 'jobs')
    return (
      <HistoryJobsTabContent
        jobs={jobs}
        jobsLoaded={jobsLoaded}
        query={query}
        searching={searching}
        streamingIds={streamingIds}
        nowTick={nowTick}
        onOpenJob={onOpenJob}
      />
    );
  if (tab === 'archived')
    return (
      <HistoryArchivedTabContent
        closed={closed}
        query={query}
        contentMatches={contentMatches}
        contentHits={contentHits}
        searching={searching}
        contentSearchPending={contentSearchPending}
        contentSearchUnreadable={contentSearchUnreadable}
        menuId={menuId}
        renamingId={renamingId}
        setMenuId={setMenuId}
        setRenamingId={setRenamingId}
        onRestore={onRestore}
        onDelete={onDelete}
        onRename={onRename}
        onResetApprovals={onResetApprovals}
      />
    );
  return (
    <HistoryOpenTabContent
      openItems={openItems}
      query={query}
      contentMatches={contentMatches}
      contentHits={contentHits}
      contentSearchPending={contentSearchPending}
      contentSearchUnreadable={contentSearchUnreadable}
      activeId={activeId}
      streamingIds={streamingIds}
      queuedIds={queuedIds}
      waitingIds={waitingIds}
      searching={searching}
      onRestore={onRestore}
      onClose={onClose}
      onSetKeepOpen={onSetKeepOpen}
      onSwitchOpen={onSwitchOpen}
    />
  );
}
