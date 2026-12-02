import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { randomUUID } from 'crypto';
import { afterEach, describe, expect, it } from 'vitest';
import type * as vscode from 'vscode';
import { MemorySecrets } from '../support/memorySecrets';
import { dropRetiredChannelRows } from '../../src/remote/RemoteStoreSchemas';
import { openRemoteState, readRemoteState } from '../../src/remote/remoteStateFile';
import { RemoteAuditLog } from '../../src/remote/RemoteAuditLog';
import { RemoteRequestStore } from '../../src/remote/RemoteRequestStore';
import type { RemoteInboundEvent } from '../../src/remote/types';

/**
 * A state file an older build wrote still holds rows for the WhatsApp
 * transport that `fed7dafe` removed. Both stored files fail closed — one row
 * this build cannot name makes `parse` throw and the whole document is
 * unreadable — so those rows are dropped from the raw JSON before the schema
 * runs, and the enum stays strict.
 *
 * These tests are the CI gate for that: they are the only place `whatsapp`
 * still means "a row on disk" rather than "a channel live code knows".
 */

const tempDirs: string[] = [];

afterEach(async () => {
  for (const directory of tempDirs.splice(0)) {
    await fs.rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

async function tempDir(prefix: string): Promise<string> {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), `forge-retired-${prefix}-`));
  tempDirs.push(directory);
  return directory;
}

/** One row of every channel-carrying array, for `channel` in turn. */
function rowsFor(channel: 'telegram' | 'whatsapp') {
  const now = Date.now();
  return {
    request: {
      id: randomUUID(),
      dedupKey: `dedup-${channel}`,
      channel,
      chatId: `chat-${channel}`,
      providerMessageId: `pm-${channel}`,
      conversationId: `conv-${channel}`,
      text: `a prompt from ${channel}`,
      receivedAt: now,
      admittedAt: now,
      state: 'queued' as const,
      updatedAt: now,
    },
    sessionQuestion: {
      id: randomUUID(),
      requestId: randomUUID(),
      channel,
      chatId: `chat-${channel}`,
      expiresAt: now + 60_000,
    },
    outbox: {
      id: randomUUID(),
      requestId: randomUUID(),
      channel,
      chatId: `chat-${channel}`,
      text: `a reply to ${channel}`,
      state: 'pending' as const,
      attempts: 0,
      updatedAt: now,
    },
    binding: {
      channel,
      chatId: `chat-${channel}`,
      workspaceId: 'ws',
      conversationId: `conv-${channel}`,
    },
    selection: {
      channel,
      chatId: `chat-${channel}`,
      kind: 'models' as const,
      values: ['strata'],
      issuedAt: now,
      expiresAt: now + 60_000,
    },
    workspaceHandoff: {
      id: randomUUID(),
      channel,
      chatId: `chat-${channel}`,
      sourceWorkspaceId: 'ws-a',
      targetWorkspaceId: 'ws-b',
      targetAlias: 'b',
      state: 'pending' as const,
      createdAt: now,
      updatedAt: now,
      expiresAt: now + 60_000,
    },
  };
}

/** A v2 document holding one retired and one live row in every array that carries a channel. */
function stateFileWithBothChannels(live = rowsFor('telegram')) {
  const retired = rowsFor('whatsapp');
  return {
    version: 2 as const,
    requests: [retired.request, live.request],
    sessionQuestions: [retired.sessionQuestion, live.sessionQuestion],
    outbox: [retired.outbox, live.outbox],
    bindings: [retired.binding, live.binding],
    cursors: { 'telegram:update-offset': '4242' },
    controlReceipts: [{ dedupKey: 'ctl-1', state: 'completed' as const, updatedAt: Date.now() }],
    selections: [retired.selection, live.selection],
    workspaceHandoffs: [retired.workspaceHandoff, live.workspaceHandoff],
    contactPending: [],
    contacts: [],
    contactGroupLinks: [],
    contactThread: [],
    contactOutbound: [],
  };
}

describe('dropRetiredChannelRows', () => {
  it('removes the retired element from every array that carries a channel', () => {
    const live = rowsFor('telegram');
    const document = stateFileWithBothChannels(live);
    const dropped = dropRetiredChannelRows(structuredClone(document)) as ReturnType<
      typeof stateFileWithBothChannels
    >;
    const arrays = [
      'requests',
      'sessionQuestions',
      'outbox',
      'bindings',
      'selections',
      'workspaceHandoffs',
    ] as const;
    for (const key of arrays) {
      expect(dropped[key]).toHaveLength(1);
    }
    expect(dropped.requests).toEqual([live.request]);
    expect(dropped.sessionQuestions).toEqual([live.sessionQuestion]);
    expect(dropped.outbox).toEqual([live.outbox]);
    expect(dropped.bindings).toEqual([live.binding]);
    expect(dropped.selections).toEqual([live.selection]);
    expect(dropped.workspaceHandoffs).toEqual([live.workspaceHandoff]);
  });

  it('leaves the arrays that carry no channel, and the cursors, untouched', () => {
    const document = stateFileWithBothChannels();
    const dropped = dropRetiredChannelRows(structuredClone(document)) as ReturnType<
      typeof stateFileWithBothChannels
    >;
    expect(dropped.cursors).toEqual({ 'telegram:update-offset': '4242' });
    expect(dropped.controlReceipts).toEqual(document.controlReceipts);
    expect(dropped.version).toBe(2);
  });

  it('keeps an element that carries no channel and one that is not an object', () => {
    const raw = {
      requests: [{ channel: 'telegram' }, { noChannel: true }, 'a string', null, 7],
    };
    expect(dropRetiredChannelRows(structuredClone(raw))).toEqual(raw);
  });

  it('hands back the very object it was given when nothing matched', () => {
    const raw = { entries: [{ channel: 'telegram' }] };
    expect(dropRetiredChannelRows(raw)).toBe(raw);
  });

  it('passes a non-object through so the schema still reports it', () => {
    for (const raw of [null, 7, 'a string', [{ channel: 'whatsapp' }]]) {
      expect(dropRetiredChannelRows(raw)).toBe(raw);
    }
  });
});

