import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('vscode', () => ({
  commands: { executeCommand: vi.fn() },
  // The approval service reaches the logger through the host facade, and
  // the logger builds its output channel when the module is imported.
  window: {
    createOutputChannel: () => ({
      appendLine: () => undefined,
      clear: () => undefined,
      show: () => undefined,
      dispose: () => undefined,
    }),
  },
}));

import type { HostToWebview } from '../../src/sidebar/messageBridge';
import type { ConversationRuntime } from '../../src/sidebar/conversation/sessionTypes';
import {
  ToolApprovalPolicyDenied,
  type ApprovalGrantRecord,
} from '../../src/sidebar/approval/toolApprovalOutcome';
import { ToolApprovalService } from '../../src/sidebar/approval/ToolApprovalService';
import { chatClankerRecords } from '../../src/sidebar/chatClanker';
import { chatRules } from '../../src/approval/chatApprovalRules';
import { unattendedConversations } from '../../src/chat/unattendedConversations';

/** A chat record, the shape a chat's Clanker flag is stored on. */
function conversation(id: string, approval_rules?: string[]): ConversationRuntime {
  return {
    id,
    title: 'Test',
    createdAt: 1,
    updatedAt: 2,
    messages: [],
    ...(approval_rules ? { approval_rules } : {}),
  };
}

