import { describe, expect, it } from 'vitest';
import { TELEGRAM_OWNER_COMMANDS } from '../../src/remote/telegramCommandMenu';
import { handledCommands, UNDOCUMENTED_ALIASES } from '../support/remoteCommandMap';
import {
  HELP_SECTIONS,
  HELP_TEXT,
  REMOTE_HELP_SECTIONS,
  decorateHelpLine,
  renderRemoteHelpMenu,
  renderRemoteHelpSection,
} from '../../src/remote/remoteHelpText';
import { boldLineLabel, markupTelegramLines, sendRichText } from '../../src/remote/telegramHtml';

describe('remote rich text', () => {
  it('escapes before decorating, so content can never become markup', () => {
    const rendered = markupTelegramLines('1. a<b>&c', (line) => `<b>${line}</b>`);
    expect(rendered).toBe('<b>1. a&lt;b&gt;&amp;c</b>');
  });

  it('bolds only the labels a report owns', () => {
    const labels = new Set(['Workspace', 'Model']);
    expect(boldLineLabel('Workspace: Forge (forge)', labels)).toBe(
      '<b>Workspace:</b> Forge (forge)',
    );
    // A line whose head is not a declared label stays plain, even though it
    // holds a colon: chat titles are full of them.
    expect(boldLineLabel('Chat: notes: part two', labels)).toBe('Chat: notes: part two');
  });

  it('gives help one paragraph per group and per note, with the subject bolded', () => {
    const rendered = markupTelegramLines(HELP_TEXT, decorateHelpLine);
    expect(HELP_TEXT).toContain(
      '/clanker on arms THIS chat only: deny-listed destructive shell commands, Forge guard files, and sending data out after reading a secret still stop — here or in the sidebar.',
    );
    expect(rendered.startsWith('<b>Forge commands:</b>')).toBe(true);
    expect(rendered).toContain('<b>Session:</b> /agents');
    expect(rendered).toContain('• <b>/stop</b> cancels');
    // Placeholders keep their angle brackets as text, or Telegram reads them
    // as an unknown tag and rejects the whole send.
    expect(rendered).toContain('/chat &lt;n-or-name&gt;');
    // No two lines of prose ever touch: every note is its own paragraph.
    for (const [index, line] of HELP_TEXT.split('\n').entries()) {
      if (!line.startsWith('•')) continue;
      expect(HELP_TEXT.split('\n')[index - 1]).toBe('');
    }
  });

  it('keeps each help section sorted, so a new command lands somewhere findable', () => {
    const sectionRe = /^([A-Za-z]+): (.+)$/u;
    for (const line of HELP_TEXT.split('\n')) {
      const match = sectionRe.exec(line);
      if (!match) continue;
      const [, label, body] = match;
      if (!HELP_SECTIONS.has(label)) continue;
      const commands = body
        .split(' · ')
        .map((entry) => entry.split(' ')[0])
        .map((entry) => entry.toLowerCase());
      expect(commands, `section "${label}" is not sorted`).toEqual([...commands].sort());
    }
  });

  it('renders the Telegram section menu and keeps every section within the Bot API limit', () => {
    const menu = renderRemoteHelpMenu();
    expect(menu.html).toContain('<b>Forge commands</b>');
    expect(menu.html).toContain('Tap a section for its commands.');
    expect(menu.html).toContain('<code>/status</code>');
    expect(menu.html).toContain('<code>/chats</code>');
    expect(menu.html).toContain('<code>/model</code>');
    expect(menu.html).toContain('<code>/stop</code>');
    expect(menu.buttons.flat().map((button) => button.callbackData)).toContain('h:s:session');
    expect(menu.buttons.at(-1)?.[0]?.callbackData).toBe('h:x');
    expect([...menu.html].length).toBeLessThan(4096);
    for (const section of REMOTE_HELP_SECTIONS) {
      const messages = renderRemoteHelpSection(section.key);
      expect(messages, section.key).toBeDefined();
      for (const message of messages ?? []) expect([...message].length).toBeLessThan(4096);
    }
    expect(renderRemoteHelpSection('missing')).toBeUndefined();
  });

  it('falls back to the plain build on a transport that does not parse HTML', async () => {
    const plain: string[] = [];
    await sendRichText(
      { send: async (_chatId, text) => void plain.push(text) },
      'chat',
      'Model: a<b>',
      (line) => `<b>${line}</b>`,
    );
    expect(plain).toEqual(['Model: a<b>']);
  });
});

/**
 * The command map lives in three places that cannot see each other: the
 * handlers, `/help`, and Telegram's native menu. Two of them had already
 * drifted — `/mirror` was implemented and documented but absent from the menu,
 * so it never appeared to anyone browsing the bot. Reading the handlers back
 * is what makes the next omission fail here instead of on a phone.
 */
describe('remote command map', () => {
  const implemented = handledCommands();

  it('finds the handlers it is meant to be checking', () => {
    // A regex that silently matched nothing would make both tests below pass.
    expect(implemented.size).toBeGreaterThan(20);
    expect(implemented.has('/mirror')).toBe(true);
  });

  it('leads the menu with the everyday commands, so a new one lands after them', () => {
    const names = TELEGRAM_OWNER_COMMANDS.map((entry) => entry.command as string);
    expect(names.slice(0, 9)).toEqual([
      'help',
      'status',
      'chats',
      'chat',
      'new',
      'model',
      'stop',
      'queue',
      'view',
    ]);
  });

  it('documents every implemented command in /help', () => {
    const documented = new Set([...HELP_TEXT.matchAll(/(?<![\w/])(\/[a-z]+)/gu)].map((m) => m[1]!));
    expect([...implemented].filter((command) => !documented.has(command))).toEqual([]);
  });

  it('lists every Telegram menu command in /help and keeps accepted aliases explicit', () => {
    const documented = new Set([...HELP_TEXT.matchAll(/(?<![\w/])(\/[a-z]+)/gu)].map((m) => m[1]!));
    const menu = new Set(TELEGRAM_OWNER_COMMANDS.map((entry) => `/${entry.command}`));
    expect([...menu].filter((command) => !documented.has(command))).toEqual([]);
    expect([...UNDOCUMENTED_ALIASES]).toEqual(
      expect.arrayContaining([
        '/commands',
        '/list',
        '/select',
        '/models',
        '/start',
        '/owner',
        '/menu',
      ]),
    );
  });

  it('describes the queue and contact verbs accurately', () => {
    expect(HELP_TEXT).toContain('Plain text reaches the running turn at its next step');
    expect(HELP_TEXT).toContain('Tap Send now on the receipt');
    expect(HELP_TEXT).toContain('/contact approve|reject|bind|link|disable|unbind');
  });

  it("offers every implemented command in Telegram's native menu", () => {
    const menu = new Set(TELEGRAM_OWNER_COMMANDS.map((entry) => `/${entry.command}`));
    expect([...implemented].filter((command) => !menu.has(command))).toEqual([]);
    // And nothing in the menu that no handler answers.
    expect([...menu].filter((command) => !implemented.has(command))).toEqual([]);
  });
});
