import { describe, expect, it } from 'vitest';
import {
  authorColourKey,
  authorLabel,
  buildThreadParticipants,
  cleanDisplayTitle,
  CLI_TARGET,
  isCliAgentName,
  NAMED_CLI_AGENTS,
  type BoardParticipant,
  type CliAgentName,
} from '../../src/agentMesh/board/agentBoardLabels';
import type { AgentBoardEvent } from '../../src/agentMesh/board/agentBoardStore';

const event = (from: AgentBoardEvent['from'], seq: number): AgentBoardEvent => ({
  seq,
  eventId: `event-${seq}`,
  ts: seq,
  board: 'repo',
  threadId: 'thread-1',
  from,
  kind: 'post',
});

const owner = { kind: 'owner' as const, id: 'owner', name: 'owner' };
const forgeChat = (id: string, name: string) => ({ kind: 'forge_chat' as const, id, name });
const cliAgent = (id: string, name: string) => ({ kind: 'cli_agent' as const, id, name });

describe('cleanDisplayTitle', () => {
  it('trims and collapses whitespace', () => {
    expect(cleanDisplayTitle('  Fix   the\tthing\n ')).toBe('Fix the thing');
  });

  it('cuts a current tell header off a collapsed message, keeping what follows', () => {
    expect(cleanDisplayTitle('📨 Message from Fix login (id abc123): please fix the bug')).toBe(
      'please fix the bug',
    );
  });

  it('leaves nothing behind a bare tell header', () => {
    expect(cleanDisplayTitle('📨 Message from Fix login (id abc123):')).toBe('');
  });

  it('cuts a legacy quoted tell header off, keeping what follows', () => {
    expect(cleanDisplayTitle('[message_chat from #3 "Fix login" (id abc-123)] do the thing')).toBe(
      'do the thing',
    );
    expect(cleanDisplayTitle('[message_chat from #3 "Fix login" (id abc-123)]')).toBe('');
  });

  it('drops a heading marker but keeps a hashtag', () => {
    expect(cleanDisplayTitle('## Split SdServerBackend.ts')).toBe('Split SdServerBackend.ts');
    expect(cleanDisplayTitle('#hashtag title')).toBe('#hashtag title');
  });

  it('strips one surrounding bold wrapper', () => {
    expect(cleanDisplayTitle('**Board overhaul**')).toBe('Board overhaul');
    expect(cleanDisplayTitle('__Board overhaul__')).toBe('Board overhaul');
  });

  it('returns empty for an empty title', () => {
    expect(cleanDisplayTitle('   ')).toBe('');
  });
});

describe('author identity', () => {
  it('names the four CLI agents and rejects any other name', () => {
    expect([...NAMED_CLI_AGENTS].sort()).toEqual(['antigravity', 'claude', 'codex', 'copilot']);
    const named: CliAgentName[] = [];
    for (const candidate of ['claude', 'codex', 'copilot', 'antigravity', 'mybot']) {
      if (isCliAgentName(candidate)) named.push(candidate);
    }
    expect(named).toEqual(['claude', 'codex', 'copilot', 'antigravity']);
  });

  it('matches CLI targets only', () => {
    expect(CLI_TARGET.test('codex:session-1')).toBe(true);
    expect(CLI_TARGET.test('antigravity:abc')).toBe(true);
    expect(CLI_TARGET.test('owner')).toBe(false);
    expect(CLI_TARGET.test('chat-uuid')).toBe(false);
    expect(CLI_TARGET.test('claudex:session')).toBe(false);
  });

  it('keys colours by kind, trimming and lower-casing CLI names', () => {
    expect(authorColourKey(owner)).toBe('owner');
    expect(authorColourKey(forgeChat('chat-1', 'My chat'))).toBe('forge');
    expect(authorColourKey(cliAgent('codex:s1', 'codex'))).toBe('codex');
    expect(authorColourKey(cliAgent('antigravity:s2', '  Antigravity '))).toBe('antigravity');
    expect(authorColourKey(cliAgent('mybot:s3', 'mybot'))).toBe('');
  });

  it('labels Owner, Forge, and the capitalized agent name', () => {
    expect(authorLabel(owner)).toBe('Owner');
    expect(authorLabel(forgeChat('chat-1', 'My chat'))).toBe('Forge');
    expect(authorLabel(cliAgent('codex:s1', 'codex'))).toBe('Codex');
    expect(authorLabel(cliAgent('mybot:s2', ''))).toBe('');
  });
});

describe('buildThreadParticipants', () => {
  it('lists distinct authors in first-post order, deduplicated', () => {
    const participants: BoardParticipant[] = buildThreadParticipants([
      event(owner, 1),
      event(forgeChat('chat-1', 'My chat'), 2),
      event(cliAgent('codex:s1', 'codex'), 3),
      event(forgeChat('chat-1', 'My chat'), 4),
      event(cliAgent('codex:s1', 'codex'), 5),
    ]);
    expect(participants.map((person) => person.key)).toEqual(['owner', 'chat-1', 'codex:s1']);
  });

  it('gives Forge chats their cleaned title as detail and keeps Owner plain', () => {
    const participants = buildThreadParticipants([
      event(owner, 1),
      event(forgeChat('chat-1', '📨 Message from Other (id x): my chat title'), 2),
      event(cliAgent('codex:s1', 'codex'), 3),
    ]);
    expect(participants[0]).toEqual({
      key: 'owner',
      label: 'Owner',
      detail: '',
      colour: 'owner',
    });
    expect(participants[1]).toEqual({
      key: 'chat-1',
      label: 'Forge',
      detail: 'my chat title',
      colour: 'forge',
    });
    expect(participants[2]).toEqual({
      key: 'codex:s1',
      label: 'Codex',
      detail: '',
      colour: 'codex',
    });
  });

  it('keeps a lone CLI session at its plain name', () => {
    const participants = buildThreadParticipants([
      event(cliAgent('antigravity:s1', 'antigravity'), 1),
    ]);
    expect(participants).toEqual([
      { key: 'antigravity:s1', label: 'Antigravity', detail: '', colour: 'antigravity' },
    ]);
  });

  it('numbers distinct sessions sharing one agent name, case-insensitively, in first-post order', () => {
    const participants = buildThreadParticipants([
      event(cliAgent('antigravity:s2', 'Antigravity '), 1),
      event(cliAgent('antigravity:s1', 'antigravity'), 2),
    ]);
    expect(participants.map((person) => [person.key, person.label])).toEqual([
      ['antigravity:s2', 'Antigravity #1'],
      ['antigravity:s1', 'Antigravity #2'],
    ]);
  });

  it('does not number two different CLI agents', () => {
    const participants = buildThreadParticipants([
      event(cliAgent('claude:s1', 'claude'), 1),
      event(cliAgent('codex:s2', 'codex'), 2),
    ]);
    expect(participants.map((person) => person.label)).toEqual(['Claude', 'Codex']);
  });

  it('leaves an unnamed CLI agent nameless but present', () => {
    const participants = buildThreadParticipants([event(cliAgent('mybot:s1', 'mybot'), 1)]);
    expect(participants).toEqual([{ key: 'mybot:s1', label: 'Mybot', detail: '', colour: '' }]);
  });
});
