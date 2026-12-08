import { describe, expect, it, vi } from 'vitest';
import { assetMatches, githubIssueCheck, githubReleaseCheck } from '../../src/jobs/checks/github';
import { hfDiscussionCheck } from '../../src/jobs/checks/huggingface';
import { diskSpaceCheck } from '../../src/jobs/checks/diskSpace';
import type { CheckContext } from '../../src/jobs/checks/checkTypes';
import type { JobsFetchResult } from '../../src/jobs/jobsFetch';

// `diskSpaceCheck` reads free space through `fs/promises`, so one hoisted
// holder drives it: the test needs free space inside the narrow band whose
// one-decimal observation rounds up to the threshold.
const { freeBlocks } = vi.hoisted(() => ({ freeBlocks: { value: 0 } }));
vi.mock('fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('fs/promises')>();
  return {
    ...actual,
    statfs: async () => ({ bavail: freeBlocks.value, bsize: 1 }) as unknown as import('fs').Stats,
  };
});

/** A fake gated fetch that returns a fixed body. */
function fakeCtx(body: string, etag?: string): CheckContext {
  const result: JobsFetchResult = { body, etag: etag ?? null };
  return {
    fetch: async () => result,
    etagCache: new Map(),
    allowedHosts: ['api.github.com'],
  };
}

const RELEASE_BODY = JSON.stringify({
  tag_name: 'b10910',
  published_at: '2026-09-14T00:00:00Z',
  body: 'New CUDA 13.3 build with flash attention.',
  assets: [
    { name: 'llama-b10910-bin-win-cuda-13.3-x64.zip', digest: 'sha256:abc' },
    { name: 'llama-b10910-bin-macos-arm64.zip', digest: 'sha256:def' },
  ],
});

describe('assetMatches', () => {
  it('matches a glob with *', () => {
    expect(assetMatches('llama-b10910-bin-win-cuda-13.3-x64.zip', '*win-cuda-13.3-x64.zip')).toBe(
      true,
    );
    expect(assetMatches('llama-b10910-bin-macos-arm64.zip', '*win-cuda-13.3-x64.zip')).toBe(false);
  });
  /**
   * Only `*` is a wildcard in a `asset_pattern`. A `?` that reached the regex
   * unescaped made the character before it optional and itself a wildcard, so
   * `a?.zip` also matched `a.zip` and `.zip` — an asset the owner never named.
   */
  it('treats ? in the pattern as a literal file-name character', () => {
    expect(assetMatches('a?.zip', 'a?.zip')).toBe(true);
    expect(assetMatches('a.zip', 'a?.zip')).toBe(false);
    expect(assetMatches('.zip', 'a?.zip')).toBe(false);
  });
  it('an undefined pattern matches everything', () => {
    expect(assetMatches('anything.zip', undefined)).toBe(true);
  });
});

describe('githubReleaseCheck', () => {
  it('the first run records a baseline and reports no change', async () => {
    const result = await githubReleaseCheck(
      { kind: 'github_release', repo: 'ggml-org/llama.cpp', channel: 'latest' },
      null,
      fakeCtx(RELEASE_BODY),
    );
    expect(result.changed).toBe(false);
    const obs = JSON.parse(result.observation!) as { tag: string; assets: { name: string }[] };
    expect(obs.tag).toBe('b10910');
    // No asset pattern: both assets are recorded (gives summarize content).
    expect(obs.assets).toHaveLength(2);
  });

  it('a tag change is reported as changed', async () => {
    const oldObs = JSON.stringify({ tag: 'b10894', published_at: null, assets: [], body: '' });
    const result = await githubReleaseCheck(
      { kind: 'github_release', repo: 'ggml-org/llama.cpp', channel: 'latest' },
      oldObs,
      fakeCtx(RELEASE_BODY),
    );
    expect(result.changed).toBe(true);
    expect(result.observation).toContain('b10910');
  });

  it('same tag: assets uploaded after the tag are a change, the same assets are not (U07-07)', async () => {
    const check = {
      kind: 'github_release' as const,
      repo: 'ggml-org/llama.cpp',
      channel: 'latest' as const,
      asset_pattern: '*win-cuda*',
    };
    // Polled between the tag and CI's upload: the tag with no matching asset.
    const tagOnly = JSON.stringify({ tag: 'b10910', published_at: null, assets: [], body: '' });
    const uploaded = await githubReleaseCheck(check, tagOnly, fakeCtx(RELEASE_BODY));
    expect(uploaded.changed).toBe(true);

    const again = await githubReleaseCheck(check, uploaded.observation, fakeCtx(RELEASE_BODY));
    expect(again.changed).toBe(false);
  });

  it('an asset pattern filters the recorded assets', async () => {
    const result = await githubReleaseCheck(
      {
        kind: 'github_release',
        repo: 'ggml-org/llama.cpp',
        channel: 'latest',
        asset_pattern: '*win-cuda-13.3-x64.zip',
      },
      null,
      fakeCtx(RELEASE_BODY),
    );
    const obs = JSON.parse(result.observation!) as { assets: { name: string }[] };
    expect(obs.assets).toHaveLength(1);
    expect(obs.assets[0]!.name).toBe('llama-b10910-bin-win-cuda-13.3-x64.zip');
  });
});

