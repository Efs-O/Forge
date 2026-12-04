import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  agentStartedThreadIds,
  watchAgentBoardForNewThreads,
} from '../../src/agentMesh/board/agentBoardAutoOpen';
import type { AgentBoardEvent, AgentBoardStore } from '../../src/agentMesh/board/agentBoardStore';

const BOARD = 'n:/repo/.git';

function start(
  threadId: string,
  fields: { board?: string; owner?: boolean } = {},
): AgentBoardEvent {
  return {
    seq: 1,
    eventId: `e-${threadId}`,
    ts: 0,
    board: fields.board ?? BOARD,
    threadId,
    from: fields.owner
      ? { kind: 'owner', id: 'owner', name: 'owner' }
      : { kind: 'cli_agent', id: 'claude', name: 'claude' },
    kind: 'start',
    title: threadId,
  };
}

function fakeStore(events: AgentBoardEvent[]): Promise<AgentBoardStore> {
  return Promise.resolve({ board: BOARD, readEvents: () => events } as unknown as AgentBoardStore);
}

describe('agentStartedThreadIds', () => {
  it('keeps agent-started threads on this board, not the owner’s or another repository’s', () => {
    const post: AgentBoardEvent = { ...start('a'), kind: 'post', threadId: 'p' };
    const ids = agentStartedThreadIds(
      [start('a'), start('b', { owner: true }), start('c', { board: 'n:/other/.git' }), post],
      BOARD,
    );
    expect([...ids]).toEqual(['a']);
  });
});

describe('watchAgentBoardForNewThreads', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('opens once for a thread started after the watch began, never for the baseline', async () => {
    const events = [start('old')];
    const open = vi.fn();
    const watch = watchAgentBoardForNewThreads({
      store: fakeStore(events),
      enabled: () => true,
      open,
      intervalMs: 100,
    });
    await vi.advanceTimersByTimeAsync(250);
    expect(open).not.toHaveBeenCalled();

    events.push(start('new'));
    await vi.advanceTimersByTimeAsync(100);
    expect(open).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(300);
    expect(open).toHaveBeenCalledTimes(1);
    watch.dispose();
  });

  it('stays closed while switched off, and does not open later for that thread', async () => {
    const events: AgentBoardEvent[] = [];
    const open = vi.fn();
    let enabled = false;
    const watch = watchAgentBoardForNewThreads({
      store: fakeStore(events),
      enabled: () => enabled,
      open,
      intervalMs: 100,
    });
    await vi.advanceTimersByTimeAsync(50);
    events.push(start('quiet'));
    await vi.advanceTimersByTimeAsync(100);
    enabled = true;
    await vi.advanceTimersByTimeAsync(300);
    expect(open).not.toHaveBeenCalled();
    watch.dispose();
  });

  it('watches nothing in a window with no workspace folder', () => {
    const open = vi.fn();
    watchAgentBoardForNewThreads({ store: undefined, enabled: () => true, open }).dispose();
    expect(open).not.toHaveBeenCalled();
  });
});
