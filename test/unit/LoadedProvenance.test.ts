import { describe, expect, it } from 'vitest';
import { stampLoadedProvenance } from '../../src/sidebar/conversation/loadedProvenance';
import type { ProvenanceStamp } from '../../src/sidebar/conversation/provenanceRepair';
import type { SidebarRuntime } from '../../src/sidebar/conversation/sessionSchema';

/** The smallest chat a runtime projection reads: id, title, and what the test adds. */
function chat(id: string, over: Record<string, unknown> = {}): Record<string, unknown> {
  return { id, title: `Lane: ${id}`, createdAt: 1, updatedAt: 2, messages: [], ...over };
}

function session(conversations: unknown[], history: unknown[]): SidebarRuntime {
  return {
    activeConversationId: 'tab',
    conversations,
    history,
  } as unknown as SidebarRuntime;
}

const stamp = (id: string, over: Partial<ProvenanceStamp> = {}): ProvenanceStamp => ({
  id,
  origin_agent: 'claude',
  title_source: 'prompt',
  ...over,
});

describe('stamping provenance into the chats already in memory', () => {
  it('gives an open chat the starter the repair found on its body', () => {
    const open = chat('chat-live');
    const sidebar = session([open], []);

    expect(stampLoadedProvenance(sidebar, [stamp('chat-live')])).toBe(1);

    // Without this the runtime, which never saw the field, writes the body back on the
    // next save and erases the stamp the repair just put on disk.
    expect(open['origin_agent']).toBe('claude');
    expect(open['title_source']).toBe('prompt');
  });

  it('reaches a history chat as well as an open one', () => {
    const closed = chat('chat-closed');
    const sidebar = session([], [closed]);

    expect(stampLoadedProvenance(sidebar, [stamp('chat-closed', { origin_agent: 'codex' })])).toBe(
      1,
    );
    expect(closed['origin_agent']).toBe('codex');
  });

  it('keeps a name source the chat already had, and never restamps a known starter', () => {
    const renamed = chat('chat-renamed', { title_source: 'user', origin_agent: 'claude' });
    const sidebar = session([renamed], []);

    expect(
      stampLoadedProvenance(sidebar, [stamp('chat-renamed', { title_source: 'prompt' })]),
    ).toBe(0);
    expect(renamed['title_source']).toBe('user');
    expect(stampLoadedProvenance(sidebar, [stamp('chat-absent')])).toBe(0);
  });
});
