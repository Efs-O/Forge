/**
 * The elapsed-time note: one internal mid-turn tell per task, from whichever
 * timer is running — the model's own `set_checkin` estimate, or phase 1's
 * `elapsed_time_note.after_minutes` fallback. Fake clock throughout; the drain
 * is called the way `MidTurnTellDrain` calls a source.
 */

import { describe, expect, it, vi } from 'vitest';
import { ElapsedTimeNote } from '../../src/agent/elapsedTimeNote';
import { runCompactionWithPolicy } from '../../src/sidebar/compaction/compactionAttemptPolicy';
import type {
  CompactionDeps,
  CompactionOutcome,
} from '../../src/sidebar/compaction/CompactionService';
import type { ConversationRuntime } from '../../src/sidebar/conversation/sessionTypes';
import { ForgeConfigSchema } from '../../src/config/schema';

const MINUTE = 60_000;

/** A note source on a clock the test drives, with the setting under `after`. */
function harness(after: () => number | undefined) {
  let nowMs = 0;
  const note = new ElapsedTimeNote(after, () => nowMs);
  return {
    note,
    advance: (minutes: number) => {
      nowMs = minutes * MINUTE;
    },
    drain: (conversationId = 'c1') => note.source(conversationId),
    text: async (conversationId = 'c1') => {
      const drained = await note.source(conversationId);
      return drained.messages.length ? String(drained.messages[0].content) : undefined;
    },
  };
}

const off = () => undefined;
const after30 = () => 30;

describe('ElapsedTimeNote fallback (no check-in)', () => {
  it('never fires when the setting is absent, even after 10 hours', async () => {
    const h = harness(off);
    h.note.taskStarted('c1');
    h.advance(600);
    expect(await h.drain()).toEqual({ messages: [] });
  });

  it('fires once at the threshold, and never again for that task', async () => {
    const h = harness(after30);
    h.note.taskStarted('c1');
    h.advance(29 + 59 / 60);
    expect(await h.drain()).toEqual({ messages: [] });
    h.advance(30);
    const fired = await h.drain();
    expect(fired.messages).toHaveLength(1);
    h.advance(31);
    expect(await h.drain()).toEqual({ messages: [] });
    h.advance(300);
    expect(await h.drain()).toEqual({ messages: [] });
  });

  it('restarts the clock when a new task starts, so it can fire again', async () => {
    const h = harness(after30);
    h.note.taskStarted('c1');
    h.advance(30);
    expect((await h.drain()).messages).toHaveLength(1);
    h.note.taskStarted('c1');
    h.advance(59);
    expect(await h.drain()).toEqual({ messages: [] });
    h.advance(60);
    expect((await h.drain()).messages).toHaveLength(1);
  });

  it('keeps a separate clock per conversation', async () => {
    const h = harness(after30);
    h.note.taskStarted('c1');
    h.advance(20);
    h.note.taskStarted('c2');
    h.advance(30);
    expect((await h.drain('c1')).messages).toHaveLength(1);
    expect(await h.drain('c2')).toEqual({ messages: [] });
    h.advance(50);
    expect((await h.drain('c2')).messages).toHaveLength(1);
  });

  it('never fires for a conversation whose task never started', async () => {
    const h = harness(after30);
    h.advance(600);
    expect(await h.drain('c1')).toEqual({ messages: [] });
  });

  it('reads the setting live: turned on at 40 min, it fires at the next drain', async () => {
    let after: number | undefined = undefined;
    const h = harness(() => after);
    h.note.taskStarted('c1');
    h.advance(20);
    expect(await h.drain()).toEqual({ messages: [] });
    h.advance(40);
    expect(await h.drain()).toEqual({ messages: [] });
    after = 30;
    const fired = await h.drain();
    expect(fired.messages).toHaveLength(1);
    expect(String(fired.messages[0].content)).toContain('40 minutes');
  });

  it('is an internal mid-turn user message naming the real elapsed minutes', async () => {
    const h = harness(after30);
    h.note.taskStarted('c1');
    h.advance(45);
    const [message] = (await h.drain()).messages;
    expect(message.role).toBe('user');
    expect(message.internal).toBe(true);
    expect(message.midTurn).toBe(true);
    const text = String(message.content);
    expect(text).toContain('[Forge]');
    expect(text).toContain('45 minutes');
    expect(text).toContain('do not skip checks, tests or verification');
  });
});

