import { describe, expect, it } from 'vitest';
import {
  conversationPersistedBaseSchema,
  type ConversationRuntime,
} from '../../src/sidebar/conversation/sessionTypes';
import {
  openConversationSignature,
  openConversationSignatureFields,
  openConversationUpdatedAtOnlyFields,
} from '../../src/sidebar/conversation/openConversationsPersistence';
import { createBridgePairing, rootProof } from '../../src/agentMesh/bridge/agentBridgeProtocol';

function marker() {
  const workspace = '11111111-1111-4111-8111-111111111111';
  const pair = createBridgePairing(workspace, '22222222-2222-4222-8222-222222222222');
  return {
    pair_id: pair.pair_id,
    node: rootProof(pair, 'desktop', 100),
    workspace_id: workspace,
    exchange_id: '33333333-3333-4333-8333-333333333333',
  };
}

function conversation(): ConversationRuntime {
  return {
    id: 'chat-1',
    title: 'Chat',
    createdAt: 1,
    updatedAt: 2,
    messages: [{ role: 'assistant', content: 'answer' }],
  };
}

describe('open conversation signature', () => {
  it('detects bridge custody changes in place without updatedAt changes', () => {
    const value = conversation();
    let signature = openConversationSignature(value);
    const changed = () => {
      const next = openConversationSignature(value);
      expect(next).not.toBe(signature);
      expect(value.updatedAt).toBe(2);
      signature = next;
    };
    value.bridgeMarker = marker();
    changed();
    value.bridgeMarker.exchange_id = '44444444-4444-4444-8444-444444444444';
    changed();
    value.bridgeSessionIds = ['first'];
    changed();
    value.bridgeSessionIds.push('second');
    changed();
    value.bridgeDeliveries = {
      '33333333-3333-4333-8333-333333333333': { digest: 'a'.repeat(64), status: 'pending' },
    };
    changed();
    value.bridgeDeliveries['33333333-3333-4333-8333-333333333333']!.status = 'represented';
    changed();
    delete value.bridgeMarker;
    changed();
    delete value.bridgeSessionIds;
    changed();
    delete value.bridgeDeliveries;
    changed();
  });
  it('detects hint-only edits to the last assistant even when a user message follows it', () => {
    const value = conversation();
    value.messages.push({ role: 'user', content: 'new request' });
    const original = openConversationSignature(value);
    value.messages[0]!.nextSuggestion = 'run tests';
    const hinted = openConversationSignature(value);
    expect(hinted).not.toBe(original);
    value.messages[0]!.nextSuggestion = 'commit it';
    expect(openConversationSignature(value)).not.toBe(hinted);
    delete value.messages[0]!.nextSuggestion;
    expect(openConversationSignature(value)).toBe(original);
    expect(value.updatedAt).toBe(2);
  });
  it('classifies every persisted conversation field', () => {
    const schemaFields = Object.keys(conversationPersistedBaseSchema.shape).sort();
    const signatureFields = openConversationSignatureFields();
    const updatedAtOnlyFields = openConversationUpdatedAtOnlyFields();
    const classified = [...signatureFields, ...updatedAtOnlyFields];

    expect(new Set(classified).size).toBe(classified.length);
    expect(classified.sort()).toEqual(schemaFields);
  });

  it('detects a pinned FORGE.md change, so the open chat is saved', () => {
    const value = conversation();
    const original = openConversationSignature(value);
    value.forgeInstructionsPin = { text: 'v1', windowStart: 0 };
    const pinned = openConversationSignature(value);
    expect(pinned).not.toBe(original);
    value.forgeInstructionsPin.announced = { text: 'v2', messageIndex: 0 };
    expect(openConversationSignature(value)).not.toBe(pinned);
  });

  it('detects in-place model, compaction, usage and last-message changes', () => {
    const value = conversation();
    const original = openConversationSignature(value);

    value.active_model = 'local-model';
    expect(openConversationSignature(value)).not.toBe(original);
    const withModel = openConversationSignature(value);

    value.compaction = { summary: 'summary', fromIndex: 1, generation: 1 };
    expect(openConversationSignature(value)).not.toBe(withModel);
    const withCompaction = openConversationSignature(value);
    value.compaction.memoryKeys = ['retained-key'];
    expect(openConversationSignature(value)).not.toBe(withCompaction);
    const withMemoryKeys = openConversationSignature(value);
    value.compaction.resumeNote = { generation: 2, usedTokens: 1_200, maxTokens: 8_192 };
    expect(openConversationSignature(value)).not.toBe(withMemoryKeys);
    const withResumeNote = openConversationSignature(value);

    value.last_input_tokens = 120;
    expect(openConversationSignature(value)).not.toBe(withResumeNote);
    const withUsage = openConversationSignature(value);

    value.messages[0] = { role: 'assistant', content: 'a longer answer' };
    expect(openConversationSignature(value)).not.toBe(withUsage);
    const withContent = openConversationSignature(value);

    value.messages[0] = {
      role: 'assistant',
      content: null,
      tool_calls: [{ id: 'call-1', type: 'function', function: { name: 'tool', arguments: '{}' } }],
    };
    expect(openConversationSignature(value)).not.toBe(withContent);
  });

  const mutations: ReadonlyArray<readonly [string, (value: ConversationRuntime) => void]> = [
    ['id', (value) => (value.id = 'chat-2')],
    ['title', (value) => (value.title = 'Renamed')],
    ['createdAt', (value) => (value.createdAt = 3)],
    ['updatedAt', (value) => (value.updatedAt = 3)],
    ['messages', (value) => (value.messages[0] = { role: 'assistant', content: 'changed' })],
    [
      'agentLinks',
      (value) => {
        value.agentLinks = {
          copilot: {
            kind: 'copilot',
            sessionId: 'session-1',
            cwd: 'workspace',
            title: 'Agent',
            linkedAt: 1,
            lastUsedAt: 2,
            origin: 'user-set',
          },
        };
      },
    ],
    [
      'agentSessions',
      (value) => {
        value.agentSessions = [
          {
            agent: 'copilot',
            sessionId: 'session-1',
            cwd: 'workspace',
            title: 'Agent',
            origin: 'user_set',
            createdAt: 1,
            lastUsedAt: 2,
          },
        ];
      },
    ],
    ['opened_by', (value) => (value.opened_by = 'opener-chat')],
    ['origin_channel', (value) => (value.origin_channel = 'telegram')],
    ['workFolder', (value) => (value.workFolder = 'worktree')],
    ['active_model', (value) => (value.active_model = 'local-model')],
    ['cli_sessions', (value) => (value.cli_sessions = { codex: 'session-1' })],
    [
      'compaction',
      (value) => (value.compaction = { summary: 'summary', fromIndex: 1, generation: 1 }),
    ],
    [
      'plan',
      (value) => (value.plan = { items: [{ text: 'step', status: 'pending' }], updatedAt: 3 }),
    ],
    ['coding_tips_pin', (value) => (value.codingTipsPin = { text: 'tips', windowStart: 0 })],
    ['display_diffs', (value) => (value.displayDiffs = [])],
    ['active_time_ms', (value) => (value.active_time_ms = 10)],
    ['active_started_at', (value) => (value.active_started_at = 10)],
    ['input_tokens', (value) => (value.input_tokens = 10)],
    ['output_tokens', (value) => (value.output_tokens = 10)],
    ['last_input_tokens', (value) => (value.last_input_tokens = 10)],
    ['last_output_tokens', (value) => (value.last_output_tokens = 10)],
    ['model_request_count', (value) => (value.model_request_count = 1)],
    ['tool_call_count', (value) => (value.tool_call_count = 1)],
    ['approval_rules', (value) => (value.approval_rules = ['cross_chat'])],
    ['clanker', (value) => (value.clanker = true)],
  ];

  it.each(mutations)('changes the signature when %s changes', (_field, mutate) => {
    const value = conversation();
    const original = openConversationSignature(value);

    mutate(value);

    expect(openConversationSignature(value)).not.toBe(original);
  });
});
