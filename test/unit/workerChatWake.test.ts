import { afterEach, describe, expect, it, vi } from 'vitest';
import { MidTurnInbox } from '../../src/agent/MidTurnInbox';
import {
  createSidebarPromptRouter,
  type SidebarPromptRouter,
} from '../../src/sidebar/backgroundExitNotice';
import type { MidTurnTellOrigin } from '../../src/agent/MidTurnInbox';
import type { ConversationRuntime } from '../../src/sidebar/conversation/sessionTypes';
import { chainStartOrigin, createWorkerChatWake } from '../../src/chat/workerChatWake';
import type { ForgeRequestOutcome } from '../../src/sidebar/turn/turnOutcome';

const routers: SidebarPromptRouter[] = [];

// `startedByOrigin` stands in for the chain-start mark `runSendChain` sets:
// `null` leaves no mark at all, the way a settle with no chain start does.
// (It is `null`, not `undefined`, because `undefined` would take the default.)
function makeWake(reserved: boolean, openerOpen = true, startedByOrigin: boolean | null = true) {
  const inbox = new MidTurnInbox();
  let tellNumber = 0;
  const addTell = vi.fn(
    ({
      conversationId,
      text,
      internal,
      tellId,
      origin,
    }: {
      conversationId: string;
      text: string;
      internal?: boolean;
      tellId?: string;
      origin?: Parameters<typeof inbox.add>[1]['origin'];
    }) => {
      tellNumber += 1;
      inbox.add(conversationId, {
        id: tellId ?? `tell-${tellNumber}`,
        text,
        ...(internal ? { internal: true } : {}),
        ...(origin ? { origin } : {}),
      });
    },
  );
  const send = vi.fn(() =>
    Promise.resolve<ForgeRequestOutcome>({ kind: 'completed', finalText: '' }),
  );
  const router = createSidebarPromptRouter({
    activeId: () => 'active',
    isReserved: () => reserved,
    addTell,
    removeTell: () => false,
    markSendNow: () => false,
    isStreaming: () => false,
    interruptForSteering: async () => {},
    send,
    isOpen: () => openerOpen,
  });
  routers.push(router);
  const routeInternal = vi.fn((text: string, id: string, origin: MidTurnTellOrigin) =>
    router.routeInternal(text, id, origin),
  );
  const logDrop = vi.fn();
  const opener = { id: 'opener-id', title: 'Supervisor' } as ConversationRuntime;
  const worker = {
    id: 'worker-id',
    title: 'Compiler worker',
    opened_by: opener.id,
  } as ConversationRuntime;
  // The chain-start mark L2-a gates on: set here so every existing test keeps
  // waking, and cleared first so a leaked mark cannot leak into this one.
  if (startedByOrigin === null) chainStartOrigin.take(worker.id);
  else chainStartOrigin.mark(worker.id, startedByOrigin);
  const wake = createWorkerChatWake({
    openConversations: () => (openerOpen ? [opener, worker] : [worker]),
    routeInternal,
    logDrop,
  });
  return { inbox, addTell, send, routeInternal, logDrop, opener, worker, wake };
}

afterEach(() => {
  for (const router of routers.splice(0)) router.dispose();
});

