import { describe, expect, it, vi } from 'vitest';
import { wireMidTurnTells } from '../../src/sidebar/midTurnTellWiring';
import { MidTurnInbox } from '../../src/agent/MidTurnInbox';
import { MidTurnTellDrain } from '../../src/agent/MidTurnTellDrain';
import { ElapsedTimeNote } from '../../src/agent/elapsedTimeNote';

const CONV = 'conv-tell-wiring';

function wire(inbox: MidTurnInbox): {
  drainTells: (id: string) => Promise<unknown>;
  onTellConsumed: ReturnType<typeof vi.fn>;
} {
  const onTellConsumed = vi.fn();
  const services = wireMidTurnTells({
    tellDrain: new MidTurnTellDrain(),
    midTurnInbox: inbox,
    elapsedTimeNote: new ElapsedTimeNote(() => undefined),
    post: vi.fn(),
    fileChangeReminderEnabled: () => false,
    onTellConsumed,
  });
  return { drainTells: services.drainTells, onTellConsumed };
}

describe('wireMidTurnTells', () => {
  it('reports the chat when a sidebar tell is drawn into the turn', async () => {
    const inbox = new MidTurnInbox();
    inbox.add(CONV, { id: 't1', text: 'also check the log', createdAt: 1 });
    const { drainTells, onTellConsumed } = wire(inbox);
    await drainTells(CONV);
    expect(onTellConsumed).toHaveBeenCalledTimes(1);
    expect(onTellConsumed).toHaveBeenCalledWith(CONV);
  });

  it('reports nothing when no tell is waiting', async () => {
    const { drainTells, onTellConsumed } = wire(new MidTurnInbox());
    await drainTells(CONV);
    expect(onTellConsumed).not.toHaveBeenCalled();
  });
});
