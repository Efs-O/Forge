/**
 * Naming a chat from its first prompt that has text
 * (`appendUserPrompt` in `src/sidebar/transcriptMutations.ts`).
 *
 * The bug these pin: a Telegram picture sent without a caption arrived as an
 * empty-text first message, `deriveTitle('')` stamped the `Untitled chat`
 * placeholder with `title_source: 'prompt'`, and the old "first user message"
 * rule never ran again — chat 639bc642 stayed "Untitled chat" for 340 messages.
 * The chat is now named by the first prompt that carries text, while a chat
 * that already has a name (or a person's / job's provenance) is never touched.
 */

import { describe, expect, it } from 'vitest';
import type { AttachmentData } from '../../src/sidebar/messageBridge';
import type { ConversationRuntime } from '../../src/sidebar/conversation/sessionTypes';
import { appendUserPrompt } from '../../src/sidebar/transcriptMutations';

const IMAGE: AttachmentData = {
  name: 'screenshot.png',
  mediaType: 'image/png',
  data: 'aGVsbG8=',
};

function newChat(title_source?: ConversationRuntime['title_source']): ConversationRuntime {
  return {
    id: 'conv-1',
    title: 'Untitled chat',
    ...(title_source === undefined ? {} : { title_source }),
    createdAt: 1,
    updatedAt: 1,
    messages: [],
  };
}

describe('appendUserPrompt titling', () => {
  it('names the chat from the first prompt that has text (criterion 1)', () => {
    const conv = newChat();
    appendUserPrompt(conv, 'Fix the build');
    expect(conv.title).toBe('Fix the build');
    expect(conv.title_source).toBe('prompt');
  });

  it('records origin_agent for an agent-bus brief, named from the brief itself (criterion 1)', () => {
    const conv = newChat();
    appendUserPrompt(conv, '**claude says:**\nSplit SdServerBackend.ts into modules');
    expect(conv.title).toBe('Split SdServerBackend.ts into modules');
    expect(conv.title_source).toBe('prompt');
    expect(conv.origin_agent).toBe('claude');
  });

  it('leaves an empty first prompt (image attachment) unnamed and the next text prompt names it (criterion 2)', () => {
    const conv = newChat();
    appendUserPrompt(conv, '', [IMAGE]);
    expect(conv.title).toBe('Untitled chat');
    // title_source stays unset: `titleSourceOf` still infers `prompt` from the
    // placeholder, but nothing has been named yet.
    expect(conv.title_source).toBeUndefined();
    expect(conv.origin_agent).toBeUndefined();

    appendUserPrompt(conv, 'Are you sure its major');
    expect(conv.title).toBe('Are you sure its major');
    expect(conv.title_source).toBe('prompt');
  });

  it('leaves a whitespace-only first prompt unnamed too (criterion 2)', () => {
    const conv = newChat();
    appendUserPrompt(conv, '  \n\t  ', [IMAGE]);
    expect(conv.title).toBe('Untitled chat');
    expect(conv.title_source).toBeUndefined();
    appendUserPrompt(conv, 'Are you sure its major');
    expect(conv.title).toBe('Are you sure its major');
  });

  it('names the chat from a prompt that opens with blank lines (criterion 2a)', () => {
    const conv = newChat();
    appendUserPrompt(conv, '\n\nFix the build');
    expect(conv.title).toBe('Fix the build');
    expect(conv.title_source).toBe('prompt');
  });

  it('keeps a chat already named from its first prompt after a second prompt (criterion 3)', () => {
    const conv = newChat();
    appendUserPrompt(conv, 'Fix the build');
    appendUserPrompt(conv, 'A different second prompt');
    expect(conv.title).toBe('Fix the build');
    expect(conv.title_source).toBe('prompt');
  });

  it('never renames a chat with title_source user or auto, even while untitled (criterion 4)', () => {
    for (const title_source of ['user', 'auto'] as const) {
      const conv = newChat(title_source);
      appendUserPrompt(conv, 'Fix the build');
      expect(conv.title).toBe('Untitled chat');
      expect(conv.title_source).toBe(title_source);
    }
  });

  it('lets a prompt from another chat name an untitled chat (criterion 3)', () => {
    const conv = newChat();
    appendUserPrompt(conv, 'Peer brief body', undefined, { origin: { kind: 'chat' } });
    expect(conv.title).toBe('Peer brief body');
    expect(conv.title_source).toBe('prompt');
  });

  it('does not let internal or Forge-origin prompts name an untitled chat; the next owner prompt does (criterion 5)', () => {
    const cases: Array<{
      label: string;
      text: string;
      options?: Parameters<typeof appendUserPrompt>[3];
    }> = [
      { label: 'internal', text: 'Forge startup notice', options: { internal: true } },
      {
        label: 'worker-wake',
        text: 'Worker w1 woke',
        options: { origin: { kind: 'worker-wake', workerId: 'w1' } },
      },
      {
        label: 'background-exit',
        text: 'Job j1 exited',
        options: { origin: { kind: 'background-exit', jobId: 'j1' } },
      },
    ];
    for (const c of cases) {
      const conv = newChat();
      appendUserPrompt(conv, c.text, undefined, c.options);
      expect(conv.title, c.label).toBe('Untitled chat');
      expect(conv.title_source, c.label).toBeUndefined();
      appendUserPrompt(conv, 'Fix the build');
      expect(conv.title, c.label).toBe('Fix the build');
      expect(conv.title_source, c.label).toBe('prompt');
    }
  });

  it('names a legacy placeholder chat from the next prompt with text (criterion 6)', () => {
    const conv = { ...newChat('prompt'), title: 'New chat' };
    appendUserPrompt(conv, 'Fix the build');
    expect(conv.title).toBe('Fix the build');
    expect(conv.title_source).toBe('prompt');
  });
});
