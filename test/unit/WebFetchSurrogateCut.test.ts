import { describe, expect, it } from 'vitest';
import { makeWebFetchTool } from '../../src/tools/fetchTool';

/**
 * Bug A (2026-12-16): `web_fetch` cut its text by UTF-16 unit. When the cut
 * fell between the two halves of an emoji, the tool result ended in a lone
 * high surrogate; `JSON.stringify` wrote it as `\ud83d`, Strata answered
 * HTTP 400 on every retry, and the chat could not resume. Every cut now goes
 * by code point (or snaps off a surrogate boundary), so no output can carry a
 * lone half into the history.
 */

/** True when `text` holds any surrogate without its partner. */
function hasLoneSurrogate(text: string): boolean {
  return /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(^|[^\uD800-\uDBFF])[\uDC00-\uDFFF]/u.test(text);
}

function offline(body: string, statusText = 'OK', status = 200) {
  return makeWebFetchTool({
    lookup: async () => [{ address: '93.184.216.34', family: 4 }],
    fetch: async () =>
      new Response(body, { status, statusText, headers: { 'content-type': 'text/plain' } }),
  });
}

describe('web_fetch cuts by code point', () => {
  it('leaves no lone surrogate when the plain cut lands inside an emoji', async () => {
    // 50 a's, one emoji, 50 b's: max_chars 51 splits the pair in units;
    // in code points the emoji is character 51 and stays whole.
    const body = `${'a'.repeat(50)}🖼${'b'.repeat(50)}`;
    const out = (await offline(body).handler({
      url: 'https://example.com/page',
      max_chars: 51,
    })) as string;

    expect(hasLoneSurrogate(out)).toBe(false);
    expect(out).toContain('🖼');
    // The notice counts the same unit it cuts by: characters, not code units.
    expect(out).toContain('[showing 51 of 101 characters');
  });

  it('leaves no lone surrogate when a find window ends inside an emoji', async () => {
    // Units: the pair sits at 36-37; matchCentre 33 with max_chars 7 puts the
    // window at [30,37), which ended on the lone high half. The end snaps
    // back to 36 and the window is the phrase itself.
    const body = `${'a'.repeat(30)}needle🖼${'b'.repeat(30)}`;
    const out = (await offline(body).handler({
      url: 'https://example.com/page',
      find: 'needle',
      max_chars: 7,
    })) as string;

    expect(hasLoneSurrogate(out)).toBe(false);
    expect(out).toContain('needle');
    expect(out).toContain('Match offset');
  });

  it('leaves no lone surrogate when a find window starts inside an emoji', async () => {
    // Units: the pair sits at 30-31; matchCentre 35 with max_chars 8 puts the
    // window at [31,39), which started on the lone low half. The start snaps
    // forward to 30 and the emoji stays whole.
    const body = `${'a'.repeat(30)}🖼needle${'b'.repeat(30)}`;
    const out = (await offline(body).handler({
      url: 'https://example.com/page',
      find: 'needle',
      max_chars: 8,
    })) as string;

    expect(hasLoneSurrogate(out)).toBe(false);
    expect(out).toContain('🖼needle');
  });

  it('leaves no lone surrogate in the HTTP-error status note', async () => {
    // The 64-unit cap used to be able to end inside an emoji in unfenced text.
    // A real Response cannot carry one: undici converts statusText to a
    // ByteString (latin-1), so the surrogate is defined onto the response —
    // statusTextNote sees whatever string it is handed.
    const response = new Response('body', { status: 500 });
    Object.defineProperty(response, 'statusText', {
      value: `${'x'.repeat(63)}🖼 and more server words`,
      configurable: true,
    });
    const tool = makeWebFetchTool({
      lookup: async () => [{ address: '93.184.216.34', family: 4 }],
      fetch: async () => response,
    });
    const message = await tool.handler({ url: 'https://example.com/page' }).then(
      () => '',
      (error: unknown) => (error as Error).message,
    );

    expect(hasLoneSurrogate(message)).toBe(false);
    expect(message).toContain('🖼');
    expect(message).not.toContain('and more server words');
  });
});
