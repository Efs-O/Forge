/**
 * What `GET <starter>/models` hands back (`src/llm/RemoteStarterHttp.ts`), pinned
 * because the two views of one answer carry two different promises:
 *
 * - `models` is the filtered projection the ADDITIVE callers have always had
 *   (Connect, the keeping-up notice, the check's diagnostics), where a row that
 *   could not be read costs them one model they did not add — and nothing more.
 * - `rawModels` is the answer exactly as it arrived, junk included. It is the only
 *   view a caller that REMOVES entries may judge, because a row dropped on the way
 *   out is invisible there, and "the desktop did not mention it" is a deletion.
 *
 * No real connection: the injected `fetch` answers with the exact JSON body.
 */
import { describe, it, expect } from 'vitest';
import { listStarterModels } from '../../src/llm/RemoteStarterHttp';

const STARTER = 'http://100.64.0.10:8798';

/** A `fetch` that answers `/models` with exactly this body. */
function fetchAnswering(body: unknown): typeof fetch {
  return (async () =>
    ({
      ok: true,
      status: 200,
      text: async () => JSON.stringify(body),
    }) as unknown as Response) as unknown as typeof fetch;
}

describe('listStarterModels', () => {
  it('hands back the answer untouched in rawModels, junk and all', async () => {
    const raw = [
      { name: 'strata-iq3s', remote: true, context: 131072 },
      null,
      'hy3',
      42,
      { name: 'hy3', remote: true },
    ];
    const listed = await listStarterModels(
      fetchAnswering({ shared_port: 8798, models: raw }),
      STARTER,
      10_000,
      undefined,
    );
    // The strict judge's view: every element, in the order the desktop sent them.
    expect(listed.rawModels).toHaveLength(5);
    expect(listed.rawModels).toEqual(raw);
    expect(listed.rawModels[1]).toBeNull();
    // The additive callers' view, unchanged: non-objects dropped, nothing else.
    expect(listed.models).toEqual([
      { name: 'strata-iq3s', remote: true, context: 131072 },
      { name: 'hy3', remote: true },
    ]);
    expect(listed.sharedPort).toBe(8798);
  });

  it('an answer of only junk still reports it: rawModels keeps the count', async () => {
    const listed = await listStarterModels(
      fetchAnswering({ shared_port: 8798, models: [null, null, 'x'] }),
      STARTER,
      10_000,
      undefined,
    );
    expect(listed.models).toEqual([]);
    expect(listed.rawModels).toHaveLength(3);
  });

  it('still refuses an answer with no models array, and reads a bad port as none', async () => {
    await expect(
      listStarterModels(fetchAnswering({ shared_port: 8798 }), STARTER, 10_000, undefined),
    ).rejects.toThrow(/without a "models" list/);
    const listed = await listStarterModels(
      fetchAnswering({ shared_port: 0, models: [] }),
      STARTER,
      10_000,
      undefined,
    );
    expect(listed.sharedPort).toBeNull();
    expect(listed.rawModels).toEqual([]);
  });
});
