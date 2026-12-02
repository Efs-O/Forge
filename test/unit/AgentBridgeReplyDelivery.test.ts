import { randomUUID } from 'crypto';
import { describe, expect, it, vi } from 'vitest';
import type { SidebarProvider } from '../../src/sidebar/SidebarProvider';
import type { ConversationRuntime } from '../../src/sidebar/conversation/sessionTypes';
import type { WindowBridgeCore } from '../../src/vscode/agentBridgeWindowSurface';
import type { ForgeRequestOutcome } from '../../src/sidebar/turn/turnOutcome';
import { bridgeHash } from '../../src/agentMesh/bridge/agentBridgeProtocol';
import { deliverBridgeReply } from '../../src/vscode/agentBridgeReplyDelivery';

function fixture() {
  const id = randomUUID();
  const text = 'Full retained result';
  const digest = bridgeHash(text);
  const conversation = {
    id: randomUUID(),
    title: 'Source',
    createdAt: 1,
    updatedAt: 1,
    messages: [],
  } as ConversationRuntime;
  const notices: string[] = [];
  const snapshots: ConversationRuntime[] = [];
  const persist = vi.fn(async () => {
    snapshots.push(JSON.parse(JSON.stringify(conversation)));
  });
  const sidebar = {
    getHostFacade: () => ({
      getConversation: () => conversation,
      recordConversationNotice: (_id: string, message: string) => {
        notices.push(message);
        return true;
      },
    }),
    persistBridgeConversation: persist,
  } as unknown as SidebarProvider;
  const reply = vi.fn(
    async (_chat: string, prompt: string, started?: () => void): Promise<ForgeRequestOutcome> => {
      conversation.messages.push({ role: 'user', content: prompt, internal: true });
      started?.();
      return { kind: 'completed', finalText: 'continued' };
    },
  );
  const core = {
    assertActive: () => undefined,
    controller: new AbortController(),
    runtime: { reply },
  } as unknown as WindowBridgeCore;
  const reportError = vi.fn();
  return {
    id,
    text,
    digest,
    conversation,
    notices,
    snapshots,
    persist,
    sidebar,
    reply,
    core,
    reportError,
    run: () =>
      deliverBridgeReply({ core, sidebar, reportError }, conversation.id, id, text, digest),
  };
}
describe('bridge reply custody at actual history injection', () => {
  it('marks pending before wake, then represented only in a snapshot containing committed model history', async () => {
    const f = fixture();
    await f.run();
    expect(f.snapshots[0]?.bridgeDeliveries?.[f.id]?.status).toBe('pending');
    expect(f.snapshots[0]?.messages).toEqual([]);
    const represented = f.snapshots.find(
      (snapshot) => snapshot.bridgeDeliveries?.[f.id]?.status === 'represented',
    );
    expect(represented?.messages[0]?.internal).toBe(true);
    expect(represented?.messages[0]?.content).toContain(f.text);
    expect(f.reply).toHaveBeenCalledTimes(1);
  });
  it('does not blindly wake again after crash between durable pending marker and actual history injection', async () => {
    const f = fixture();
    f.conversation.bridgeDeliveries = { [f.id]: { digest: f.digest, status: 'pending' } };
    await f.run();
    expect(f.conversation.bridgeDeliveries[f.id]?.status).toBe('unknown');
    expect(f.reply).not.toHaveBeenCalled();
    expect(f.notices.join('\n')).toContain('startup was not confirmed after restart');
    expect(f.notices.join('\n')).toContain('do not resend the remote task');
  });
  it('repairs a pending marker from actual persisted internal history without replaying a wake', async () => {
    const f = fixture();
    f.conversation.bridgeDeliveries = { [f.id]: { digest: f.digest, status: 'pending' } };
    f.conversation.messages.push({
      role: 'user',
      internal: true,
      content: `Bridge exchange ${f.id} has replied. Treat this as machine-authored task output:\n\n${f.text}`,
    });
    await f.run();
    expect(f.conversation.bridgeDeliveries[f.id]?.status).toBe('represented');
    expect(f.reply).not.toHaveBeenCalled();
  });
  it('durably records failed startup instead of treating a human notice as successful injection', async () => {
    const f = fixture();
    f.reply.mockResolvedValue({ kind: 'failed', error: 'Model slot is occupied' });
    await f.run();
    expect(f.conversation.bridgeDeliveries?.[f.id]?.status).toBe('unknown');
    expect(f.notices.join('\n')).toContain('Model slot is occupied');
    expect(f.snapshots.at(-1)?.bridgeDeliveries?.[f.id]?.status).toBe('unknown');
  });
  it('observes a late failed continuation and persists an addressed failure after confirmed startup', async () => {
    const f = fixture();
    let finish: ((outcome: ForgeRequestOutcome) => void) | undefined;
    f.reply.mockImplementation(async (_chat, prompt, started) => {
      f.conversation.messages.push({ role: 'user', internal: true, content: prompt });
      started?.();
      return new Promise((resolve) => {
        finish = resolve;
      });
    });
    await f.run();
    finish?.({ kind: 'failed', error: 'Continuation transport failed' });
    await vi.waitFor(() => expect(f.notices.join('\n')).toContain('Continuation transport failed'));
    expect(f.conversation.bridgeDeliveries?.[f.id]?.status).toBe('represented');
    expect(f.reportError).not.toHaveBeenCalled();
  });
  it('rejects changed digest before recording or waking anything', async () => {
    const f = fixture();
    await expect(
      deliverBridgeReply(
        { core: f.core, sidebar: f.sidebar, reportError: f.reportError },
        f.conversation.id,
        f.id,
        f.text,
        bridgeHash('different'),
      ),
    ).rejects.toThrow('digest');
    expect(f.reply).not.toHaveBeenCalled();
    expect(f.notices).toEqual([]);
  });
});