describe('ToolApprovalService', () => {
  afterEach(() => vi.useRealTimers());

  it('finds a queued card by conversation without returning another chat active card', () => {
    const service = new ToolApprovalService(
      () => undefined,
      () => ({}) as never,
    );
    void service.request('delete_file', 'active A', true, 'chat-A');
    void service.request('write_file', 'queued B', true, 'chat-B');

    expect(service.pendingForConversation('chat-B')).toMatchObject({
      toolName: 'write_file',
      detail: 'queued B',
      conversationId: 'chat-B',
    });
    expect(service.pendingForConversation('chat-C')).toBeUndefined();
    // Bug 5 (2026-12-21): the status view reports how long a chat has been
    // blocked on a card, so the event must carry the moment it was raised — for
    // the active card and for one queued behind another.
    expect(service.pendingForConversation('chat-A')?.raisedAt).toBeTypeOf('number');
    const raisedB = service.pendingForConversation('chat-B')?.raisedAt;
    expect(raisedB).toBeTypeOf('number');
    expect(raisedB ?? 0).toBeGreaterThan(Date.now() - 60_000);
  });

  it('keeps secret egress on the confirmation card', async () => {
    const posted: HostToWebview[] = [];
    const service = new ToolApprovalService(
      (message) => posted.push(message),
      () => ({}) as never,
    );
    const reason = 'this chat read a secret path (**/.env, from: read_file .env)';
    service.setClankerMode('conv', true);
    const pending = service.request(
      'web_fetch',
      'GET https://a.example/',
      true,
      'conv',
      undefined,
      {
        gateKind: 'taintGate',
        cardReason: reason,
        clankerStop: true,
      },
    );
    const request = posted.find((message) => message.type === 'confirmRequest');
    expect(request).toMatchObject({ type: 'confirmRequest', cardReason: reason });
    if (request?.type !== 'confirmRequest') throw new Error('confirmation was not posted');
    service.resolve(request.id, 'decline', 'webview');
    await expect(pending).resolves.toBe('declined');
  });

  it('answers dangerous calls unless the approval marks a protected stop', async () => {
    const posted: HostToWebview[] = [];
    const events: { answeredBy: string }[] = [];
    const service = new ToolApprovalService(
      (message) => posted.push(message),
      () => ({}) as never,
    );
    service.addSink({
      requested: () => undefined,
      resolved: () => undefined,
      autoApproved: (event) => events.push(event),
    });
    service.setClankerMode('conv', true);
    await expect(service.request('write_file', 'safe', false, 'conv')).resolves.toBe('approved');
    await expect(service.request('delete_file', 'recycle-bin move', false, 'conv')).resolves.toBe(
      'approved',
    );
    await expect(
      service.request('budget_test_tool', 'non-protected gate', true, 'conv'),
    ).resolves.toBe('approved');
    expect(events.at(-1)?.answeredBy).toBe('clanker');
    expect(posted.some((message) => message.type === 'confirmRequest')).toBe(false);

    const protectedStop = service.request('web_fetch', 'secret egress', true, 'conv', undefined, {
      clankerStop: true,
      gateKind: 'taintGate',
    });
    const request = posted.find((message) => message.type === 'confirmRequest');
    expect(request).toMatchObject({
      type: 'confirmRequest',
      toolName: 'web_fetch',
      isDangerous: true,
    });
    if (request?.type !== 'confirmRequest')
      throw new Error('protected confirmation was not posted');
    service.resolve(request.id, 'decline', 'webview');
    await expect(protectedStop).resolves.toBe('declined');

    await expect(
      service.request('delete_file', 'checkpointed permanent delete', true, 'conv'),
    ).resolves.toBe('approved');
  });

  it('denies a dangerous unattended action without prompting or changing clanker mode', async () => {
    const posted: HostToWebview[] = [];
    const service = new ToolApprovalService(
      (message) => posted.push(message),
      () => ({}) as never,
    );
    const marker = unattendedConversations.mark('job-conversation', {
      jobId: 'j1',
      jobName: 'Job',
    });
    try {
      service.setClankerMode('job-conversation', true);
      await expect(
        service.request('generate_image', 'generate', true, 'job-conversation'),
      ).rejects.toMatchObject({
        name: 'ToolApprovalPolicyDenied',
        message: expect.stringContaining('RESULT: failed'),
      });
      expect(posted.some((message) => message.type === 'confirmRequest')).toBe(false);
      expect(service.getClankerMode('job-conversation')).toBe(true);
      expect(new ToolApprovalPolicyDenied('x').message).toContain('policy');
    } finally {
      marker.dispose();
    }
  });

  it('tells an unattended bus turn to carry on rather than report a job RESULT', async () => {
    const service = new ToolApprovalService(
      () => undefined,
      () => ({}) as never,
    );
    const marker = unattendedConversations.mark('bus-conversation');
    try {
      const denied = service.request('shell', 'rm -rf build', true, 'bus-conversation');
      await expect(denied).rejects.toMatchObject({ name: 'ToolApprovalPolicyDenied' });
      const message = await denied.catch((err: Error) => err.message);
      expect(message).toContain('do not retry it');
      expect(message).not.toContain('RESULT');
    } finally {
      marker.dispose();
    }
  });

  it('drops card-only instructions from unattended flagged-exit refusals', async () => {
    const service = new ToolApprovalService(
      () => undefined,
      () => ({}) as never,
    );
    const marker = unattendedConversations.mark('flagged-exit-bus');
    const cardReason =
      'This chat has read outside content (a page, a search result or an MCP reply) and this call hands this message to a different chat. Approve it, or the agent will report the step as not done.';
    const alternative =
      'Ask the owner in your final reply, or do the step with a tool that does not leave the machine; the owner approves this card when they return.';
    try {
      const denied = service.request('message_chat', 'send', false, 'flagged-exit-bus', undefined, {
        gateKind: 'taintGate',
        policyAllowPath: 'approvals.unattended_bus.allow',
        policyApprovalKey: 'cross_chat',
        cardReason,
        alternative,
      });
      const message = await denied.catch((error: Error) => error.message);
      expect(message).toBe(
        'unattended: approval key denied by policy: "message_chat". Add cross_chat to approvals.unattended_bus.allow in ~/.forge/policy.yaml. This chat has read outside content (a page, a search result or an MCP reply) and this call hands this message to a different chat. Use this instead: Ask the owner in your final reply, or do the step with a tool that does not leave the machine. Nobody is present to approve it, so do not retry it. Continue with safe steps or report the step as not done.',
      );
    } finally {
      marker.dispose();
    }
  });

  it('keeps the unattended new-host fetch refusal wording', async () => {
    const service = new ToolApprovalService(
      () => undefined,
      () => ({}) as never,
    );
    const marker = unattendedConversations.mark('new-host-fetch-bus');
    try {
      const denied = service.request(
        'web_fetch',
        'GET https://example.com',
        false,
        'new-host-fetch-bus',
        undefined,
        {
          gateKind: 'ownerGate',
          policyAllowPath: 'approvals.unattended_bus.allow',
          policyApprovalKey: 'net:example.com',
          cardReason: 'new host for this chat: example.com',
        },
      );
      const message = await denied.catch((error: Error) => error.message);
      expect(message).toBe(
        'unattended: approval key denied by policy: "web_fetch". Add net:example.com to approvals.unattended_bus.allow in ~/.forge/policy.yaml. new host for this chat: example.com. Nobody is present to approve it, so do not retry it. Continue with safe steps or report the step as not done.',
      );
    } finally {
      marker.dispose();
    }
  });

  it('keeps the flagged-exit approval card wording in attended and Clanker chats', async () => {
    const cardReason =
      'This chat has read outside content (a page, a search result or an MCP reply) and this call hands this message to a different chat. Approve it, or the agent will report the step as not done.';
    for (const clanker of [false, true]) {
      const posted: HostToWebview[] = [];
      const service = new ToolApprovalService(
        (message) => posted.push(message),
        () => ({}) as never,
      );
      if (clanker) service.setClankerMode('flagged-exit-card', true);
      const pending = service.request(
        'message_chat',
        'send',
        false,
        'flagged-exit-card',
        undefined,
        {
          gateKind: 'taintGate',
          clankerStop: clanker,
          cardReason,
        },
      );
      const request = posted.find((message) => message.type === 'confirmRequest');
      if (request?.type !== 'confirmRequest') throw new Error('confirmation was not posted');
      expect(request.cardReason).toBe(cardReason);
      service.resolve(request.id, 'decline', 'webview');
      await expect(pending).resolves.toBe('declined');
    }
  });

  it('auto-approves only the non-dangerous call in the registered conversation', async () => {
    const posted: HostToWebview[] = [];
    const service = new ToolApprovalService(
      (message) => posted.push(message),
      () => ({}) as never,
    );
    const marker = unattendedConversations.mark('unattended-conversation');
    try {
      await expect(
        service.request('edit_file', 'config.yaml', false, 'unattended-conversation'),
      ).resolves.toBe('approved');
      await expect(
        service.request('delete_file', 'recycle-bin move', false, 'unattended-conversation'),
      ).resolves.toBe('approved');
      await expect(
        service.request('delete_file', 'permanent delete', true, 'unattended-conversation'),
      ).rejects.toMatchObject({ name: 'ToolApprovalPolicyDenied' });

      const attended = service.request('edit_file', 'config.yaml', false, 'attended-conversation');
      const request = posted.find(
        (message) =>
          message.type === 'confirmRequest' && message.conversationId === 'attended-conversation',
      );
      expect(request).toBeDefined();
      if (request?.type !== 'confirmRequest')
        throw new Error('attended confirmation was not posted');
      service.resolve(request.id, 'approve', 'webview');
      await expect(attended).resolves.toBe('approved');
    } finally {
      marker.dispose();
    }
  });

  it('announces a remotely set clanker mode to the webview, for that chat only', () => {
    const posted: HostToWebview[] = [];
    const service = new ToolApprovalService(
      (message) => posted.push(message),
      () => ({}) as never,
    );
    // The remote /clanker path calls setClankerMode, not toggleClankerMode, and a
    // repeat of the same value announces nothing: there is nothing for the tab to
    // see change. Arming a second chat is its own change, to its own tab.
    service.setClankerMode('chat-1', true);
    service.setClankerMode('chat-1', true);
    service.setClankerMode('chat-2', true);
    service.setClankerMode('chat-1', false);
    expect(posted.filter((message) => message.type === 'clankerChanged')).toEqual([
      { type: 'clankerChanged', enabled: true, conversationId: 'chat-1' },
      { type: 'clankerChanged', enabled: true, conversationId: 'chat-2' },
      { type: 'clankerChanged', enabled: false, conversationId: 'chat-1' },
    ]);
    expect(service.getClankerMode('chat-2')).toBe(true);
    expect(service.getClankerMode('chat-1')).toBe(false);
  });

  it('arms one chat and leaves the next tab in the same window gated', async () => {
    const posted: HostToWebview[] = [];
    const service = new ToolApprovalService(
      (message) => posted.push(message),
      () => ({}) as never,
    );
    service.setClankerMode('chat-1', true);
    await expect(service.request('write_file', 'one', false, 'chat-1')).resolves.toBe('approved');
    const gated = service.request('write_file', 'two', false, 'chat-2');
    const card = posted.find(
      (message) => message.type === 'confirmRequest' && message.conversationId === 'chat-2',
    );
    if (card?.type !== 'confirmRequest')
      throw new Error('a chat that did not arm Clanker was not gated');
    service.resolve(card.id, 'approve', 'webview');
    await expect(gated).resolves.toBe('approved');
  });

  it('writes the flag to the chat record, so a window reload keeps it armed', () => {
    const chats: Record<string, ConversationRuntime> = { 'chat-1': conversation('chat-1') };
    const records = () => chatClankerRecords((conversationId) => chats[conversationId]);
    const service = new ToolApprovalService(
      () => undefined,
      () => ({}) as never,
      undefined,
      () => undefined,
      records(),
    );
    service.setClankerMode('chat-1', true);
    expect(chats['chat-1']!.clanker).toBe(true);
    // A reload is a new queue reading the same records, so this is the reload: the
    // flag answers from the chat's record, with nothing in memory left to carry it.
    const reloaded = new ToolApprovalService(
      () => undefined,
      () => ({}) as never,
      undefined,
      () => undefined,
      records(),
    );
    expect(reloaded.getClankerMode('chat-1')).toBe(true);
    // A chat whose record has no flag is off: the mode never spreads to a tab that
    // did not arm it, and a record written before the flag existed starts ungated.
    expect(reloaded.getClankerMode('chat-2')).toBe(false);
  });

  it('turning Clanker off revokes nothing this chat was allowed to do', () => {
    const conv = conversation('chat-7', ['rdelete:D:/Downloads', 'cross_chat']);
    const service = new ToolApprovalService(
      () => undefined,
      () => ({}) as never,
      undefined,
      () => undefined,
      chatClankerRecords((conversationId) => (conversationId === conv.id ? conv : undefined)),
    );
    service.setClankerMode(conv.id, true);
    service.setClankerMode(conv.id, false);
    expect(conv.clanker).toBe(false);
    // An approval the owner made outlives the shortcut they also have: the keys stay.
    expect(chatRules(conv)).toEqual(['rdelete:D:/Downloads', 'cross_chat']);
  });

  it('tells the webview to drop a dialog a sink resolved', async () => {
    const posted: HostToWebview[] = [];
    const service = new ToolApprovalService(
      (message) => posted.push(message),
      () => ({}) as never,
    );
    const pending = service.request('edit_file', 'README.md', false, 'conv');
    const request = posted.find((message) => message.type === 'confirmRequest');
    if (request?.type !== 'confirmRequest') throw new Error('confirmation was not posted');
    // Stands in for a remote transport button: the webview never clicked.
    service.resolve(request.id, 'approve', 'webview');
    await expect(pending).resolves.toBe('approved');
    expect(posted).toContainEqual({ type: 'confirmResolved', id: request.id });
  });

  it('stores only the offer carried by the pending card and resolves it as allowChat', async () => {
    const posted: HostToWebview[] = [];
    const allow = vi.fn(() => []);
    const requested = vi.fn();
    const resolved = vi.fn();
    const service = new ToolApprovalService(
      (message) => posted.push(message),
      () => ({}) as never,
      undefined,
      undefined,
      undefined,
      allow,
    );
    service.addSink({ requested, resolved });
    const offer = { keys: ['cross_chat'], label: 'messages to other chats' };
    const pending = service.request('message_chat', 'send a note', false, 'chat-1', undefined, {
      allowForChat: offer,
    });
    const card = posted.find((message) => message.type === 'confirmRequest');
    if (card?.type !== 'confirmRequest') throw new Error('confirmation was not posted');
    expect(card.allowForChat).toEqual(offer);

    service.resolve(card.id, 'allowChat', 'webview');
    await expect(pending).resolves.toBe('approved');
    expect(allow).toHaveBeenCalledWith('chat-1', ['cross_chat']);
    expect(resolved).toHaveBeenCalledWith(
      expect.objectContaining({ decision: 'allowChat', approved: true, allowForChat: offer }),
    );
  });

  it('declines a forged allowChat decision when the pending card had no offer', async () => {
    const posted: HostToWebview[] = [];
    const service = new ToolApprovalService(
      (message) => posted.push(message),
      () => ({}) as never,
    );
    const pending = service.request('shell', 'git rebase main', true, 'chat-1');
    const card = posted.find((message) => message.type === 'confirmRequest');
    if (card?.type !== 'confirmRequest') throw new Error('confirmation was not posted');
    service.resolve(card.id, 'allowChat', 'webview');
    await expect(pending).resolves.toBe('declined');
  });

  it('queues approvals and cancels every approval for a conversation', async () => {
    const service = new ToolApprovalService(
      () => {},
      () => ({}) as never,
    );
    const first = service.request('write_file', 'one', false, 'conv');
    const second = service.request('write_file', 'two', false, 'conv');
    service.cancelConversation('conv');
    await expect(first).resolves.toBe('declined');
    await expect(second).resolves.toBe('declined');
  });

  it('reports approval lifecycle for queued items from enqueue to resolution', async () => {
    const lifecycle: string[] = [];
    const service = new ToolApprovalService(
      () => {},
      () => ({}) as never,
    );
    service.setApprovalLifecycle(
      (conversationId) => lifecycle.push(`start:${conversationId}`),
      (conversationId) => lifecycle.push(`end:${conversationId}`),
    );

    const first = service.request('write_file', 'one', false, 'conv-1');
    const second = service.request('write_file', 'two', false, 'conv-2');
    service.cancelConversation('conv-2');
    service.cancelConversation('conv-1');
    await expect(first).resolves.toBe('declined');
    await expect(second).resolves.toBe('declined');

    expect(lifecycle).toEqual(['start:conv-1', 'start:conv-2', 'end:conv-2', 'end:conv-1']);
  });

  it('supports a non-webview sink and dismisses every surface on first resolution', async () => {
    const requested = vi.fn();
    const resolved = vi.fn();
    const service = new ToolApprovalService(
      () => undefined,
      () => undefined,
    );
    service.addSink({ requested, resolved });
    const pending = service.request('write_file', 'src/a.ts', false, 'conv');
    expect(requested).toHaveBeenCalledOnce();
    const id = requested.mock.calls[0]?.[0].id as string;
    service.resolve(id, 'approve', 'webview');
    service.resolve(id, 'decline', 'webview');
    await expect(pending).resolves.toBe('approved');
    expect(resolved).toHaveBeenCalledOnce();
    expect(resolved).toHaveBeenCalledWith(
      expect.objectContaining({ id, approved: true, reason: 'resolved' }),
    );
  });

  it('waits indefinitely when no approval timeout is configured', async () => {
    vi.useFakeTimers();
    const posted: HostToWebview[] = [];
    const service = new ToolApprovalService(
      (message) => posted.push(message),
      () => ({}) as never,
      undefined,
      () => undefined,
    );
    const pending = service.request('write_file', 'src/file.ts', true, 'conv');
    let settled = false;
    void pending.then(() => {
      settled = true;
    });

    await vi.advanceTimersByTimeAsync(24 * 60 * 60_000);

    expect(settled).toBe(false);
    const request = posted.find((message) => message.type === 'confirmRequest');
    if (request?.type !== 'confirmRequest') throw new Error('confirmation was not posted');
    service.resolve(request.id, 'approve', 'webview');
    await expect(pending).resolves.toBe('approved');
  });

  it('times out an unanswered approval and emits the timeout resolution reason', async () => {
    vi.useFakeTimers();
    const resolved = vi.fn();
    const posted: HostToWebview[] = [];
    const service = new ToolApprovalService(
      (message) => posted.push(message),
      () => ({}) as never,
      undefined,
      () => 1,
    );
    service.addSink({ requested: vi.fn(), resolved });
    const baseline = vi.getTimerCount();
    const pending = service.request('delete_file', 'result/', true, 'conv');

    await vi.advanceTimersByTimeAsync(60_000);

    await expect(pending).resolves.toEqual({ kind: 'timeout', minutes: 1, detail: 'result/' });
    expect(resolved).toHaveBeenCalledWith(
      expect.objectContaining({ approved: false, reason: 'timeout', toolName: 'delete_file' }),
    );
    expect(posted.some((message) => message.type === 'confirmResolved')).toBe(true);
    expect(vi.getTimerCount()).toBe(baseline);
  });

  it('latches timeout for one conversation until its next turn', async () => {
    vi.useFakeTimers();
    const posted: HostToWebview[] = [];
    const service = new ToolApprovalService(
      (message) => posted.push(message),
      () => ({}) as never,
      undefined,
      () => 1,
    );
    const first = service.request('write_file', 'one', true, 'conv-1');
    await vi.advanceTimersByTimeAsync(60_000);
    await expect(first).resolves.toEqual({ kind: 'timeout', minutes: 1, detail: 'one' });

    await expect(service.request('write_file', 'two', true, 'conv-1')).resolves.toEqual({
      kind: 'timeout',
      minutes: 1,
      carried: true,
      detail: 'two',
    });
    expect(
      posted.filter(
        (message) => message.type === 'confirmRequest' && message.conversationId === 'conv-1',
      ),
    ).toHaveLength(1);
    const other = service.request('write_file', 'other chat', true, 'conv-2');
    expect(service.pending()?.conversationId).toBe('conv-2');
    service.beginTurn('conv-1');
    const nextTurn = service.request('write_file', 'next turn', true, 'conv-1');
    let nextTurnSettled = false;
    void nextTurn.then(() => {
      nextTurnSettled = true;
    });
    expect(nextTurnSettled).toBe(false);

    const active = posted.find(
      (message) => message.type === 'confirmRequest' && message.conversationId === 'conv-2',
    );
    if (active?.type !== 'confirmRequest') throw new Error('other conversation was not prompted');
    service.resolve(active.id, 'approve', 'webview');
    await expect(other).resolves.toBe('approved');
    const later = posted
      .filter((message) => message.type === 'confirmRequest' && message.conversationId === 'conv-1')
      .at(-1);
    if (later?.type !== 'confirmRequest') throw new Error('next turn was not prompted');
    service.resolve(later.id, 'approve', 'webview');
    await expect(nextTurn).resolves.toBe('approved');
  });

  /** An unanswered card records only its own carry key and chat; beginTurn clears it. */
  it('records carry state only for an unanswered card and clears it on beginTurn', async () => {
    vi.useFakeTimers();
    const posted: HostToWebview[] = [];
    const service = new ToolApprovalService(
      (message) => posted.push(message),
      () => ({}) as never,
      undefined,
      () => 1,
    );
    service.addSink({ requested: vi.fn(), resolved: vi.fn() });
    const activeCard = (conversationId: string) => {
      const card = posted
        .filter((message) => message.type === 'confirmRequest')
        .filter((message) => message.conversationId === conversationId)
        .at(-1);
      if (card?.type !== 'confirmRequest')
        throw new Error(`no card was posted for ${conversationId}`);
      return card;
    };

    const approved = service.request('write_file', 'approve me', true, 'answered-approve');
    service.resolve(activeCard('answered-approve').id, 'approve', 'webview');
    await expect(approved).resolves.toBe('approved');

    const declined = service.request('write_file', 'decline me', true, 'answered-decline');
    service.resolve(activeCard('answered-decline').id, 'decline', 'webview');
    await expect(declined).resolves.toBe('declined');

    const ignored = service.request('delete_file', 'result/', true, 'unanswered');
    await vi.advanceTimersByTimeAsync(60_000);
    await expect(ignored).resolves.toEqual({ kind: 'timeout', minutes: 1, detail: 'result/' });

    // Same key in the same turn returns carried immediately with its own detail.
    await expect(service.request('delete_file', 'other/', true, 'unanswered')).resolves.toEqual({
      kind: 'timeout',
      minutes: 1,
      carried: true,
      detail: 'other/',
    });

    // Next turn clears it so a new card is shown.
    service.beginTurn('unanswered');
    const nextTurn = service.request('delete_file', 'next/', true, 'unanswered');
    expect(service.pending()?.conversationId).toBe('unanswered');
    service.resolve(activeCard('unanswered').id, 'approve', 'webview');
    await expect(nextTurn).resolves.toBe('approved');
  });

  it('clears a conversation timeout latch when that conversation is disposed', async () => {
    vi.useFakeTimers();
    const service = new ToolApprovalService(
      () => undefined,
      () => ({}) as never,
      undefined,
      () => 1,
    );
    service.addSink({ requested: vi.fn(), resolved: vi.fn() });
    const first = service.request('write_file', 'first', true, 'conv');
    await vi.advanceTimersByTimeAsync(60_000);
    await expect(first).resolves.toEqual({ kind: 'timeout', minutes: 1, detail: 'first' });

    service.clearConversationState('conv');
    const next = service.request('write_file', 'after close', true, 'conv');
    expect(service.pending()?.detail).toBe('after close');
    const pending = service.pending();
    if (!pending) throw new Error('conversation disposal did not clear its timeout latch');
    service.resolve(pending.id, 'approve', 'webview');
    await expect(next).resolves.toBe('approved');
  });

  it('starts a queued approval timeout only when that card is shown', async () => {
    vi.useFakeTimers();
    let minutes = 30;
    const notices: HostToWebview[] = [];
    const service = new ToolApprovalService(
      (message) => {
        notices.push(message);
      },
      () => ({}) as never,
      undefined,
      () => minutes,
    );
    service.addSink({ requested: vi.fn(), resolved: vi.fn() });
    const active = service.request('write_file', 'active', true, 'first');
    minutes = 1;
    const queued = service.request('write_file', 'queued', true, 'second');
    expect(notices).toContainEqual({
      type: 'notice',
      conversationId: 'second',
      message:
        'Forge: write_file is waiting for owner approval behind 1 other card. Answer them in ' +
        'order and this turn continues; use Stop to cancel it.',
    });

    // The queued card has never been on screen: its owner has not been asked yet,
    // so three times its own timeout elapses and it is still waiting to be shown.
    // Before 0.17.171 it expired unseen here.
    await vi.advanceTimersByTimeAsync(180_000);
    let queuedSettled = false;
    void queued.then(() => {
      queuedSettled = true;
    });
    expect(queuedSettled).toBe(false);

    expect(service.pending()?.conversationId).toBe('first');
    const request = service.pending();
    if (!request) throw new Error('first approval was not active');
    service.resolve(request.id, 'approve', 'webview');
    await expect(active).resolves.toBe('approved');
    expect(service.pending()?.conversationId).toBe('second');

    // Only now does the second card's own clock apply.
    await vi.advanceTimersByTimeAsync(60_000);
    await expect(queued).resolves.toEqual({ kind: 'timeout', minutes: 1, detail: 'queued' });
    expect(notices).toContainEqual({
      type: 'notice',
      severity: 'warning',
      conversationId: 'second',
      message:
        'Forge: owner approval for write_file timed out after 1 min. That call was not run; ' +
        'the turn continues without it.',
    });
  });

  it('shows a fresh card for a different approval after one went unanswered', async () => {
    vi.useFakeTimers();
    const posted: HostToWebview[] = [];
    const service = new ToolApprovalService(
      (message) => posted.push(message),
      () => ({}) as never,
      undefined,
      () => 1,
    );
    const ignored = service.request('schedule_wake', 'wake', true, 'conv');
    await vi.advanceTimersByTimeAsync(60_000);
    await expect(ignored).resolves.toEqual({ kind: 'timeout', minutes: 1, detail: 'wake' });

    // The same approval again: no second card, the turn already lost that one.
    await expect(service.request('schedule_wake', 'wake again', true, 'conv')).resolves.toEqual({
      kind: 'timeout',
      minutes: 1,
      carried: true,
      detail: 'wake again',
    });

    // A DIFFERENT approval is a question nobody has been given a chance to answer.
    const next = service.request('manage_jobs', 'create', true, 'conv');
    let settled = false;
    void next.then(() => {
      settled = true;
    });
    expect(settled).toBe(false);
    const card = service.pending();
    if (!card) throw new Error('an unrelated approval was silenced by someone else’s timeout');
    expect(card.toolName).toBe('manage_jobs');
    service.resolve(card.id, 'approve', 'webview');
    await expect(next).resolves.toBe('approved');
  });

  it('reports the owner wait through the grant box, measured from when the card was shown', async () => {
    vi.useFakeTimers();
    const service = new ToolApprovalService(
      () => undefined,
      () => ({}) as never,
    );
    const grant: ApprovalGrantRecord = {};
    const pending = service.request('web_fetch', 'https://example.com', false, 'conv', undefined, {
      grant,
    });
    const card = service.pending();
    if (!card) throw new Error('approval card was not shown');
    await vi.advanceTimersByTimeAsync(5_000);
    service.resolve(card.id, 'approve', 'webview');
    await expect(pending).resolves.toBe('approved');
    expect(grant.waitedMs).toBe(5_000);
    // A call no card was shown for reports no wait at all.
    const unanswered: ApprovalGrantRecord = {};
    const declined = service.request('write_file', 'x', true, 'conv', undefined, {
      grant: unanswered,
    });
    const second = service.pending();
    if (!second) throw new Error('second approval card was not shown');
    service.resolve(second.id, 'decline', 'webview');
    await expect(declined).resolves.toBe('declined');
    expect(unanswered.waitedMs).toBeUndefined();
  });

  it('reads a changed timeout setting for each new approval', async () => {
    vi.useFakeTimers();
    let minutes: number | undefined = 1;
    const service = new ToolApprovalService(
      () => undefined,
      () => ({}) as never,
      undefined,
      () => minutes,
    );
    service.addSink({ requested: vi.fn(), resolved: vi.fn() });
    const first = service.request('write_file', 'first', true, 'conv');
    const firstRequest = service.pending();
    if (!firstRequest) throw new Error('first approval was not active');
    service.resolve(firstRequest.id, 'approve', 'webview');
    await expect(first).resolves.toBe('approved');

    minutes = 2;
    const second = service.request('write_file', 'second', true, 'conv');
    await vi.advanceTimersByTimeAsync(60_000);
    expect(service.pending()?.detail).toBe('second');
    await vi.advanceTimersByTimeAsync(60_000);
    await expect(second).resolves.toEqual({ kind: 'timeout', minutes: 2, detail: 'second' });
  });

  it('clears timers on answer, cancel, abort, cancelAll, and dispose', async () => {
    vi.useFakeTimers();
    const settle = async (kind: 'answer' | 'cancel' | 'abort' | 'all' | 'dispose') => {
      const service = new ToolApprovalService(
        () => undefined,
        () => ({}) as never,
        undefined,
        () => 1,
      );
      const controller = new AbortController();
      const pending = service.request(
        'write_file',
        kind,
        true,
        'conv',
        kind === 'abort' ? controller.signal : undefined,
      );
      const active = service.pending();
      if (!active) throw new Error(`${kind} approval was not active`);
      if (kind === 'answer') service.resolve(active.id, 'approve', 'webview');
      else if (kind === 'cancel') service.cancelConversation('conv');
      else if (kind === 'abort') controller.abort();
      else if (kind === 'all') service.cancelAll();
      else service.dispose();
      await expect(pending).resolves.toBe(kind === 'answer' ? 'approved' : 'declined');
      expect(vi.getTimerCount()).toBe(0);
    };

    for (const kind of ['answer', 'cancel', 'abort', 'all', 'dispose'] as const) {
      await settle(kind);
    }
  });
});
