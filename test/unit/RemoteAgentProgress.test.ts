import { afterEach, describe, expect, it, vi } from 'vitest';
import { FakeRemoteChannel } from '../support/FakeRemoteChannel';
import type { RemoteChannel } from '../../src/remote/types';
import { CLOCK_INTERVAL_MS, RemoteAgentProgress } from '../../src/remote/RemoteAgentProgress';
import {
  formatElapsed,
  formatLastActivity,
  renderProgressFooter,
} from '../../src/remote/remoteProgressRender';
import { summarizeCliProgress } from '../../src/sidebar/turn/AgentProgress';

afterEach(() => {
  vi.useRealTimers();
});

function rig(editIntervalMs = 1_000, clockIntervalMs = CLOCK_INTERVAL_MS) {
  const channel = new FakeRemoteChannel();
  const armAfter = vi.fn();
  const progress = new RemoteAgentProgress({
    channel,
    signal: new AbortController().signal,
    canDeliver: () => true,
    maxMessageChars: 3_900,
    editIntervalMs,
    armAfter,
    clockIntervalMs,
  });
  progress.begin('c1', 'chat-a', 'message-1');
  return { channel, progress, armAfter };
}

describe('RemoteAgentProgress', () => {
  it('redacts raw CLI commands and file arguments from milestones', () => {
    expect(summarizeCliProgress('codex', '[codex: exec npm test -- --token secret]')).toBe(
      'codex: running a command…',
    );
    expect(summarizeCliProgress('claude', '[claude: Read C:\\private\\secret.txt]')).toBe(
      'claude: reading files…',
    );
    // agy names its shell tool `run_command`; a tool name Forge has not
    // measured falls through to the generic milestone, never to a leak.
    expect(summarizeCliProgress('antigravity', '[antigravity: run_command]')).toBe(
      'antigravity: running a command…',
    );
    expect(summarizeCliProgress('antigravity', '[antigravity: search_web]')).toBe(
      'antigravity: working…',
    );
  });

  it('streams words into the bubble with the status footer, coalesced', async () => {
    vi.useFakeTimers();
    const { channel, progress } = rig();

    progress.handle({ conversationId: 'c1', kind: 'commentary', text: 'I read the file. ' });
    progress.handle({ conversationId: 'c1', kind: 'commentary', text: 'Now I will update it.' });
    progress.handle({ conversationId: 'c1', kind: 'tool', toolName: 'read_file{"secret":1}' });

    await vi.advanceTimersByTimeAsync(999);
    expect(channel.edits).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(channel.edits).toEqual([
      {
        chatId: 'chat-a',
        messageId: 'message-1',
        text: 'I read the file. Now I will update it.\n\n⏳ Running read_file…\n<1 min · 1 tool call · active 1 s ago',
      },
    ]);
    expect(channel.stopButtons.has('message-1')).toBe(true);

    progress.handle({ conversationId: 'c1', kind: 'tool', toolName: 'read_file' });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(channel.edits).toHaveLength(2);
    expect(channel.edits.at(-1)?.text).toContain('2 tool calls');
  });

  it('gives a narration that did not stream a bubble of its own, once', async () => {
    vi.useFakeTimers();
    const { channel, progress } = rig();

    // X, then a different Y, then X again: the middle round changes the text,
    // so a guard that only compares against the immediately preceding
    // narration would show X twice. The seen-set must not.
    progress.handle({ conversationId: 'c1', kind: 'narration', text: 'Let me read the file.' });
    await vi.advanceTimersByTimeAsync(1_000);
    progress.handle({ conversationId: 'c1', kind: 'narration', text: 'Now let me update it.' });
    await vi.advanceTimersByTimeAsync(1_000);
    progress.handle({ conversationId: 'c1', kind: 'narration', text: 'Let me read the file.' });
    await vi.advanceTimersByTimeAsync(1_000);

    // The first fills the status-only bubble; the second is a new message, so
    // the phone is notified; the repeat is dropped.
    expect(channel.edits.at(-1)).toEqual({
      chatId: 'chat-a',
      messageId: 'message-1',
      text: 'Let me read the file.',
    });
    expect(channel.progress.map((p) => p.text.split('\n')[0])).toEqual(['Now let me update it.']);
    expect(channel.sent).toEqual([]);
  });

  it('sends a warning as its own message as well as latching it in the footer', async () => {
    vi.useFakeTimers();
    const { channel, progress } = rig();
    const warning = 'agent is repeating the same tool call — stopping to avoid a loop';

    progress.handle({ conversationId: 'c1', kind: 'notice', severity: 'warning', text: warning });
    await vi.advanceTimersByTimeAsync(1_000);

    // The message is the only half of this that reaches a phone.
    expect(channel.sent).toEqual([{ chatId: 'chat-a', text: `⚠ ${warning}` }]);
    // The status-only bubble above the warning goes; the footer, with its
    // standing copy of the warning, moves below it.
    expect(channel.deleted).toEqual([{ chatId: 'chat-a', messageId: 'message-1' }]);
    expect(channel.progress.at(-1)?.text).toContain(`⚠ ${warning}\n⏳ Working…\n`);
    const deleted = new Set(channel.deleted.map((d) => d.messageId));
    expect([...channel.stopButtons].filter((id) => !deleted.has(id))).toEqual(['1']);

    // The consecutive-duplicate guard still covers the send.
    progress.handle({ conversationId: 'c1', kind: 'notice', severity: 'warning', text: warning });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(channel.sent).toHaveLength(1);

    // An info notice is a milestone, not news: it stays an edit.
    progress.handle({
      conversationId: 'c1',
      kind: 'notice',
      severity: 'info',
      text: 'compacting the conversation',
    });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(channel.sent).toHaveLength(1);
    expect(channel.edits.at(-1)?.text).toContain('compacting the conversation');
  });

  it('shows a startup phase while the backend loads, then restores the default', async () => {
    vi.useFakeTimers();
    const { channel, progress } = rig();

    progress.handle({ conversationId: 'c1', kind: 'phase', text: 'Forge: loading the model…' });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(channel.edits).toEqual([
      {
        chatId: 'chat-a',
        messageId: 'message-1',
        text: '⏳ Forge: loading the model…\n<1 min · 0 tool calls · active 1 s ago',
      },
    ]);

    progress.handle({ conversationId: 'c1', kind: 'phase', text: undefined });
    progress.handle({ conversationId: 'c1', kind: 'commentary', text: 'On it.' });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(channel.edits.at(-1)).toEqual({
      chatId: 'chat-a',
      messageId: 'message-1',
      text: 'On it.\n\n⏳ Working…\n<1 min · 0 tool calls · active 1 s ago',
    });
  });

  it('ignores events without an active remote request and suppresses edits while locked', async () => {
    vi.useFakeTimers();
    const channel = new FakeRemoteChannel();
    let authenticated = false;
    const progress = new RemoteAgentProgress({
      channel,
      signal: new AbortController().signal,
      canDeliver: () => authenticated,
      maxMessageChars: 3_900,
      editIntervalMs: 100,
    });

    progress.handle({ conversationId: 'local', kind: 'commentary', text: 'local text' });
    progress.begin('remote', 'chat-a', 'message-1');
    progress.handle({ conversationId: 'remote', kind: 'phase', text: 'private update' });
    await vi.advanceTimersByTimeAsync(100);
    expect(channel.edits).toEqual([]);

    authenticated = true;
    progress.handle({ conversationId: 'remote', kind: 'status', text: 'Running tests…' });
    await vi.advanceTimersByTimeAsync(100);
    expect(channel.edits).toHaveLength(1);
    expect(channel.edits[0]?.text).toContain('private update');
    expect(channel.edits[0]?.text).not.toContain('local text');
  });

  it('cancels a pending update before writing the terminal state', async () => {
    vi.useFakeTimers();
    const { channel, progress } = rig();
    progress.handle({ conversationId: 'c1', kind: 'status', text: 'late update' });

    await progress.finish('c1', 'Forge: completed.');
    await vi.advanceTimersByTimeAsync(2_000);

    expect(channel.edits).toEqual([
      { chatId: 'chat-a', messageId: 'message-1', text: 'Forge: completed.' },
    ]);
    expect(channel.stopButtons.size).toBe(0);
  });

  it('latches warnings so a milestone does not overwrite them', async () => {
    vi.useFakeTimers();
    const { channel, progress } = rig();

    // The case that motivated this: the repeated-tool-call guard ends the
    // useful part of a turn, and used to say nothing at all remotely.
    progress.handle({
      conversationId: 'c1',
      kind: 'notice',
      severity: 'warning',
      text: 'Forge: agent is repeating the same tool call — stopping to avoid a loop.',
    });
    progress.handle({ conversationId: 'c1', kind: 'tool', toolName: 'read_file' });
    await vi.advanceTimersByTimeAsync(1_000);

    const text = channel.progress.at(-1)!.text;
    expect(text).toContain('⚠ Forge: agent is repeating the same tool call');
    expect(text).toContain('Running read_file…');
  });

  it('replaces the milestone with an info notice but does not latch it', async () => {
    vi.useFakeTimers();
    const { channel, progress } = rig();

    progress.handle({
      conversationId: 'c1',
      kind: 'notice',
      severity: 'info',
      text: 'Compacting conversation…',
    });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(channel.edits.at(-1)!.text).toContain('Compacting conversation…');

    progress.handle({ conversationId: 'c1', kind: 'tool', toolName: 'read_file' });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(channel.edits.at(-1)!.text).not.toContain('Compacting conversation…');
  });

  it('does not repeat a warning that fires on consecutive rounds', async () => {
    vi.useFakeTimers();
    const { channel, progress } = rig();

    for (let round = 0; round < 3; round += 1) {
      progress.handle({
        conversationId: 'c1',
        kind: 'notice',
        severity: 'warning',
        text: 'the same warning',
      });
    }
    await vi.advanceTimersByTimeAsync(1_000);
    const occurrences = channel.progress.at(-1)!.text.split('the same warning').length - 1;
    expect(occurrences).toBe(1);
    expect(channel.sent).toHaveLength(1);
  });

  it('arms deletion of a finished status-only bubble at the fixed queued-ack delay', async () => {
    vi.useFakeTimers();
    const { progress, armAfter } = rig();

    await progress.finish('c1', 'Forge: completed.');

    expect(armAfter).toHaveBeenCalledWith('chat-a', ['message-1'], 10);
  });

  it('keeps a finished bubble that carries the agent words, and arms nothing', async () => {
    vi.useFakeTimers();
    const { channel, progress, armAfter } = rig();
    progress.handle({ conversationId: 'c1', kind: 'narration', text: 'Done with the edit.' });
    await vi.advanceTimersByTimeAsync(1_000);

    await progress.finish('c1', 'Forge: completed.');

    expect(channel.edits.at(-1)).toEqual({
      chatId: 'chat-a',
      messageId: 'message-1',
      text: 'Done with the edit.',
    });
    expect(channel.stopButtons.size).toBe(0);
    expect(armAfter).not.toHaveBeenCalled();
  });

  it('finishes without arming deletion when no armAfter callback is wired', async () => {
    vi.useFakeTimers();
    const channel = new FakeRemoteChannel();
    const progress = new RemoteAgentProgress({
      channel,
      signal: new AbortController().signal,
      canDeliver: () => true,
      maxMessageChars: 3_900,
      editIntervalMs: 1_000,
    });
    progress.begin('c1', 'chat-a', 'message-1');

    await expect(progress.finish('c1', 'Forge: completed.')).resolves.toBeUndefined();
  });

  it('formats the elapsed time and activity age', () => {
    expect(formatElapsed(59_999)).toBe('<1 min');
    expect(formatElapsed(4 * 60_000)).toBe('4 min');
    expect(formatElapsed(65 * 60_000)).toBe('1 h 05 min');
    expect(formatLastActivity(59_999)).toBe('59 s');
    expect(formatLastActivity(4 * 60_000)).toBe('4 min');
  });

  it('silently edits the clock once per interval and keeps the status line on truncation', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    const { channel, progress } = rig(1_000);
    await vi.advanceTimersByTimeAsync(30_000);
    progress.handle({ conversationId: 'c1', kind: 'tool', toolName: 'run_build' });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(channel.edits).toHaveLength(1);

    // 61 s in: the clock ticks at 60 s and its refresh lands a second later.
    await vi.advanceTimersByTimeAsync(CLOCK_INTERVAL_MS - 31_000 + 1_000);
    expect(channel.edits.at(-1)).toEqual({
      chatId: 'chat-a',
      messageId: 'message-1',
      text: '⏳ Running run_build…\n1 min · 1 tool call · active 31 s ago',
    });
    expect(channel.sent).toEqual([]);

    const truncated = renderProgressFooter(
      {
        warnings: ['first warning '.repeat(10)],
        milestone: 'Running tool…',
        startedAt: 0,
        lastActivityAt: 0,
        toolCalls: 2,
      },
      90,
      60_000,
    );
    expect(truncated.length).toBeLessThanOrEqual(90);
    expect(truncated).toContain('1 min · 2 tool calls · active 1 min ago');
  });

  it('shows the current context percentage in plain text every time the footer is rendered', async () => {
    vi.useFakeTimers();
    let budget = { used: 31, max: 100 };
    const channel = new FakeRemoteChannel();
    const progress = new RemoteAgentProgress({
      channel,
      signal: new AbortController().signal,
      canDeliver: () => true,
      maxMessageChars: 3_900,
      editIntervalMs: 100,
      clockIntervalMs: 1_000,
      contextBudget: () => budget,
    });
    progress.begin('c1', 'chat-a', 'message-1');
    progress.handle({ conversationId: 'c1', kind: 'status', text: 'Working…' });
    await vi.advanceTimersByTimeAsync(100);
    expect(channel.edits.at(-1)?.text).toContain('Context 31%');
    budget = { used: 63, max: 100 };
    progress.handle({ conversationId: 'c1', kind: 'status', text: 'Still working…' });
    await vi.advanceTimersByTimeAsync(100);
    expect(channel.edits.at(-1)?.text).toContain('Context 63%');
    expect(channel.edits.at(-1)?.text).not.toMatch(/[\u25CB\u25D4\u25D1\u25D5\u25CF]/u);
    await progress.dispose();
  });

  it('counts every tool and treats reasoning as activity only', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    const { channel, progress } = rig(120_000);
    const events = [
      { conversationId: 'c1', kind: 'tool', toolName: 'read_file' },
      { conversationId: 'c1', kind: 'status', text: 'working' },
      { conversationId: 'c1', kind: 'phase', text: 'Thinking' },
      { conversationId: 'c1', kind: 'notice', severity: 'info', text: 'compacting' },
      { conversationId: 'c1', kind: 'reasoning' },
      { conversationId: 'c1', kind: 'tool', toolName: 'write_file' },
    ] as const;
    for (const event of events) {
      vi.setSystemTime(Date.now() + 1_000);
      progress.handle(event);
    }
    await vi.advanceTimersByTimeAsync(120_000);

    const bubble = channel.edits.at(-1)?.text ?? '';
    expect(bubble).toContain('2 tool calls');
    expect(bubble).toContain('active 2 min ago');
    expect(bubble).not.toContain('reasoning');
    expect(channel.sent).toEqual([]);
  });

  it('hides the working line for as long as the turn waits on the owner', async () => {
    vi.useFakeTimers();
    const { channel, progress } = rig();
    progress.handle({ conversationId: 'c1', kind: 'narration', text: 'Choosing now.' });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(channel.edits.at(-1)?.text).toContain('Working…');

    progress.suspendFooter('c1');
    await vi.advanceTimersByTimeAsync(1_000);
    // The footer is gone and nothing else is drawn, so the line cannot reappear
    // above the board the owner is being asked to answer.
    expect(channel.edits.at(-1)?.text).toBe('Choosing now.');
    expect(channel.progress).toEqual([]);
    // Stop still works from the bubble the board sits under.
    expect(channel.stopButtons.has('message-1')).toBe(true);
    expect(progress.conversationForBubble('chat-a', 'message-1')).toBe('c1');

    progress.resumeFooter('c1');
    await vi.advanceTimersByTimeAsync(1_000);
    // A fresh bubble at the bottom carries the working line again, with the
    // status it had before the wait.
    expect(channel.progress).toHaveLength(1);
    expect(channel.progress.at(-1)?.text).toContain('Working…');
    expect(channel.stopButtons.has('1')).toBe(true);
    expect(channel.edits.at(-1)?.text).toBe('Choosing now.');
  });

  it('does not reopen a working line after the turn has closed', async () => {
    vi.useFakeTimers();
    const { channel, progress } = rig();
    progress.handle({ conversationId: 'c1', kind: 'narration', text: 'Waiting on you.' });
    await vi.advanceTimersByTimeAsync(1_000);
    progress.suspendFooter('c1');
    await vi.advanceTimersByTimeAsync(1_000);

    await progress.finish('c1', undefined);
    // The answer lands after the turn is already gone — cancelled, or answered
    // from the sidebar. A late resume must not put a working line under a
    // finished turn, and must not delete anything the next turn owns.
    progress.resumeFooter('c1');
    progress.resumeFooter('c1');
    await vi.advanceTimersByTimeAsync(5_000);
    expect(channel.progress).toEqual([]);
    // Footer on, footer off for the wait, then the same words with the keyboard
    // taken off: close() still removes every button it kept during the wait.
    expect(channel.edits).toHaveLength(3);
    expect(channel.edits.at(-1)?.text).toBe('Waiting on you.');
    expect(channel.stopButtons.size).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('writes no outcome line and arms no delete when the answer is on screen', async () => {
    vi.useFakeTimers();
    const { channel, progress, armAfter } = rig();

    await progress.finish('c1', undefined);

    expect(channel.edits).toEqual([]);
    expect(armAfter).not.toHaveBeenCalled();
    // The working line goes at once instead of becoming a status that is
    // deleted ten seconds later — the second churn point the owner watched.
    expect(channel.deleted).toEqual([{ chatId: 'chat-a', messageId: 'message-1' }]);
  });

  it('leaves a newer turn of the same conversation out of an older finish', async () => {
    vi.useFakeTimers();
    const { channel, progress, armAfter } = rig();
    progress.handle({ conversationId: 'c1', kind: 'narration', text: 'One.' });
    await vi.advanceTimersByTimeAsync(1_000);
    // A mirrored sidebar prompt rides the turn's tail, and finish waits for that
    // tail. Hold its send, so a new turn for the same conversation really can
    // begin while the old finish is still running.
    const send = channel.send.bind(channel);
    let release: () => void = () => undefined;
    const held = new Promise<void>((resolve) => (release = resolve));
    channel.send = async (chatId, text, options) => {
      await held;
      return send(chatId, text, options);
    };
    expect(progress.mirrorPrompt('c1', 'do the next thing', async () => undefined)).toBe(true);
    const finishing = progress.finish('c1', 'Forge: cancelled.');
    progress.begin('c1', 'chat-a', 'message-9', 'remote');
    release();
    await finishing;

    // The old finish touched only its own message. The newer turn's bubble is
    // neither edited nor deleted nor armed for deletion by it.
    expect(channel.edits.map((e) => e.messageId)).not.toContain('message-9');
    expect(channel.deleted.map((d) => d.messageId)).not.toContain('message-9');
    expect(armAfter).not.toHaveBeenCalledWith(
      'chat-a',
      expect.arrayContaining(['message-9']),
      expect.any(Number),
    );
    // And the new turn is still live: its next refresh lands on its own bubble.
    progress.handle({ conversationId: 'c1', kind: 'status', text: 'Running tests…' });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(channel.edits.at(-1)?.messageId).toBe('message-9');
    await progress.dispose();
  });

  it('clears timers on finish, dispose and replacement, and does not start one without edits', async () => {
    vi.useFakeTimers();
    const { channel, progress } = rig(1_000, 1_000);
    await progress.finish('c1', 'Forge: completed.');
    await vi.advanceTimersByTimeAsync(5_000);
    expect(channel.edits).toHaveLength(1);

    progress.begin('c2', 'chat-a', 'message-2');
    progress.begin('c2', 'chat-a', 'message-3');
    await vi.advanceTimersByTimeAsync(2_000);
    // Only the replacement refreshes.
    expect(channel.edits.slice(1).map((e) => e.messageId)).toEqual(['message-3']);
    await progress.dispose();
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(channel.edits).toHaveLength(2);

    const noEditChannel: RemoteChannel = new FakeRemoteChannel();
    noEditChannel.editMessage = undefined;
    const noEditProgress = new RemoteAgentProgress({
      channel: noEditChannel,
      signal: new AbortController().signal,
      canDeliver: () => true,
      maxMessageChars: 3_900,
      editIntervalMs: 1_000,
      clockIntervalMs: 1_000,
    });
    noEditProgress.begin('c3', 'chat-a', 'message-4');
    expect(vi.getTimerCount()).toBe(0);
    await noEditProgress.dispose();
  });

  it('suppresses edits, sends, and enqueueIfLocked once the chat is no longer bound to the conversation', async () => {
    const channel = new FakeRemoteChannel('telegram');
    let bound = true;
    let locked = false;
    const enqueueIfLocked = vi.fn(async () => undefined);
    const progress = new RemoteAgentProgress(
      {
        channel,
        signal: new AbortController().signal,
        canDeliver: () => !locked,
        maxMessageChars: 3_900,
        editIntervalMs: 0,
        clockIntervalMs: CLOCK_INTERVAL_MS,
      },
      (chatId, conversationId) => bound && chatId === 'chat-a' && conversationId === 'c1',
    );
    progress.begin('c1', 'chat-a', 'm1', 'host');

    // Bound and locked: enqueueIfLocked fallback still runs.
    locked = true;
    expect(progress.mirrorPrompt('c1', 'locked prompt', enqueueIfLocked)).toBe(true);
    await vi.waitFor(() => expect(enqueueIfLocked).toHaveBeenCalledTimes(1));
    expect(enqueueIfLocked).toHaveBeenCalledWith('chat-a', 'locked prompt');

    // While bound and unlocked, verify the harness really emits edits at editIntervalMs: 0.
    locked = false;
    progress.handle({ conversationId: 'c1', kind: 'status', text: 'live step' });
    await vi.waitFor(() => expect(channel.edits.length).toBeGreaterThan(0));
    const editsBefore = channel.edits.length;

    // Rebound away from c1 (even while unlocked): no edit, no send, no enqueueIfLocked.
    bound = false;
    progress.handle({ conversationId: 'c1', kind: 'status', text: 'stale step' });
    progress.handle({ conversationId: 'c1', kind: 'notice', severity: 'warning', text: 'stale!' });
    expect(progress.mirrorPrompt('c1', 'stale prompt', enqueueIfLocked)).toBe(true);
    await progress.dispose();

    expect(channel.edits).toHaveLength(editsBefore);
    expect(channel.sent).toEqual([]);
    expect(enqueueIfLocked).toHaveBeenCalledTimes(1);
  });

  it('drops outbound send and enqueueIfLocked if the binding changes during async canDeliver', async () => {
    const channel = new FakeRemoteChannel('telegram');
    let bound = true;
    let resolveAuth!: (allowed: boolean) => void;
    let authStarted!: () => void;
    const authStartedPromise = new Promise<void>((resolve) => {
      authStarted = resolve;
    });
    const authGate = new Promise<boolean>((resolve) => {
      resolveAuth = resolve;
    });
    const enqueueIfLocked = vi.fn(async () => undefined);
    const progress = new RemoteAgentProgress(
      {
        channel,
        signal: new AbortController().signal,
        canDeliver: () => {
          authStarted();
          return authGate;
        },
        maxMessageChars: 3_900,
        editIntervalMs: 0,
        clockIntervalMs: CLOCK_INTERVAL_MS,
      },
      (chatId, conversationId) => bound && chatId === 'chat-a' && conversationId === 'c1',
    );
    progress.begin('c1', 'chat-a', 'm1', 'host');

    expect(progress.mirrorPrompt('c1', 'in-flight prompt', enqueueIfLocked)).toBe(true);
    await authStartedPromise;
    bound = false;
    resolveAuth(false);
    await progress.dispose();

    expect(channel.sent).toEqual([]);
    expect(channel.edits).toEqual([]);
    expect(enqueueIfLocked).not.toHaveBeenCalled();
  });
});