describe('worker chat turn-end wake', () => {
  it.each(['completed', 'failed'] as const)(
    'delivers a %s outcome as one internal tell when the opener is busy',
    (kind) => {
      const h = makeWake(true);
      const outcome: ForgeRequestOutcome =
        kind === 'completed'
          ? { kind, finalText: 'done' }
          : { kind, error: 'provider failed', finalText: '' };

      // void: no assertion reads this promise; the routing it drives is synchronous.
      void h.wake(h.worker.id, outcome);

      expect(h.addTell).toHaveBeenCalledOnce();
      expect(h.addTell).toHaveBeenCalledWith(
        expect.objectContaining({
          conversationId: h.opener.id,
          text: expect.stringContaining('Compiler worker'),
          internal: true,
          origin: { kind: 'worker-wake', workerId: h.worker.id },
        }),
      );
      const [tell] = h.inbox.takeUndelivered(h.opener.id);
      expect(tell?.text).toContain(h.worker.id);
      expect(tell?.text).toContain(kind);
      expect(tell?.text).toContain('message_chat view');
      expect(tell?.text.length).toBeLessThanOrEqual(300);
    },
  );

  it('starts one internal turn when the opener is idle', () => {
    const h = makeWake(false);

    // void: no assertion reads this promise; the routing it drives is synchronous.
    void h.wake(h.worker.id, { kind: 'completed', finalText: 'done' });

    expect(h.send).toHaveBeenCalledOnce();
    expect(h.send).toHaveBeenCalledWith(
      expect.objectContaining({
        text: expect.stringContaining('Compiler worker'),
        attachments: undefined,
        conversationId: h.opener.id,
        echoPrompt: false,
        internal: true,
        origin: { kind: 'worker-wake', workerId: h.worker.id },
      }),
    );
    expect(h.addTell).not.toHaveBeenCalled();
  });

  it.each(['cancelled', 'interrupted'] as const)('does not wake for %s', (kind) => {
    const h = makeWake(true);
    const outcome: ForgeRequestOutcome = { kind };

    // void: no assertion reads this promise; the routing it drives is synchronous.
    void h.wake(h.worker.id, outcome);

    expect(h.routeInternal).not.toHaveBeenCalled();
    expect(h.logDrop).not.toHaveBeenCalled();
  });

  it('logs once and drops the wake when its opener is closed', () => {
    const h = makeWake(false, false);

    // void: no assertion reads this promise; the routing it drives is synchronous.
    void h.wake(h.worker.id, { kind: 'completed', finalText: 'done' });

    expect(h.routeInternal).not.toHaveBeenCalled();
    expect(h.send).not.toHaveBeenCalled();
    expect(h.logDrop).toHaveBeenCalledOnce();
    expect(h.logDrop).toHaveBeenCalledWith(expect.stringContaining('opener opener-id'));
  });

  it('coalesces repeated busy wakes from one worker to the latest text', () => {
    const h = makeWake(true);

    // void: both wakes land synchronously; the coalescing is what the assertions read.
    void h.wake(h.worker.id, { kind: 'completed', finalText: 'first' });
    // Each wake stands for one chain settle, so each gets its own start mark;
    // the first wake read-and-cleared the one `makeWake` set.
    chainStartOrigin.mark(h.worker.id, true);
    // void: both wakes land synchronously; the coalescing is what the assertions read.
    void h.wake(h.worker.id, { kind: 'failed', error: 'second', finalText: '' });

    const tells = h.inbox.takeUndelivered(h.opener.id);
    expect(tells).toHaveLength(1);
    expect(tells[0]?.text).toContain('failed');
    expect(tells[0]?.origin).toEqual({ kind: 'worker-wake', workerId: h.worker.id });
  });

  it('does not wake the opener for a chain the owner typed into (L2-a)', () => {
    // The owner asked the worker a question directly: the chain carries no
    // origin, so its answer must not be restated in the opener.
    const h = makeWake(true, true, false);

    // void: no assertion reads this promise; the routing it drives is synchronous.
    void h.wake(h.worker.id, { kind: 'completed', finalText: 'done' });

    expect(h.routeInternal).not.toHaveBeenCalled();
    expect(h.logDrop).not.toHaveBeenCalled();
  });

  it('does not wake when the settle carries no chain-start mark (L2-a)', () => {
    const h = makeWake(true, true, null);

    // void: no assertion reads this promise; the routing it drives is synchronous.
    void h.wake(h.worker.id, { kind: 'completed', finalText: 'done' });

    expect(h.routeInternal).not.toHaveBeenCalled();
    expect(h.logDrop).not.toHaveBeenCalled();
  });

  it('reads and clears the chain-start mark once per settle (L2-a)', () => {
    const h = makeWake(true);

    // void: no assertion reads this promise; the routing it drives is synchronous.
    void h.wake(h.worker.id, { kind: 'completed', finalText: 'done' });
    expect(h.routeInternal).toHaveBeenCalledOnce();
    // The mark is gone after the first read, so a second settle without a new
    // chain start cannot wake the opener twice.
    expect(chainStartOrigin.take(h.worker.id)).toBeUndefined();

    // void: no assertion reads this promise; the routing it drives is synchronous.
    void h.wake(h.worker.id, { kind: 'failed', error: 'second', finalText: '' });
    expect(h.routeInternal).toHaveBeenCalledOnce();
  });
});