describe('githubIssueCheck', () => {
  const ISSUE_BODY = JSON.stringify({
    state: 'open',
    updated_at: '2026-09-14T10:00:00Z',
    title: 'Win CUDA build',
    comments: 4,
  });

  it('the first run records a baseline and reports no change', async () => {
    const result = await githubIssueCheck(
      { kind: 'github_issue', repo: 'ggml-org/llama.cpp', issue_number: 1234 },
      null,
      fakeCtx(ISSUE_BODY),
    );
    expect(result.changed).toBe(false);
    const obs = JSON.parse(result.observation!) as { state: string; comments: number };
    expect(obs.state).toBe('open');
    expect(obs.comments).toBe(4);
  });

  it('records the last comment id, author, and bounded excerpt', async () => {
    const issue = fakeCtx(ISSUE_BODY);
    issue.fetch = async (url) =>
      url.includes('/comments?')
        ? {
            body: JSON.stringify([{ id: 9, user: { login: 'forge' }, body: 'x'.repeat(250) }]),
            etag: null,
          }
        : { body: ISSUE_BODY, etag: null };
    const result = await githubIssueCheck(
      { kind: 'github_issue', repo: 'ggml-org/llama.cpp', issue_number: 1234 },
      null,
      issue,
    );
    const observation = JSON.parse(result.observation!) as {
      last_comment: { id: number; author: string; excerpt: string };
    };
    expect(observation.last_comment).toMatchObject({ id: 9, author: 'forge' });
    expect(observation.last_comment.excerpt).toHaveLength(200);
  });

  it('asks for the newest comment as the last one-item page', async () => {
    // The per-issue endpoint ignores sort/direction and lists oldest first.
    const urls: string[] = [];
    const issue = fakeCtx(ISSUE_BODY);
    issue.fetch = async (url) => {
      urls.push(url);
      return url.includes('/comments?')
        ? {
            body: JSON.stringify([{ id: 12, user: { login: 'b' }, body: 'newest' }]),
            etag: null,
          }
        : { body: ISSUE_BODY, etag: null };
    };
    await githubIssueCheck(
      { kind: 'github_issue', repo: 'ggml-org/llama.cpp', issue_number: 1234 },
      null,
      issue,
    );
    expect(urls.find((u) => u.includes('/comments?'))).toMatch(/[?&]per_page=1&page=4$/);
  });

  it('an issue with no comments makes no comments request', async () => {
    const urls: string[] = [];
    const body = JSON.stringify({
      state: 'open',
      updated_at: '2026-09-14T10:00:00Z',
      title: 't',
      comments: 0,
    });
    const issue = fakeCtx(body);
    issue.fetch = async (url) => {
      urls.push(url);
      return { body, etag: null };
    };
    const result = await githubIssueCheck(
      { kind: 'github_issue', repo: 'ggml-org/llama.cpp', issue_number: 1 },
      null,
      issue,
    );
    expect(urls.some((u) => u.includes('/comments'))).toBe(false);
    expect((JSON.parse(result.observation!) as { last_comment: unknown }).last_comment).toBeNull();
  });

  it('a comment count change is reported as changed', async () => {
    const oldObs = JSON.stringify({
      state: 'open',
      updated_at: '2026-09-13T10:00:00Z',
      title: 'Win CUDA build',
      comments: 3,
    });
    const result = await githubIssueCheck(
      { kind: 'github_issue', repo: 'ggml-org/llama.cpp', issue_number: 1234 },
      oldObs,
      fakeCtx(ISSUE_BODY),
    );
    expect(result.changed).toBe(true);
  });
});

