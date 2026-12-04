import { describe, expect, it } from 'vitest';
import { AgentBoardStore } from '../../src/agentMesh/board/agentBoardStore';

describe.skipIf(process.env['AGENT_BOARD_WORKER'] !== '1')('agent board append process', () => {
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
  });
});
