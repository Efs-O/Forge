import { describe, expect, it } from 'vitest';
import { ExfilTaintStore, type UntrustedFlagConversation } from '../../src/tools/exfilTaint';
import { findConstructionSites } from '../support/sourceConstructionSites';

describe('ExfilTaintStore', () => {
  it('keeps state per instance and preserves the secret-read reason text', () => {
    const store = new ExfilTaintStore();
    const other = new ExfilTaintStore();
    store.markConversationReadSecret('chat-a', '**/.env', 'read_file .env');

    expect(store.secretReadCardReason('chat-a')).toBe(
      'this chat read a secret path (**/.env, from: read_file .env); approve sends this request anyway',
    );
    expect(other.hasConversationReadSecret('chat-a')).toBe(false);
    expect(store.hasConversationReadSecret('chat-b')).toBe(false);
  });

  it('rehydrates a persisted flag and derives a lost flag from tool rows', () => {
    const store = new ExfilTaintStore();
    const registry = {
      get: (name: string) => (name === 'web_fetch' ? { untrustedResult: true } : undefined),
    };
    const persisted = { id: 'persisted', messages: [], untrusted_since_ms: 20 };
    const recovered: UntrustedFlagConversation = {
      id: 'recovered',
      messages: [{ role: 'tool', name: 'web_fetch', content: 'page', createdAt: 12 }],
    };

    expect(store.hydrateConversation(persisted, registry)).toBe(20);
    expect(store.hydrateConversation(recovered, registry)).toBe(12);
    expect(recovered.untrusted_since_ms).toBe(12);
    expect(store.hasConversationReadUntrusted('persisted')).toBe(true);
    expect(store.hasConversationReadUntrusted('recovered')).toBe(true);
  });

  it('clears in-memory and persisted taint together, while eviction leaves the stamp', () => {
    const store = new ExfilTaintStore();
    const cleared: UntrustedFlagConversation = {
      id: 'cleared',
      messages: [],
      untrusted_since_ms: 9,
    };
    const evicted: UntrustedFlagConversation = {
      id: 'evicted',
      messages: [],
      untrusted_since_ms: 10,
    };
    store.markConversationReadSecret(cleared.id);
    store.markConversationReadUntrusted(cleared.id, 9);
    store.markConversationReadSecret(evicted.id);
    store.markConversationReadUntrusted(evicted.id, 10);

    store.clearConversation(cleared);
    store.evictConversation(evicted.id);

    expect(cleared.untrusted_since_ms).toBeUndefined();
    expect(store.conversationIsFlagged(cleared.id)).toBe(false);
    expect(store.conversationIsFlagged(evicted.id)).toBe(false);
    expect(evicted.untrusted_since_ms).toBe(10);
  });

  it('writes one earliest timestamp to both live state and the conversation', () => {
    const store = new ExfilTaintStore();
    const conversation: UntrustedFlagConversation = {
      id: 'chat-a',
      messages: [],
      untrusted_since_ms: 10,
    };

    store.markConversationReadUntrusted('chat-a', 20, conversation);

    expect(conversation.untrusted_since_ms).toBe(10);
    expect(store.hasConversationReadUntrusted('chat-a')).toBe(true);
  });

  it('creates exactly one production store in activate()', () => {
    const sites = findConstructionSites('ExfilTaintStore');
    expect(sites).toEqual(['src/extension.ts']);
  });
});
