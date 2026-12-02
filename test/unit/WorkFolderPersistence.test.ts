import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  HistoryArchive,
  HISTORY_ARCHIVE_FILE,
} from '../../src/sidebar/conversation/HistoryArchive';
import {
  persistedToRuntime,
  runtimeToPersisted,
} from '../../src/sidebar/conversation/sessionPersistence';
import { conversationPersistedSchema } from '../../src/sidebar/conversation/sessionSchema';
import type {
  ConversationRuntime,
  SidebarRuntime,
} from '../../src/sidebar/conversation/sessionTypes';

let directory = '';

function conversation(id: string, workFolder?: string): ConversationRuntime {
  return {
    id,
    title: id,
    createdAt: 1,
    updatedAt: 1,
    messages: [{ role: 'user', content: 'hello' }],
    ...(workFolder !== undefined ? { workFolder } : {}),
  };
}

function persisted(conversation: ConversationRuntime) {
  const session: SidebarRuntime = {
    activeConversationId: conversation.id,
    conversations: [conversation],
    history: [],
  };
  return runtimeToPersisted(session).conversations[0]!;
}

afterEach(() => {
  if (directory) fs.rmSync(directory, { recursive: true, force: true });
  directory = '';
});

describe('work-folder conversation persistence', () => {
  it('persists and loads workFolder, while old records load without the key', () => {
    const assigned = path.resolve('worktree');
    const saved = persisted(conversation('assigned', assigned));
    expect(saved.workFolder).toBe(assigned);
    expect(persistedToRuntime(conversationPersistedSchema.parse(saved)).workFolder).toBe(assigned);

    const oldRecord = persisted(conversation('old'));
    const loadedOld = persistedToRuntime(conversationPersistedSchema.parse(oldRecord));
    expect('workFolder' in loadedOld).toBe(false);
  });

  it('keeps workFolder through the history archive and restore load path', () => {
    directory = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-work-folder-archive-'));
    const archive = new HistoryArchive(path.join(directory, HISTORY_ARCHIVE_FILE));
    const assigned = path.resolve('archived-worktree');
    const record = conversation('archived', assigned);

    expect(archive.save([record], (item) => persisted(item))).toBe(true);
    const archived = archive.load();
    expect(archived?.[0]?.workFolder).toBe(assigned);
    expect(persistedToRuntime(conversationPersistedSchema.parse(archived![0]!)).workFolder).toBe(
      assigned,
    );
  });
});
