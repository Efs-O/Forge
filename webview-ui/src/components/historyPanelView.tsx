import React from 'react';
import type { CSSProperties, KeyboardEventHandler, RefObject } from 'react';
import { SESSION_SEARCH_QUERY_MAX_CHARS } from '../../../src/sidebar/conversation/sessionSearchMessages';
import { HistoryTabContent, type HistoryTabContentProps, type PanelTab } from './HistoryTabContent';

export const HISTORY_PANEL_TABS = [
  { id: 'chats', label: 'Chats' },
  { id: 'archived', label: 'Archived' },
  { id: 'jobs', label: 'Jobs' },
] as const;

const SEARCH_PLACEHOLDER: Record<PanelTab, string> = {
  chats: 'Search chats',
  archived: 'Search archived chats',
  jobs: 'Search jobs',
};

interface Props {
  expanded: boolean;
  panelRef: RefObject<HTMLElement | null>;
  panelStyle: CSSProperties | undefined;
  query: string;
  setQuery: React.Dispatch<React.SetStateAction<string>>;
  tab: PanelTab;
  setTab: React.Dispatch<React.SetStateAction<PanelTab>>;
  counts: Record<PanelTab, { total: number; failing: number }>;
  onTabListKeyDown: KeyboardEventHandler<HTMLDivElement>;
  content: HistoryTabContentProps;
  gripProps: React.ComponentProps<'span'>;
}

function HistoryPanelTabs({
  tab,
  setTab,
  counts,
  onKeyDown,
}: Pick<Props, 'tab' | 'setTab' | 'counts'> & {
  onKeyDown: KeyboardEventHandler<HTMLDivElement>;
}): React.ReactElement {
  return (
    <div
      role="tablist"
      aria-label="Panel sections"
      className="history-tablist"
      onKeyDown={onKeyDown}
    >
      {HISTORY_PANEL_TABS.map((entry) => {
        const selected = entry.id === tab;
        const count = counts[entry.id];
        const shown = entry.id === 'jobs' && count.failing > 0 ? count.failing : count.total;
        return (
          <button
            key={entry.id}
            id={`history-tab-${entry.id}`}
            type="button"
            role="tab"
            className="history-tab"
            aria-selected={selected}
            aria-controls={`history-tabpanel-${entry.id}`}
            tabIndex={selected ? 0 : -1}
            onClick={() => setTab(entry.id)}
          >
            <span className="history-tab-label">{entry.label}</span>
            <span
              className={`history-tab-count${
                entry.id === 'jobs' && count.failing > 0
                  ? ' history-tab-count--failing'
                  : entry.id === 'chats'
                    ? ' history-tab-count--chats'
                    : entry.id === 'archived'
                      ? ' history-tab-count--archived'
                      : ''
              }`}
              title={
                entry.id === 'jobs' && count.failing > 0
                  ? `${count.failing} of ${count.total} jobs failing`
                  : undefined
              }
            >
              {shown}
            </span>
          </button>
        );
      })}
    </div>
  );
}

export function HistoryPanelView(props: Props): React.ReactElement {
  const {
    expanded,
    panelRef,
    panelStyle,
    query,
    setQuery,
    tab,
    setTab,
    counts,
    content,
    gripProps,
  } = props;
  return (
    <section
      id="history-panel"
      ref={panelRef}
      aria-label="Conversation history"
      hidden={!expanded}
      style={panelStyle}
    >
      <div className="history-panel-head">
        <input
          id="history-search"
          className="history-search"
          type="search"
          maxLength={SESSION_SEARCH_QUERY_MAX_CHARS}
          aria-label={`Search ${SEARCH_PLACEHOLDER[tab].replace(/^Search /, '').toLowerCase()}`}
          placeholder={SEARCH_PLACEHOLDER[tab]}
          title={
            tab === 'jobs'
              ? undefined
              : 'All keywords must match. Use "exact phrases" and -exclude or -"excluded phrases".'
          }
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          onKeyDown={(event) => {
            if (event.key !== 'Escape' || !query) return;
            event.stopPropagation();
            event.preventDefault();
            setQuery('');
          }}
        />
        {tab !== 'jobs' && (
          <span className="history-search-help">All keywords · "exact phrase" · -exclude</span>
        )}
        <HistoryPanelTabs
          tab={tab}
          setTab={setTab}
          counts={counts}
          onKeyDown={props.onTabListKeyDown}
        />
      </div>
      <div
        className="history-scroll"
        id={`history-tabpanel-${tab}`}
        role="tabpanel"
        aria-labelledby={`history-tab-${tab}`}
      >
        <HistoryTabContent key={tab} {...content} />
      </div>
      <span {...gripProps} />
    </section>
  );
}
