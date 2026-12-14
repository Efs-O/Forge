/**
 * One wording for "no remote chat can receive this file" (F-13/F-14 batch,
 * Lane D). Five tools used to write the sentence themselves, and three of them
 * named no path — so the model had nothing to give the user. These two tests
 * keep the wording in one place and make it name the file.
 */
import { readFileSync, readdirSync } from 'fs';
import { sep } from 'path';
import { fileURLToPath } from 'url';
import { describe, expect, it } from 'vitest';
import { noRemoteChatDeliveryText } from '../../src/tools/noRemoteChatText';

const LITERAL = 'No remote chat is watching this turn';

describe('the shared no-remote-chat wording (F-13, F-14)', () => {
  it('names what was not delivered, the path it is on, and what to do instead', () => {
    const text = noRemoteChatDeliveryText('report.md', '/work/report.md');
    expect(text).toBe(
      'No remote chat is watching this turn, so report.md was not queued to a phone. ' +
        'It is still on disk at /work/report.md — give the user that path instead of sending it.',
    );
    const withDetail = noRemoteChatDeliveryText('the PNG', 'generated-images/card.png', {
      detail: 'view_image shows it to you.',
    });
    expect(withDetail).toBe(
      'No remote chat is watching this turn, so the PNG was not queued to a phone. ' +
        'It is still on disk at generated-images/card.png — give the user that path instead of ' +
        'sending it. view_image shows it to you.',
    );
  });

  it('says "were" for a plural subject, so "3 thumbnails was" never ships', () => {
    expect(
      noRemoteChatDeliveryText('3 thumbnails', '.forge/image-search/0', { plural: true }),
    ).toBe(
      'No remote chat is watching this turn, so 3 thumbnails were not queued to a phone. ' +
        'It is still on disk at .forge/image-search/0 — give the user that path instead of ' +
        'sending it.',
    );
  });

  it('lives in exactly one source file, so the five tools cannot drift apart again', () => {
    const srcDir = fileURLToPath(new URL('../../src', import.meta.url));
    const hits = readdirSync(srcDir, { recursive: true, encoding: 'utf8' })
      .filter((entry): entry is string => typeof entry === 'string' && entry.endsWith('.ts'))
      .filter((entry) => readFileSync(srcDir + sep + entry, 'utf8').includes(LITERAL))
      .map((entry) => entry.split(sep).join('/'));
    expect(hits).toEqual(['tools/noRemoteChatText.ts']);
  });
});