describe('ElapsedTimeNote check-in (set by the model)', () => {
  it('fires once at the model estimate, naming its own stage', async () => {
    const h = harness(after30);
    h.note.taskStarted('c1');
    h.note.setCheckin('c1', 20, 'writing');
    h.advance(19 + 59 / 60);
    expect(await h.drain()).toEqual({ messages: [] });
    h.advance(20);
    const text = await h.text();
    expect(text).toContain('Check-in: 20 minutes ago');
    expect(text).toContain('writing the code or the report');
    expect(await h.drain()).toEqual({ messages: [] });
  });

  it('the fallback is a backstop: it fires at 30 with a pending check-in, which still fires at 60', async () => {
    const h = harness(after30);
    h.note.taskStarted('c1');
    h.note.setCheckin('c1', 60, 'testing');
    h.advance(30);
    const backstop = await h.text();
    expect(backstop).toContain('running for 30 minutes');
    expect(backstop).not.toContain('Check-in:');
    h.advance(60);
    const text = await h.text();
    expect(text).toContain('Check-in: 60 minutes ago');
    expect(text).toContain('running tests');
  });

  it('re-arming after a firing gives a second note one estimate later', async () => {
    const h = harness(after30);
    h.note.taskStarted('c1');
    h.note.setCheckin('c1', 20, 'writing');
    h.advance(20);
    expect((await h.drain()).messages).toHaveLength(1);
    h.note.setCheckin('c1', 15, 'done');
    // The fallback backstop fires at its own 30 even while a check-in runs.
    h.advance(30);
    expect(await h.text()).toContain('running for 30 minutes');
    h.advance(35);
    const text = await h.text();
    expect(text).toContain('Check-in: 15 minutes ago');
    expect(text).toContain('finished');
  });

  it('a re-set with no edit does not push a pending check-in later (criterion 1)', async () => {
    // after=240 keeps the fallback out of the window: only the check-in can fire.
    const h = harness(() => 240);
    h.note.taskStarted('c1');
    const first = h.note.setCheckin('c1', 25, 'writing');
    expect(first.dueAt).toBe(25 * MINUTE);
    h.advance(23);
    const second = h.note.setCheckin('c1', 25, 'writing');
    // The earlier due stands; the tool is told so it can say it.
    expect(second.dueAt).toBe(25 * MINUTE);
    expect(second.previousDueAt).toBe(25 * MINUTE);
    h.advance(25);
    const text = await h.text();
    expect(text).toContain('Check-in: 25 minutes ago');
  });

  it('a mutation since the set lets the re-slide replace the timer (criterion 1)', async () => {
    const h = harness(() => 240);
    h.note.taskStarted('c1');
    h.note.setCheckin('c1', 25, 'writing');
    h.advance(20);
    h.note.noteMutation('c1');
    h.advance(23);
    const second = h.note.setCheckin('c1', 25, 'writing');
    // Replaced as always: due at 23 + 25 = 48, no earlier due kept.
    expect(second.dueAt).toBe(48 * MINUTE);
    expect(second.previousDueAt).toBeUndefined();
    h.advance(25);
    expect(await h.drain()).toEqual({ messages: [] });
    h.advance(48);
    const text = await h.text();
    expect(text).toContain('Check-in: 25 minutes ago');
  });

  it('a slide adopts the new stage but keeps the original set time', async () => {
    const h = harness(() => 240);
    h.note.taskStarted('c1');
    h.note.setCheckin('c1', 25, 'writing');
    h.advance(10);
    h.note.setCheckin('c1', 25, 'testing');
    h.advance(25);
    const text = await h.text();
    // `setAt` stays at 0, so the note still says 25 minutes ago — with the stage
    // the model last named.
    expect(text).toContain('Check-in: 25 minutes ago');
    expect(text).toContain('running tests');
  });

  it('a re-set that moves the due earlier replaces the timer, no sentence', async () => {
    const h = harness(() => 240);
    h.note.taskStarted('c1');
    h.note.setCheckin('c1', 60, 'writing');
    h.advance(10);
    const second = h.note.setCheckin('c1', 20, 'testing');
    expect(second.dueAt).toBe(30 * MINUTE);
    expect(second.previousDueAt).toBeUndefined();
    h.advance(30);
    const text = await h.text();
    expect(text).toContain('Check-in: 20 minutes ago');
  });

  it('a compaction does not re-arm a check-in that already fired (criterion 3)', async () => {
    const h = harness(() => 240);
    h.note.taskStarted('c1');
    h.note.setCheckin('c1', 20, 'writing');
    h.advance(20);
    expect((await h.drain()).messages).toHaveLength(1);
    h.advance(25);
    h.note.compacted('c1');
    h.advance(45);
    expect(await h.drain()).toEqual({ messages: [] });
    h.advance(120);
    expect(await h.drain()).toEqual({ messages: [] });
  });

  it('a compaction does not move the fallback clock (criterion 3)', async () => {
    const h = harness(after30);
    h.note.taskStarted('c1');
    h.advance(20);
    h.note.compacted('c1');
    // The fallback counts from the task start: due at 30, compaction or not.
    h.advance(40);
    const text = await h.text();
    expect(text).toContain('running for 40 minutes');
    // And it fired once: a later compaction does not re-arm it.
    h.advance(50);
    h.note.compacted('c1');
    h.advance(200);
    expect(await h.drain()).toEqual({ messages: [] });
  });

  it('a new user-typed task clears the check-in, so the fallback applies again', async () => {
    const h = harness(after30);
    h.note.taskStarted('c1');
    h.note.setCheckin('c1', 60, 'writing');
    h.advance(40);
    h.note.taskStarted('c1');
    h.advance(70);
    const text = await h.text();
    expect(text).toContain('running for 30 minutes');
    expect(text).not.toContain('Check-in:');
  });

  it('with the block absent, a check-in never fires', async () => {
    const h = harness(off);
    h.note.taskStarted('c1');
    expect(h.note.setCheckin('c1', 10, 'writing').dueAt).toBe(10 * MINUTE);
    h.advance(600);
    expect(await h.drain()).toEqual({ messages: [] });
  });

  it('a check-in for an untracked conversation still gets a clock', async () => {
    const h = harness(after30);
    h.note.setCheckin('c9', 20, 'done');
    h.advance(20);
    const text = await h.text('c9');
    expect(text).toContain('Check-in: 20 minutes ago');
    expect(text).toContain('finished');
  });

  it('the check-in note is internal and mid-turn like the fallback', async () => {
    const h = harness(after30);
    h.note.taskStarted('c1');
    h.note.setCheckin('c1', 30, 'testing');
    h.advance(30);
    const [message] = (await h.drain()).messages;
    expect(message.role).toBe('user');
    expect(message.internal).toBe(true);
    expect(message.midTurn).toBe(true);
    expect(String(message.content)).toContain('call set_checkin again');
  });
});

