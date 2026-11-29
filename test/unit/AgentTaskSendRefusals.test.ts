/**
 * Report §21.1 item 1: a job turn whose `message_chat` send was refused must
 * not be persisted as `ok`. The refusal is recorded where the tool sees it and
 * folded into the outcome the runner builds from the turn's final text, so a
 * final line of `RESULT: ok` cannot outrank it.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import {
  applySendRefusals,
  recordSendRefusalForJobTurn,
  takeSendRefusals,
} from '../../src/jobs/agentTaskSendRefusals';
import type { AgentTaskOutcome } from '../../src/jobs/agentTaskReport';
import { unattendedConversations } from '../../src/sidebar/unattendedConversations';

const okOutcome = (sentence = 'done'): AgentTaskOutcome => ({
  kind: 'ok',
  sentence,
  restart: false,
  finalText: `RESULT: ok - ${sentence}`,
});

beforeEach(() => {
  // Each test owns its marker, and taking clears the map.
  takeSendRefusals('conv-job-a');
  takeSendRefusals('conv-job-b');
  takeSendRefusals('conv-attended');
});

describe('a refused chat send inside a job turn', () => {
  it('is recorded only for a marked job conversation', () => {
    const marker = unattendedConversations.mark('conv-job-a', {
      jobId: 'weekly-bug-hunt',
      jobName: 'weekly bug hunt',
    });
    try {
      recordSendRefusalForJobTurn({
        conversationId: 'conv-job-a',
        recipient: 'Audit job',
        recipientId: 'chat-9',
        error: 'its engine is busy',
      });
      expect(takeSendRefusals('conv-job-a')).toHaveLength(1);
    } finally {
      marker.dispose();
    }
    // The same refusal from an attended chat is that chat's own problem.
    recordSendRefusalForJobTurn({
      conversationId: 'conv-attended',
      recipient: 'Audit job',
      recipientId: 'chat-9',
      error: 'its engine is busy',
    });
    expect(takeSendRefusals('conv-attended')).toEqual([]);
  });

  it('is attributed to the sending conversation, not to another job', () => {
    const a = unattendedConversations.mark('conv-job-a', { jobId: 'job-a', jobName: 'a' });
    const b = unattendedConversations.mark('conv-job-b', { jobId: 'job-b', jobName: 'b' });
    try {
      recordSendRefusalForJobTurn({
        conversationId: 'conv-job-b',
        recipient: 'B',
        recipientId: 'chat-b',
        error: 'busy',
      });
      expect(takeSendRefusals('conv-job-a')).toEqual([]);
      expect(takeSendRefusals('conv-job-b')).toHaveLength(1);
    } finally {
      a.dispose();
      b.dispose();
    }
  });

  it('is taken once, so the next run does not inherit it', () => {
    const marker = unattendedConversations.mark('conv-job-a', { jobId: 'job-a', jobName: 'a' });
    try {
      recordSendRefusalForJobTurn({
        conversationId: 'conv-job-a',
        recipient: 'A',
        recipientId: 'chat-a',
        error: 'busy',
      });
      expect(takeSendRefusals('conv-job-a')).toHaveLength(1);
      expect(takeSendRefusals('conv-job-a')).toEqual([]);
    } finally {
      marker.dispose();
    }
  });

  it('is kept until the run takes it, however long the turn ran', () => {
    const marker = unattendedConversations.mark('conv-job-a', { jobId: 'job-a', jobName: 'a' });
    try {
      recordSendRefusalForJobTurn({
        conversationId: 'conv-job-a',
        recipient: 'Audit job',
        recipientId: 'chat-123',
        error: 'busy',
      });
      // A job turn can run for hours; an age limit here would re-open the
      // silent ok this exists to prevent.
      expect(takeSendRefusals('conv-job-a')).toHaveLength(1);
    } finally {
      marker.dispose();
    }
  });

  it('evicts finished conversations ahead of an active run', () => {
    // The map bound exists so a conversation that never runs again cannot leak,
    // but a refusal belonging to a run that is still going must not be the one
    // dropped when the bound is passed.
    const ids = Array.from({ length: 34 }, (_unused, index) => `conv-overflow-${index}`);
    for (const id of ids) {
      const marker = unattendedConversations.mark(id, { jobId: 'job-o', jobName: 'o' });
      recordSendRefusalForJobTurn({
        conversationId: id,
        recipient: 'Old',
        recipientId: id,
        error: 'busy',
      });
      marker.dispose(); // that run has ended; its refusal was never taken
    }
    const active = unattendedConversations.mark('conv-overflow-active', {
      jobId: 'job-o',
      jobName: 'o',
    });
    try {
      recordSendRefusalForJobTurn({
        conversationId: 'conv-overflow-active',
        recipient: 'Active',
        recipientId: 'chat-active',
        error: 'busy',
      });
      expect(takeSendRefusals('conv-overflow-active')).toHaveLength(1);
    } finally {
      active.dispose();
      for (const id of ids) takeSendRefusals(id); // drain the map for the next test
    }
  });
});

describe('folding a refused send into the run outcome', () => {
  const refusal = [
    { recipient: 'Audit job', recipientId: 'chat-123', error: 'its engine is busy' },
  ];

  it('turns an ok run into a failure naming the recipient and its id', () => {
    const outcome = applySendRefusals(okOutcome(), refusal);
    expect(outcome.kind).toBe('failed');
    expect(outcome.sentence).toContain('Audit job');
    expect(outcome.sentence).toContain('chat-123');
    expect(outcome.sentence).toContain('its engine is busy');
  });

  it('keeps a run that already failed and appends the refusals', () => {
    const failed: AgentTaskOutcome = {
      kind: 'failed',
      sentence: 'the turn was cancelled',
      restart: false,
      finalText: '',
    };
    const outcome = applySendRefusals(failed, refusal);
    expect(outcome.kind).toBe('failed');
    expect(outcome.sentence).toContain('the turn was cancelled');
    expect(outcome.sentence).toContain('Audit job');
  });

  it('leaves the outcome untouched when nothing was refused', () => {
    const outcome = okOutcome();
    expect(applySendRefusals(outcome, [])).toBe(outcome);
  });
});
