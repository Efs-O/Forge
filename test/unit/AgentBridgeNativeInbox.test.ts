import { randomUUID } from 'crypto';
import { describe, expect, it, vi } from 'vitest';
import { AgentBridgeNativeInbox } from '../../src/agentMesh/bridge/agentBridgeNativeInbox';
import { MidTurnTellDrain } from '../../src/agent/MidTurnTellDrain';
import { notifyConversationSettled } from '../../src/sidebar/workerChatWake';
import type { ForgeHostFacade } from '../../src/sidebar/ForgeHostFacade';
import type { FacadeSendOptions } from '../../src/sidebar/hostFacadeDeps';

function fixture(busy = false) {
  const id = randomUUID();
  const drain = new MidTurnTellDrain();
  const record = vi.fn(() => true);
  const error = vi.fn();
  const send = vi.fn(
    async (_id: string, _text: string, _attachments: unknown, hooks?: FacadeSendOptions) => {
      hooks?.onStarted?.();
      return { kind: 'completed' as const, finalText: 'Native answer' };
    },
  );
  const facade = {
    send,
    recordConversationNotice: record,
    emitHostActivity: vi.fn(),
    status: () => ({
      activeConversationId: id,
      conversations: [{ id, title: 'Bridge', active_model: 'synthetic' }],
      streamingConversationIds: busy ? [id] : [],
    }),
    cancel: vi.fn(async () => undefined),
    getConversation: () => ({ id, title: 'Bridge', messages: [] }),
  } as unknown as ForgeHostFacade;
  const sendReply = vi.fn(async (_id: string, _text: string, started: () => void) => {
    started();
    return { kind: 'completed' as const, finalText: 'Continuation' };
  });
  const inbox = new AgentBridgeNativeInbox(facade, drain, error, sendReply);
  return { id, drain, facade, send, sendReply, inbox, record, error };
}
describe('bridge uses real native inbox claims and accurate submission hooks', () => {
  it('admits an idle native turn only after submitBusMessage reaches onStarted and preserves machine origin', async () => {
    const f = fixture();
    const started = vi.fn();
    try {
      const result = await f.inbox.send(f.id, 'Synthetic bridge task', { onStarted: started });
      expect(result).toEqual({ kind: 'completed', finalText: 'Native answer' });
      expect(started).toHaveBeenCalledTimes(1);
      expect(f.send).toHaveBeenCalledWith(
        f.id,
        expect.stringContaining('Synthetic bridge task'),
        undefined,
        expect.objectContaining({ origin: { kind: 'chat' }, onStarted: expect.any(Function) }),
      );
    } finally {
      f.inbox.dispose();
    }
  });
  it('claims busy work exactly once and resolves it only when that addressed conversation settles', async () => {
    const f = fixture(true);
    const claimed = vi.fn();
    const started = vi.fn();
    try {
      const result = f.inbox.send(f.id, 'Task joining the running turn', {
        onClaimed: claimed,
        onStarted: started,
      });
      const first = await f.drain.drain(f.id);
      expect(first.messages).toHaveLength(1);
      expect(first.messages[0]?.internal).toBe(true);
      expect(claimed).toHaveBeenCalledTimes(1);
      expect(started).not.toHaveBeenCalled();
      expect((await f.drain.drain(f.id)).messages).toEqual([]);
      await notifyConversationSettled(randomUUID(), { kind: 'completed', finalText: 'Wrong chat' });
      await notifyConversationSettled(f.id, {
        kind: 'completed',
        finalText: 'Common native answer',
      });
      expect(await result).toEqual({ kind: 'completed', finalText: 'Common native answer' });
      expect(f.send).not.toHaveBeenCalled();
    } finally {
      f.inbox.dispose();
    }
  });
  it('submits reply continuations through the internal owner seam and disposes queued promises', async () => {
    const f = fixture();
    const started = vi.fn();
    try {
      expect(
        (await f.inbox.send(f.id, 'Retained reply', { internal: true, onStarted: started })).kind,
      ).toBe('completed');
      expect(f.sendReply).toHaveBeenCalledTimes(1);
      expect(f.send).not.toHaveBeenCalled();
      expect(started).toHaveBeenCalledTimes(1);
    } finally {
      f.inbox.dispose();
    }
    const busy = fixture(true);
    const queued = busy.inbox.send(busy.id, 'Queued request', {});
    busy.inbox.dispose();
    expect((await queued).kind).toBe('cancelled');
  });
});