describe('compaction grace and the fallback backstop (criteria 2 and 3)', () => {
  it('a compaction gives a pending check-in a 10-minute grace, not a full restart', async () => {
    // after=240 keeps the fallback out of the window.
    const h = harness(() => 240);
    h.note.taskStarted('c1');
    h.note.setCheckin('c1', 25, 'writing');
    h.advance(22);
    h.note.compacted('c1');
    // Due becomes max(25, 22+10) = 32 — not 22+25 = 47.
    h.advance(31);
    expect(await h.drain()).toEqual({ messages: [] });
    h.advance(32);
    expect((await h.drain()).messages).toHaveLength(1);
  });

  it('a compaction when the due is already inside the grace keeps it', async () => {
    const h = harness(() => 240);
    h.note.taskStarted('c1');
    h.note.setCheckin('c1', 25, 'writing');
    h.advance(5);
    h.note.compacted('c1');
    // max(25, 5+10) = 25: the grace never pulls a due later than it must.
    h.advance(24);
    expect(await h.drain()).toEqual({ messages: [] });
    h.advance(25);
    expect((await h.drain()).messages).toHaveLength(1);
  });

  it('the fallback fires at 60 from the task start even after a compaction at 55', async () => {
    const h = harness(() => 60);
    h.note.taskStarted('c1');
    h.note.setCheckin('c1', 20, 'writing');
    h.advance(20);
    h.note.noteMutation('c1');
    expect((await h.drain()).messages).toHaveLength(1);
    h.note.setCheckin('c1', 20, 'testing');
    h.advance(40);
    h.note.noteMutation('c1');
    expect((await h.drain()).messages).toHaveLength(1);
    h.note.setCheckin('c1', 20, 'done');
    // A compaction at 55 pushes the pending check-in to max(60, 65) = 65, but
    // the fallback counts from the task start: it is due at 60 and fires.
    h.advance(55);
    h.note.compacted('c1');
    h.advance(60);
    const text = await h.text();
    expect(text).toContain('running for 60 minutes');
    expect(text).not.toContain('Check-in:');
    // The pushed check-in still fires on its own later due.
    h.advance(65);
    const checkinText = await h.text();
    expect(checkinText).toContain('Check-in: 25 minutes ago');
    expect(checkinText).toContain('finished');
  });

  it('never two notes in one drain: the check-in goes, the fallback waits', async () => {
    const h = harness(after30);
    h.note.taskStarted('c1');
    h.note.setCheckin('c1', 25, 'writing');
    h.advance(30);
    // Both are due at 30 (check-in at 25, fallback at 30): only the check-in.
    const first = await h.text();
    expect(first).toContain('Check-in:');
    const second = await h.text();
    expect(second).toContain('running for 30 minutes');
    expect(second).not.toContain('Check-in:');
    expect(await h.drain()).toEqual({ messages: [] });
  });
});