describe('hfDiscussionCheck', () => {
  const check = {
    kind: 'hf_discussion' as const,
    repo: 'Jackrong/Qwopus3.8-27B-Flash-V2-GGUF',
    repo_type: 'model' as const,
    discussion_number: 2,
  };
  const comment = (id: string, raw: string) => ({
    id,
    type: 'comment',
    createdAt: '2026-09-23T10:30:56.000Z',
    author: { name: 'octocat' },
    data: { latest: { raw } },
  });
  const thread = (status: string, events: object[]) =>
    JSON.stringify({ status, title: 't', events });

  it('fetches the model discussion API and records a baseline without a change', async () => {
    const urls: string[] = [];
    const ctx = fakeCtx(thread('open', [comment('a', 'hi')]));
    const r = await hfDiscussionCheck(check, null, {
      ...ctx,
      fetch: (u) => (urls.push(u), ctx.fetch(u)),
    });
    expect(urls).toEqual([
      'https://huggingface.co/api/models/Jackrong/Qwopus3.8-27B-Flash-V2-GGUF/discussions/2',
    ]);
    expect(r.changed).toBe(false);
    expect(JSON.parse(r.observation!)).toMatchObject({ status: 'open', events: 1 });
  });

  it('a new comment or a status change is a change; an edited comment is not', async () => {
    const base = (
      await hfDiscussionCheck(check, null, fakeCtx(thread('open', [comment('a', 'hi')])))
    ).observation;
    const edited = await hfDiscussionCheck(
      check,
      base,
      fakeCtx(thread('open', [comment('a', 'hi (edited)')])),
    );
    expect(edited.changed).toBe(false);
    const reply = await hfDiscussionCheck(
      check,
      base,
      fakeCtx(thread('open', [comment('a', 'hi'), comment('b', 'ok')])),
    );
    expect(reply.changed).toBe(true);
    expect(reply.summary).toContain('2 events');
    const closed = await hfDiscussionCheck(
      check,
      base,
      fakeCtx(thread('closed', [comment('a', 'hi')])),
    );
    expect(closed.changed).toBe(true);
  });

  it('an error payload throws with the API message', async () => {
    await expect(
      hfDiscussionCheck(check, null, fakeCtx(JSON.stringify({ error: 'Repository not found' }))),
    ).rejects.toThrow('Repository not found');
  });
});

describe('diskSpaceCheck', () => {
  const GB = 1024 * 1024 * 1024;
  const check = { kind: 'disk_space' as const, path: 'N:', min_free_gb: 5 };

  it('does not re-fire the warning while free space stays on one side', async () => {
    // 4.9512 GB is below a 5 GB limit, yet the observation it stores is "5.0",
    // and that stored string is what the next run reads to pick the old side.
    freeBlocks.value = Math.floor(4.9512 * GB);
    const first = await diskSpaceCheck(check, null, fakeCtx(''));
    expect(first.observation).toBe('5.0');
    expect(first.changed).toBe(false);

    const second = await diskSpaceCheck(check, first.observation, fakeCtx(''));
    expect(second.changed).toBe(false);

    const third = await diskSpaceCheck(check, second.observation, fakeCtx(''));
    expect(third.changed).toBe(false);
  });

  it('reports the crossing once when space really does drop below the limit', async () => {
    freeBlocks.value = Math.floor(6.2 * GB);
    const above = await diskSpaceCheck(check, null, fakeCtx(''));
    expect(above.changed).toBe(false);

    freeBlocks.value = Math.floor(4.1 * GB);
    const below = await diskSpaceCheck(check, above.observation, fakeCtx(''));
    expect(below.changed).toBe(true);
    expect(below.summary).toContain('below 5 GB');

    const stillBelow = await diskSpaceCheck(check, below.observation, fakeCtx(''));
    expect(stillBelow.changed).toBe(false);
  });
});
