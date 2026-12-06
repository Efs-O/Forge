import React from 'react';
import { readDisclosure, useDisclosure } from '../disclosureState';
import type { ActivityGroupItem } from '../activityRows';
import { displayDetail, groupMessages, stepMessages } from '../activityRows';
import { sameRowList, toolNameAndDetail } from '../messageOps';
import {
  recoveredFailures,
  summarizeGroup,
  visibleGroupItems,
  type GroupGap,
  type VisibleGroupItem,
} from '../activityGroups';
import { ActivityRow, stepRevealed } from './ActivityRow';
import type { PendingToolCall } from '../pendingToolCalls';
import { groupImages } from '../toolImages';
import { GroupImageStrip } from './ToolThumbnails';

export interface ActivityGroupProps {
  items: ActivityGroupItem[];
  /** This group holds the last message and its conversation is streaming. */
  live: boolean;
  /** Calls whose arguments are still streaming, before a transcript row exists. */
  pendingCalls?: readonly PendingToolCall[] | undefined;
  /**
   * Identity the group's open/closed choice and its gap reveals are stored
   * under, for the group whose first message is not stable: the one cut by the
   * transcript window's top edge, which gains a new first message on every new
   * message while a long turn streams. Without it the reader's choice is read
   * back under an id that was never chosen, and the group closes itself.
   * Defaults to the first message's id.
   */
  disclosureId?: string | undefined;
}

const Chevron = ({ expanded }: { expanded: boolean }): React.ReactElement => (
  <svg
    width={expanded ? '10' : '6'}
    height={expanded ? '6' : '10'}
    viewBox={expanded ? '0 0 10 6' : '0 0 6 10'}
    fill="currentColor"
    aria-hidden="true"
  >
    <path d={expanded ? 'M0 0l5 6 5-6z' : 'M0 0l6 5-6 5z'} />
  </svg>
);

function GroupGapButton({
  groupId,
  gap,
  onReveal,
}: {
  groupId: string;
  gap: GroupGap;
  onReveal: () => void;
}): React.ReactElement {
  const [, remember] = useDisclosure('gap', `${groupId}:${gap.firstStepId}`);
  return (
    <button
      className="activity-group-gap"
      type="button"
      onClick={() => {
        remember(true);
        onReveal();
      }}
    >
      {gap.leading ? '▴' : '⋯'} Show {gap.calls} {gap.leading ? 'earlier' : 'more'}{' '}
      {gap.calls === 1 ? 'call' : 'calls'}
    </button>
  );
}

function itemKey(item: ActivityGroupItem): string {
  return stepMessages(item.step)[0].id;
}

function GroupToggleLabel({
  live,
  summary,
  activeCount,
}: {
  live: boolean;
  summary: ReturnType<typeof summarizeGroup>;
  activeCount: number;
}): React.ReactElement {
  return (
    <span className="activity-group-label">
      {live ? (
        'Working'
      ) : (
        <>
          <span className="activity-group-count">{summary.toolCalls}</span>{' '}
          <span className="activity-group-word">
            tool {summary.toolCalls === 1 ? 'call' : 'calls'}
          </span>
        </>
      )}
      {live && (
        <>
          {' · '}
          <span className="activity-group-count">{activeCount}</span>{' '}
          <span className="activity-group-word">{activeCount === 1 ? 'call' : 'calls'}</span>
        </>
      )}
    </span>
  );
}

function GroupToggleSummary({
  summary,
  unrecovered,
  imageCount,
}: {
  summary: ReturnType<typeof summarizeGroup>;
  unrecovered: number;
  imageCount: number;
}): React.ReactElement {
  return (
    <>
      {summary.failed > 0 && (
        <span className={`activity-group-failed${unrecovered === 0 ? ' is-recovered' : ''}`}>
          {unrecovered > 0 ? `${unrecovered} failed` : `${summary.failed} failed, recovered`}
        </span>
      )}
      {summary.editCount > 0 && (
        <>
          <span className="activity-group-edit-stats">
            · ✎ {summary.editCount}
            {summary.added > 0 && (
              <span className="diff-stat diff-stat-added"> +{summary.added}</span>
            )}
            {summary.removed > 0 && (
              <span className="diff-stat diff-stat-removed"> −{summary.removed}</span>
            )}
          </span>
          <span className="activity-group-edits">{summary.fileLabel}</span>
        </>
      )}
      {imageCount > 0 && (
        <span className="activity-group-images">
          · {imageCount} {imageCount === 1 ? 'image' : 'images'}
        </span>
      )}
      {summary.retries > 0 && (
        <span className="activity-group-retry">
          [{summary.retries} {summary.retries === 1 ? 'retry' : 'retries'}]
        </span>
      )}
    </>
  );
}

