/**
 * The admission receipt a cross-window sender is given: one bounded answer about
 * whether the turn it just caused actually started, read strictly enough that a
 * peer on another Forge build cannot talk this window into claiming something
 * that window never said.
 *
 * The incident behind it (STRATAONE_FORGE_INCIDENT_FIX_PLAN Phase 2): a scheduled
 * job's peer send got `202`, the sender read "idle, so a turn starts there", and
 * the job paused on the strength of a turn that never began.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ADMISSION_WAIT_MS,
  admissionStatusSentence,
  createAdmissionReceiptWaiter,
  readPeerAcceptance,
  settleAdmissionFailure,
} from '../../src/agentMesh/bridge/agentAdmissionReceipt';

describe('the admission waiter', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('answers with the first receipt and ignores every later one', async () => {
    const waiter = createAdmissionReceiptWaiter();
    const waiting = waiter.waitFor(1_000);
    waiter.settle({ kind: 'admitted' });
    waiter.settle({ kind: 'refused', error: 'late failure' });
    waiter.settle({ kind: 'claimed' });

    expect(await waiting).toEqual({ kind: 'admitted' });
    // A turn that admits, fails mid-flight and is then claimed cannot rewrite an
    // answer that already went out — the sender read `admitted`, and that was
    // true at the moment the window answered.
    expect(await waiter.waitFor(1_000)).toEqual({ kind: 'admitted' });
    expect(vi.getTimerCount()).toBe(0);
  });

  it('resolves a wait that begins after the answer, without waiting at all', async () => {
    const waiter = createAdmissionReceiptWaiter();
    waiter.settle({ kind: 'claimed' });

    expect(await waiter.waitFor(1_000)).toEqual({ kind: 'claimed' });
    expect(vi.getTimerCount()).toBe(0);
  });

  it('says pending at the bound, and nothing before it', async () => {
    const waiter = createAdmissionReceiptWaiter();
    const waiting = waiter.waitFor(100);

    await vi.advanceTimersByTimeAsync(99);
    expect(vi.getTimerCount()).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(await waiting).toEqual({ kind: 'pending' });
    expect(vi.getTimerCount()).toBe(0);
  });

  it('waits the full eight seconds when the caller names no bound', async () => {
    const waiter = createAdmissionReceiptWaiter();
    const waiting = waiter.waitFor();

    await vi.advanceTimersByTimeAsync(ADMISSION_WAIT_MS - 1);
    expect(vi.getTimerCount()).toBe(1);
    await vi.waitFor(async () => {
      expect(await waiting).toEqual({ kind: 'pending' });
    });
    expect(ADMISSION_WAIT_MS).toBe(8_000);
  });

  it('gives up without answering on close, and leaves no timer behind', async () => {
    const waiter = createAdmissionReceiptWaiter();
    const waiting = waiter.waitFor(1_000);

    waiter.close();

    // The sender went away; the accepted work is untouched, and the question
    // this response was going to ask simply goes unanswered.
    expect(await waiting).toEqual({ kind: 'pending' });
    expect(vi.getTimerCount()).toBe(0);
    expect(await waiter.waitFor(1_000)).toEqual({ kind: 'pending' });
  });

  it('a settle after close cannot answer a closed wait', async () => {
    const waiter = createAdmissionReceiptWaiter();
    waiter.close();
    waiter.settle({ kind: 'admitted' });

    expect(await waiter.waitFor(1_000)).toEqual({ kind: 'pending' });
  });

  it('settles every terminal non-success that never admitted, and never a completion', () => {
    const receipts: unknown[] = [];
    const settle = (receipt: unknown): void => {
      receipts.push(receipt);
    };

    settleAdmissionFailure(settle, { kind: 'failed', error: 'Multi is serving another chat' });
    settleAdmissionFailure(settle, { kind: 'completed' });
    settleAdmissionFailure(settle, { kind: 'cancelled' });
    settleAdmissionFailure(settle, { kind: 'interrupted', error: 'a steer pre-empted it' });
    settleAdmissionFailure(undefined, { kind: 'failed', error: 'no waiter' });

    // A Stop that landed during backend start is a turn that never started: the
    // window knows it, so the sender is not left reading `pending` for eight
    // seconds and told a late start may still happen.
    expect(receipts).toEqual([
      { kind: 'refused', error: 'Multi is serving another chat' },
      { kind: 'refused', error: 'the turn was cancelled before it started' },
      { kind: 'refused', error: 'a steer pre-empted it' },
    ]);
  });

  it('a failed turn that gave no reason still says startup failed', () => {
    const receipts: { kind: string; error?: string }[] = [];

    settleAdmissionFailure((receipt) => receipts.push(receipt), { kind: 'failed' });

    expect(receipts[0]?.kind).toBe('refused');
    expect(receipts[0]?.error).toContain('failed');
  });
});

describe('the acceptance body a peer window answers with', () => {
  it('reads each receipt the protocol allows', () => {
    expect(readPeerAcceptance({ id: 'm1', admission: { kind: 'admitted' } })).toEqual({
      ok: true,
      id: 'm1',
      admission: { kind: 'admitted' },
    });
    expect(readPeerAcceptance({ id: 'm1', admission: { kind: 'claimed' } })).toEqual({
      ok: true,
      id: 'm1',
      admission: { kind: 'claimed' },
    });
    expect(
      readPeerAcceptance({
        id: 'm1',
        admission: { kind: 'refused', error: 'backend failed to start' },
      }),
    ).toEqual({
      ok: true,
      id: 'm1',
      admission: { kind: 'refused', error: 'backend failed to start' },
    });
    expect(readPeerAcceptance({ id: 'm1', admission: { kind: 'pending' } })).toEqual({
      ok: true,
      id: 'm1',
      admission: { kind: 'pending' },
    });
  });

  it('reads a 202 with no admission field as acceptance only, never as a started turn', () => {
    // An older Forge window: it took the message, and says nothing about a turn.
    expect(readPeerAcceptance({ id: 'm1', queued: 1 })).toEqual({ ok: true, id: 'm1' });
  });

  it('refuses a body that does not name the message it took', () => {
    expect(readPeerAcceptance({})).toEqual({ ok: false });
    expect(readPeerAcceptance({ id: '' })).toEqual({ ok: false });
    expect(readPeerAcceptance({ id: 42 })).toEqual({ ok: false });
  });

  it('refuses an admission field that is not one of the four answers', () => {
    expect(readPeerAcceptance({ id: 'm1', admission: 'admitted' })).toEqual({ ok: false });
    expect(readPeerAcceptance({ id: 'm1', admission: { kind: 'started' } })).toEqual({
      ok: false,
    });
    expect(readPeerAcceptance({ id: 'm1', admission: { kind: 'refused' } })).toEqual({
      ok: false,
    });
    expect(readPeerAcceptance({ id: 'm1', admission: { kind: 'refused', error: '' } })).toEqual({
      ok: false,
    });
    expect(readPeerAcceptance({ id: 'm1', admission: null })).toEqual({ ok: false });
  });

  it('refuses a receipt that contradicts itself or carries a field its answer has none of', () => {
    // `admitted` carries no error. A window that says both started and failed did
    // not answer cleanly, and this window cannot tell which half to believe.
    expect(
      readPeerAcceptance({ id: 'm1', admission: { kind: 'admitted', error: 'boom' } }),
    ).toEqual({ ok: false });
    expect(readPeerAcceptance({ id: 'm1', admission: { kind: 'claimed', error: 'boom' } })).toEqual(
      { ok: false },
    );
    expect(readPeerAcceptance({ id: 'm1', admission: { kind: 'pending', extra: 1 } })).toEqual({
      ok: false,
    });
    // An array with a matching shape is not an answer, and neither is a nested one.
    expect(readPeerAcceptance({ id: 'm1', admission: [{ kind: 'admitted' }] })).toEqual({
      ok: false,
    });
  });

  it('refuses blank, oversized and non-object bodies instead of quoting them', () => {
    expect(readPeerAcceptance({ id: '   ', admission: { kind: 'admitted' } })).toEqual({
      ok: false,
    });
    expect(readPeerAcceptance({ id: 'm1', admission: { kind: 'refused', error: '   ' } })).toEqual({
      ok: false,
    });
    expect(
      readPeerAcceptance({ id: 'm1', admission: { kind: 'refused', error: 'x'.repeat(1_001) } }),
    ).toEqual({ ok: false });
    expect(readPeerAcceptance({ id: 'm'.repeat(201) })).toEqual({ ok: false });
    expect(readPeerAcceptance([] as unknown as Record<string, unknown>)).toEqual({ ok: false });
  });

  it('trims what it accepts, and tolerates a newer peer adding an envelope field', () => {
    expect(
      readPeerAcceptance({ id: ' m1 ', admission: { kind: 'refused', error: '  no slot  ' } }),
    ).toEqual({ ok: true, id: 'm1', admission: { kind: 'refused', error: 'no slot' } });
    // A field this build predates, beside a real receipt: that window really did
    // accept the message, so calling the answer uncertain would forbid a resend
    // nobody needed and burn a counter on a shape this build simply has not seen.
    expect(
      readPeerAcceptance({ id: 'm1', admission: { kind: 'admitted' }, started_at: 17 }),
    ).toEqual({ ok: true, id: 'm1', admission: { kind: 'admitted' } });
  });
});

describe('the sentence a peer send answers with', () => {
  it('is exactly the wording the protocol specifies', () => {
    expect(admissionStatusSentence({ kind: 'admitted' })).toBe(
      'The target accepted the prompt and started its turn.',
    );
    expect(admissionStatusSentence({ kind: 'claimed' })).toBe(
      'The running target claimed the message.',
    );
    expect(
      admissionStatusSentence({ kind: 'refused', error: 'Multi is serving another chat' }),
    ).toBe(
      'Target startup failed: Multi is serving another chat. The message was accepted; do not resend automatically.',
    );
    expect(admissionStatusSentence({ kind: 'pending' })).toBe(
      'Target startup is not confirmed yet. Do not resend automatically; check with list or view.',
    );
    // Absent is the same answer a timeout gets: an older window proved it took
    // the message, and proved nothing about a turn.
    expect(admissionStatusSentence(undefined)).toBe(
      'Target startup is not confirmed yet. Do not resend automatically; check with list or view.',
    );
  });
});