describe('the v2 remote state file an older build wrote', () => {
  it('loads with the telegram rows intact and the whatsapp rows gone', async () => {
    const directory = await tempDir('state');
    const filePath = path.join(directory, 'remote-state-v2.json');
    const live = rowsFor('telegram');
    const document = stateFileWithBothChannels(live);
    await fs.writeFile(filePath, JSON.stringify(document), 'utf8');

    const state = await readRemoteState(filePath);
    expect(state).toBeDefined();
    expect(state!.requests).toEqual([live.request]);
    expect(state!.sessionQuestions).toEqual([live.sessionQuestion]);
    expect(state!.outbox).toEqual([live.outbox]);
    expect(state!.bindings).toEqual([live.binding]);
    expect(state!.selections).toEqual([live.selection]);
    expect(state!.workspaceHandoffs).toEqual([live.workspaceHandoff]);
    expect(state!.cursors).toEqual({ 'telegram:update-offset': '4242' });
  });

  it('writes the retired rows away on the next store write', async () => {
    const directory = await tempDir('store');
    const filePath = path.join(directory, 'remote-state-v2.json');
    await fs.writeFile(filePath, JSON.stringify(stateFileWithBothChannels()), 'utf8');

    const store = new RemoteRequestStore(filePath);
    await store.load();
    expect(store.bindingsForConversation('conv-whatsapp')).toEqual([]);
    expect(store.bindingsForConversation('conv-telegram')).toHaveLength(1);

    const raw = await fs.readFile(filePath, 'utf8');
    expect(raw).not.toContain('whatsapp');
    expect(raw).toContain('telegram');
  });

  it('migrates a v1 legacy file that holds a whatsapp request', async () => {
    const directory = await tempDir('legacy');
    const filePath = path.join(directory, 'remote-state-v2.json');
    const legacyPath = path.join(directory, 'remote-state.json');
    const retired = rowsFor('whatsapp');
    const live = rowsFor('telegram');
    await fs.writeFile(
      legacyPath,
      JSON.stringify({
        version: 1,
        requests: [retired.request, live.request],
        outbox: [retired.outbox, live.outbox],
        bindings: [retired.binding, live.binding],
        cursors: {},
      }),
      'utf8',
    );

    const state = await openRemoteState(filePath, legacyPath);
    expect(state.version).toBe(2);
    expect(state.requests).toEqual([live.request]);
    expect(state.outbox).toEqual([live.outbox]);
    expect(state.bindings).toEqual([live.binding]);

    const written = JSON.parse(await fs.readFile(filePath, 'utf8'));
    expect(JSON.stringify(written)).not.toContain('whatsapp');
  });
});

describe('the audit log an older build wrote', () => {
  const event = (channel: 'telegram' | 'whatsapp'): RemoteInboundEvent =>
    ({
      channel,
      kind: 'text',
      providerMessageId: 'm1',
      senderId: 'sender',
      chatId: 'chat',
      chatType: 'private',
      receivedAt: Date.now(),
      text: 'prompt',
    }) as RemoteInboundEvent;

  it('loads without the retired entry and never writes it back', async () => {
    const directory = await tempDir('audit');
    const filePath = path.join(directory, 'audit.json');
    await fs.writeFile(
      filePath,
      JSON.stringify({
        version: 1,
        entries: [
          {
            timestamp: 1_700_000_000_000,
            channel: 'whatsapp',
            action: 'request_accepted',
            senderHash: 'aaaaaaaaaaaa',
            chatHash: 'bbbbbbbbbbbb',
          },
          {
            timestamp: 1_700_000_000_001,
            channel: 'telegram',
            action: 'request_accepted',
            senderHash: 'aaaaaaaaaaaa',
            chatHash: 'bbbbbbbbbbbb',
          },
        ],
      }),
      'utf8',
    );

    const secrets = new MemorySecrets();
    const audit = new RemoteAuditLog(filePath, secrets as unknown as vscode.SecretStorage);
    await audit.record(event('telegram'), 'outbox_delivered');

    const after = JSON.parse(await fs.readFile(filePath, 'utf8')) as {
      entries: Array<{ channel: string; action: string }>;
    };
    expect(after.entries).toHaveLength(2);
    expect(after.entries[0]).toMatchObject({ channel: 'telegram', action: 'request_accepted' });
    expect(after.entries[1]).toMatchObject({ channel: 'telegram', action: 'outbox_delivered' });
    expect(JSON.stringify(after)).not.toContain('whatsapp');
  });
});
