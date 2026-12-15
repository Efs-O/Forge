import { describe, expect, it } from 'vitest';
import { AgentBoardStore } from '../../src/agentMesh/board/agentBoardStore';

describe.skipIf(process.env['AGENT_BOARD_WORKER'] !== '1')('agent board append process', () => {
  // Fifty concurrent appends through the lock-retrying store, measured over the
  // 5 s default in a full-suite run and green in isolation. The parent that
  // spawns this file as a real process allows 30 s for two of these.
  it('appends fifty events through the shared store', async () => {
    const root = process.env['AGENT_BOARD_ROOT'];
    if (!root) throw new Error('AGENT_BOARD_ROOT is required');
    const store = new AgentBoardStore({ root, board: 'repo', isHostAlive: () => true });
    await Promise.all(
      Array.from({ length: 50 }, (_, index) =>
        store.append({
          threadId: 'concurrent',
          from: { kind: 'cli_agent', id: `worker-${process.pid}`, name: 'codex' },
          kind: 'post',
          body: String(index),
        }),
      ),
    );
    expect(
      store.readEvents().filter((event) => event.from.id === `worker-${process.pid}`),
    ).toHaveLength(50);
  }, 20_000);
});
