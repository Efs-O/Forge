import * as fs from 'fs';
import * as path from 'path';
import { describe, expect, it } from 'vitest';
import { link, unlink } from '../../src/agentMesh/links/chatAgentLinks';
import {
  findSession,
  forgetSession,
  listSessions,
  MAX_CHAT_AGENT_SESSIONS,
  recordSession,
  type ChatAgentSession,
} from '../../src/agentMesh/links/chatAgentSessions';
import type { ConversationRuntime } from '../../src/sidebar/conversation/sessionTypes';

function conversation(id = 'chat-1'): ConversationRuntime {
  return { id, title: 'Chat', createdAt: 1, updatedAt: 1, messages: [] };
}

function uuid(n: number): string {
  return `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
}

function sessionEntry(overrides: Partial<ChatAgentSession> = {}): ChatAgentSession {
  return {
    agent: 'claude',
    sessionId: uuid(1),
    cwd: '/workspace',
    title: 'Initial title',
    origin: 'linked',
    createdAt: 100,
    lastUsedAt: 100,
    ...overrides,
  };
}

function sourceFiles(directory: string): string[] {
  return fs.readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const target = path.join(directory, entry.name);
    return entry.isDirectory()
      ? sourceFiles(target)
      : entry.isFile() && entry.name.endsWith('.ts')
        ? [target]
        : [];
  });
}

describe('chat agent sessions', () => {
  it('keeps agentSessions writes in the owner module', () => {
    const sourceRoot = path.resolve('src');
    const owner = path.resolve('src/agentMesh/links/chatAgentSessions.ts');
    const writes = /(?:\.agentSessions|\[['"]agentSessions['"]\])\s*=(?!=|>)/u;
    const deleteWrites = /delete\s+[^\s;]*\.agentSessions\b/u;
    const violations = sourceFiles(sourceRoot).filter((file) => {
      if (file === owner) return false;
      const content = fs.readFileSync(file, 'utf8');
      return writes.test(content) || deleteWrites.test(content);
    });
    expect(violations).toEqual([]);
  });

  it('persists agentSessions wherever agentLinks is persisted (ledger CI row)', () => {
    const persistenceFiles = [
      'src/sidebar/conversation/sessionAgentState.ts',
      'src/sidebar/conversation/openConversationsPersistence.ts',
      'src/sidebar/conversation/HistoryArchive.ts',
      'src/sidebar/conversation/ArchivedSessions.ts',
      'src/sidebar/conversation/sessionSchema.ts',
    ];
    for (const rel of persistenceFiles) {
      const content = fs.readFileSync(path.resolve(rel), 'utf8');
      expect(content, `${rel} must carry agentSessions alongside agentLinks`).toContain(
        'agentSessions',
      );
    }
    const openPersistence = fs.readFileSync(
      path.resolve('src/sidebar/conversation/openConversationsPersistence.ts'),
      'utf8',
    );
    expect(openPersistence).toMatch(/historySignature[\s\S]*agentSessions/u);
  });

  it('updates only lastUsedAt (and ideStore) on repeat record, keeping first title and origin', () => {
    const chat = conversation();
    recordSession(
      chat,
      sessionEntry({ title: 'First', origin: 'new_task', createdAt: 10, lastUsedAt: 10 }),
    );
    const updated = recordSession(
      chat,
      sessionEntry({
        title: 'Second',
        origin: 'existing_session',
        ideStore: true,
        createdAt: 50,
        lastUsedAt: 200,
      }),
    );
    expect(updated.title).toBe('First');
    expect(updated.origin).toBe('new_task');
    expect(updated.createdAt).toBe(10);
    expect(updated.lastUsedAt).toBe(200);
    expect(updated.ideStore).toBe(true);
    expect(listSessions(chat)).toHaveLength(1);
  });

  it('evicts oldest non-link entry past 200 and never evicts a current link', () => {
    const chat = conversation();
    const linkedId = uuid(999);
    link(chat, {
      kind: 'claude',
      sessionId: linkedId,
      cwd: '/workspace',
      title: 'Linked session',
      linkedAt: 1,
      lastUsedAt: 1,
      origin: 'forge-created',
    });
    for (let i = 1; i <= MAX_CHAT_AGENT_SESSIONS; i++) {
      recordSession(
        chat,
        sessionEntry({
          sessionId: uuid(i),
          createdAt: i + 10,
          lastUsedAt: i + 10,
        }),
      );
    }
    const sessions = listSessions(chat);
    expect(sessions).toHaveLength(MAX_CHAT_AGENT_SESSIONS);
    expect(findSession(chat, 'claude', linkedId)).toBeDefined();
    expect(findSession(chat, 'claude', uuid(1))).toBeUndefined();
    expect(findSession(chat, 'claude', uuid(2))).toBeDefined();
  });

  it('records replaced legacy links on takeover and supports record: false', () => {
    const chat = conversation();
    const firstId = uuid(1);
    const secondId = uuid(2);
    const thirdId = uuid(3);
    link(
      chat,
      {
        kind: 'claude',
        sessionId: firstId,
        cwd: '/workspace',
        title: 'Unconfirmed',
        linkedAt: 10,
        lastUsedAt: 10,
        origin: 'forge-created',
      },
      { record: false },
    );
    expect(findSession(chat, 'claude', firstId)).toBeUndefined();
    unlink(chat, 'claude');

    link(chat, {
      kind: 'claude',
      sessionId: secondId,
      cwd: '/workspace',
      title: 'Second',
      linkedAt: 20,
      lastUsedAt: 20,
      origin: 'forge-created',
    });
    link(chat, {
      kind: 'claude',
      sessionId: thirdId,
      cwd: '/workspace',
      title: 'Third',
      linkedAt: 30,
      lastUsedAt: 30,
      origin: 'first-inbound',
    });
    expect(findSession(chat, 'claude', secondId)).toBeDefined();
    expect(findSession(chat, 'claude', thirdId)?.origin).toBe('inbound');
  });

  it('forgets a session and deletes the field when empty', () => {
    const chat = conversation();
    recordSession(chat, sessionEntry({ sessionId: uuid(1) }));
    expect(forgetSession(chat, 'claude', uuid(2))).toBe(false);
    expect(forgetSession(chat, 'claude', uuid(1))).toBe(true);
    expect(chat.agentSessions).toBeUndefined();
  });
});