function GroupToggle({
  items,
  live,
  expanded,
  summary,
  activeCount,
  unrecovered,
  status,
  imageCount,
  onToggle,
}: {
  items: ActivityGroupItem[];
  live: boolean;
  expanded: boolean;
  summary: ReturnType<typeof summarizeGroup>;
  activeCount: number;
  unrecovered: number;
  status: string;
  imageCount: number;
  onToggle: () => void;
}): React.ReactElement {
  return (
    <button
      className={`activity-group-toggle${unrecovered > 0 ? ' has-failure' : ''}`}
      type="button"
      disabled={items.length === 0}
      onClick={onToggle}
      aria-expanded={expanded}
    >
      <span className="activity-group-chevron">
        {items.length > 0 && <Chevron expanded={expanded} />}
      </span>
      <span
        className={`activity-group-status${unrecovered > 0 ? ' is-failed' : live ? ' is-live' : ''}`}
      >
        {live && unrecovered === 0 ? '●' : status}
      </span>
      <GroupToggleLabel live={live} summary={summary} activeCount={activeCount} />
      <GroupToggleSummary summary={summary} unrecovered={unrecovered} imageCount={imageCount} />
    </button>
  );
}

function CollapsedGroupDetails({
  items,
  expanded,
  live,
  activeName,
  activeTarget,
  activePending,
  activeFailed,
  pendingCalls,
  onOpen,
}: {
  items: ActivityGroupItem[];
  expanded: boolean;
  live: boolean;
  activeName: string | undefined;
  activeTarget: string;
  activePending: boolean;
  activeFailed: boolean;
  pendingCalls: readonly PendingToolCall[];
  onOpen: () => void;
}): React.ReactElement {
  return (
    <>
      {!expanded && <GroupImageStrip items={items} onMore={onOpen} />}
      {!expanded && live && activeName && (
        <div className="activity-group-pending" role="status">
          <span
            className={`tool-row-status ${activePending ? 'is-pending' : activeFailed ? 'is-error' : 'is-ok'}`}
          >
            {activePending ? '○' : activeFailed ? '✕' : '✓'}
          </span>
          {pendingCalls.length > 1 ? (
            <>
              <span className="activity-group-pending-count">{pendingCalls.length}</span>{' '}
              <span className="activity-group-pending-name">calls</span>{' '}
              <span className="activity-group-pending-meta">running</span>
            </>
          ) : (
            <span className="activity-group-pending-name">{activeName}</span>
          )}
          {pendingCalls.length <= 1 && activeTarget && (
            <span className="activity-group-pending-target" title={activeTarget}>
              {activeTarget}
            </span>
          )}
        </div>
      )}
    </>
  );
}

function ExpandedGroupBody({
  groupId,
  items,
  onRefresh,
}: {
  groupId: string;
  items: VisibleGroupItem[];
  onRefresh: () => void;
}): React.ReactElement {
  return (
    <div className="activity-group-body">
      {items.map((item) => {
        if (item.kind === 'gap') {
          return (
            <GroupGapButton
              key={`gap-${item.firstStepId}`}
              groupId={groupId}
              gap={item}
              onReveal={onRefresh}
            />
          );
        }
        return <ActivityRow key={itemKey(item)} step={item.step} />;
      })}
    </div>
  );
}

