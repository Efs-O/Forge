import { describe, expect, it } from 'vitest';
import {
  renderAskQueued,
  renderAskReplyMessage,
  renderAskStarted,
} from '../../src/agentMesh/links/askAgentResult';
import { BRIDGE_TARGET_TTL_MS } from '../../src/vscode/agentBridgeWindowSurface';
import type { AskAgentResult } from '../../src/agentMesh/links/askAgentResult';

function completed(agent: 'claude' | 'codex', live: boolean): AskAgentResult {
  return {
    agent,
    status: 'completed',
    finalText: 'finished',
    sessionTitle: 'Forge session',
    subject: 'Review',
    live,
  };
}

describe('renderAskReplyMessage', () => {
  it('renders the queued ask response exactly', () => {
    expect(renderAskQueued('codex', 'new-id', 'tail-id')).toBe(
      'Asked Codex (exchange new-id); it starts when exchange tail-id finishes. Its reply will arrive as a message in this chat; carry on with the rest of the task.',
    );
  });

  it('identifies a background Claude reply', () => {
    expect(renderAskReplyMessage('ex-1', completed('claude', false))).toBe(
      '**Claude replied** (ask_agent exchange ex-1: Review; a new background Claude session answered, not a session the owner has open)\n\nfinished',
    );
  });

  it('keeps the live Claude reply heading and checkpoint note', () => {
    expect(renderAskReplyMessage('ex-1', completed('claude', true))).toBe(
      '**Claude replied** (ask_agent exchange ex-1: Review)\n\nfinished\n\nEdits this live session makes after its reply are outside this ask’s checkpoint.',
    );
  });

  it('identifies a background Codex reply', () => {
    expect(renderAskReplyMessage('ex-2', completed('codex', false))).toBe(
      '**Codex replied** (ask_agent exchange ex-2: Review; a new background Codex session answered, not a session the owner has open)\n\nfinished',
    );
  });

  it('keeps the live Codex reply heading and checkpoint note', () => {
    expect(renderAskReplyMessage('ex-2', completed('codex', true))).toBe(
      '**Codex replied** (ask_agent exchange ex-2: Review)\n\nfinished\n\nEdits this live session makes after its reply are outside this ask’s checkpoint.',
    );
  });

  it('names the route on immediate ask start (AC11)', () => {
    const resuming = renderAskStarted('claude', 'ex-1', {
      sessionId: '00000000-0000-4000-8000-000000000001',
      title: 'My Claude',
    });
    expect(resuming.split('\n')[0]).toBe('resuming My Claude 00000000-0000-4000-8000-000000000001');
    const starting = renderAskStarted('codex', 'ex-2', { startingNew: true });
    expect(starting.split('\n')[0]).toBe('starting a new codex session (this chat had no link)');
    expect(BRIDGE_TARGET_TTL_MS).toBe(600_000);
  });

  // Bug 2: an unrecorded session fell back to the id for the title, so the
  // line printed `resuming <id> <id>` — the id must print once.
  it('prints the session id once when a resumed session has no distinct title', () => {
    const sessionId = '050ebb16-1111-4111-8111-111111111111';
    const unrecorded = renderAskStarted('antigravity', 'ex-3', { sessionId });
    expect(unrecorded.split('\n')[0]).toBe(`resuming ${sessionId}`);
    const titleEqualsId = renderAskStarted('antigravity', 'ex-4', { sessionId, title: sessionId });
    expect(titleEqualsId.split('\n')[0]).toBe(`resuming ${sessionId}`);
  });
});