describe('the compaction commit point', () => {
  const conv = { id: 'c1', messages: [] } as unknown as ConversationRuntime;
  const depsFor = (onCompacted: (conversationId: string) => void): CompactionDeps =>
    ({ getConversation: () => conv, onCompacted }) as unknown as CompactionDeps;
  const run = (deps: CompactionDeps, outcome: CompactionOutcome): Promise<CompactionOutcome> =>
    runCompactionWithPolicy(deps, 'c1', { auto: false }, async () => outcome);

  it('re-arms the clock when a compaction commits', async () => {
    const seen = vi.fn();
    expect(await run(depsFor(seen), 'compacted')).toBe('compacted');
    expect(seen).toHaveBeenCalledWith('c1');
  });

  it('does not call onCompacted for a skipped or failed compaction', async () => {
    for (const outcome of ['skipped', 'failed'] as const) {
      const seen = vi.fn();
      expect(await run(depsFor(seen), outcome)).toBe(outcome);
      expect(seen).not.toHaveBeenCalled();
    }
  });

  it('a hook that throws cannot turn a committed compaction into a failure', async () => {
    const deps = depsFor(() => {
      throw new Error('hook blew up');
    });
    expect(await run(deps, 'compacted')).toBe('compacted');
  });
});

describe('elapsed_time_note config schema', () => {
  const base = () => ({
    active_model: 'm',
    models: [{ name: 'm', provider: 'ollama', endpoint: 'http://127.0.0.1:11434' }],
  });
  const parse = (after: unknown) =>
    ForgeConfigSchema.safeParse({ ...base(), elapsed_time_note: { after_minutes: after } });

  it('rejects values outside 5-240 and non-integers', () => {
    for (const bad of [4, 241, 12.5, '30']) expect(parse(bad).success, `${bad}`).toBe(false);
  });

  it('accepts the bounds, and no block at all', () => {
    expect(parse(5).success).toBe(true);
    expect(parse(240).success).toBe(true);
    const absent = ForgeConfigSchema.safeParse(base());
    expect(absent.success).toBe(true);
    expect(absent.success && absent.data.elapsed_time_note).toBeUndefined();
  });
});