function visibleItemsForGroup(
  items: ActivityGroupItem[],
  recovered: ReadonlySet<string>,
  disclosureKey: string,
): VisibleGroupItem[] {
  const opened = new Set(
    items.flatMap((item) => (stepRevealed(item.step) ? [stepMessages(item.step)[0].id] : [])),
  );
  const initialItems = visibleGroupItems(items, recovered, new Set(), opened);
  const revealed = new Set(
    initialItems.flatMap((item) =>
      item.kind === 'gap' && readDisclosure('gap', `${disclosureKey}:${item.firstStepId}`) === true
        ? [item.firstStepId]
        : [],
    ),
  );
  return visibleGroupItems(items, recovered, revealed, opened);
}

function activeCallDetails(
  items: ActivityGroupItem[],
  live: boolean,
  pendingCalls: readonly PendingToolCall[],
) {
  const recordedTools = live
    ? items.flatMap((item) => item.step.attempts.flatMap((attempt) => attempt.tools))
    : [];
  const recorded =
    recordedTools
      .filter((tool) => tool.toolResultTotal === undefined && !tool.toolIsError)
      .at(-1) ?? recordedTools.at(-1);
  const writing = pendingCalls.at(-1);
  const recordedLabel = recorded ? toolNameAndDetail(recorded) : undefined;
  const activeName = writing
    ? pendingCalls.length > 1
      ? `${pendingCalls.length} calls running`
      : writing.toolName
    : recordedLabel?.name;
  const activeTarget = displayDetail(
    writing?.target ?? recorded?.toolTarget ?? recordedLabel?.detail ?? '',
  );
  return {
    activeName,
    activeTarget,
    activePending: Boolean(
      writing || (recorded && recorded.toolResultTotal === undefined && !recorded.toolIsError),
    ),
    activeFailed: Boolean(!writing && recorded?.toolIsError),
  };
}

function ActivityGroupView({
  items,
  live,
  pendingCalls = [],
  disclosureId,
}: ActivityGroupProps): React.ReactElement {
  const firstId =
    groupMessages(items)[0]?.id ??
    pendingCalls[0]?.toolCallId ??
    `pending-${pendingCalls[0]?.index ?? 0}`;
  // Every disclosure choice below keys on this, not on `firstId`: the group at
  // the window's top edge is handed an id that does not move with the window.
  const disclosureKey = disclosureId ?? firstId;
  const [choice, setChoice] = useDisclosure('group', disclosureKey);
  const [, refreshGaps] = React.useState(0);
  const summary = summarizeGroup(items);
  const recovered = recoveredFailures(items);
  const unrecovered = Math.max(0, summary.failed - recovered.size);
  const visibleItems = visibleItemsForGroup(items, recovered, disclosureKey);
  const imageCount = groupImages(items).length;
  // An explicitly opened call keeps the group open on remount.
  const openedItem = items.some((item) => item.kind === 'step' && stepRevealed(item.step));
  const expanded = choice ?? openedItem;
  const status = unrecovered > 0 ? '✕' : summary.pending ? '○' : '✓';
  const { activeName, activeTarget, activePending, activeFailed } = activeCallDetails(
    items,
    live,
    pendingCalls,
  );
  const activeCount = summary.toolCalls + pendingCalls.length;

  return (
    <section className={`activity-group${expanded ? ' activity-group-open' : ''}`}>
      <GroupToggle
        items={items}
        live={live}
        expanded={expanded}
        summary={summary}
        activeCount={activeCount}
        unrecovered={unrecovered}
        status={status}
        imageCount={imageCount}
        onToggle={() => setChoice(!expanded)}
      />
      <CollapsedGroupDetails
        items={items}
        expanded={expanded}
        live={live}
        activeName={activeName}
        activeTarget={activeTarget}
        activePending={activePending}
        activeFailed={activeFailed}
        pendingCalls={pendingCalls}
        onOpen={() => setChoice(true)}
      />
      {expanded && (
        <ExpandedGroupBody
          groupId={disclosureKey}
          items={visibleItems}
          onRefresh={() => refreshGaps((version) => version + 1)}
        />
      )}
    </section>
  );
}

/** Compare transcript contents, plus the state that changes the header/body. */
export const ActivityGroup = React.memo(
  ActivityGroupView,
  (a, b) =>
    a.live === b.live &&
    a.pendingCalls === b.pendingCalls &&
    a.disclosureId === b.disclosureId &&
    sameRowList(groupMessages(a.items), groupMessages(b.items)),
);
