import type { CheckContext, CheckResult } from './checkTypes';
import type { GithubIssueCheck, GithubReleaseCheck } from '../jobSchema';
import { z } from 'zod';
import { parseJsonValue } from '../../util/jsonInput';

/** GitHub release and issue checks use gated `ctx.fetch` and stable structured observations.
 * Release observations include tag, publish time, matching asset names/digests, and bounded body.
 */

/** Match an asset file name against a `*`-glob pattern (e.g. `*win-cuda-13.3-x64.zip`).
 *  `*` is the only wildcard: every other regex character, `?` included, is literal. */
export function assetMatches(name: string, pattern: string | undefined): boolean {
  if (!pattern) return true;
  const escaped = pattern.replace(/[.+^${}()|[\]\\?]/g, '\\$&').replace(/\*/g, '.*');
  return new RegExp(`^${escaped}$`).test(name);
}

/** A bounded body, so a huge release note cannot blow the run log or the prompt. */
const MAX_BODY_CHARS = 4000;

/** One release as GitHub's API sends it. Every field stays `unknown`: an error
 * body (`{message}`) or a rate-limit notice carries none of them, and each one
 * is still read through a `typeof` check rather than trusted. */
const releasePayloadSchema = z
  .object({
    tag_name: z.unknown().optional(),
    published_at: z.unknown().optional(),
    body: z.unknown().optional(),
    message: z.unknown().optional(),
    prerelease: z.unknown().optional(),
    draft: z.unknown().optional(),
    assets: z
      .array(
        z.object({ name: z.unknown().optional(), digest: z.unknown().optional() }).passthrough(),
      )
      .optional(),
  })
  .passthrough();

type ReleasePayload = z.infer<typeof releasePayloadSchema>;

/** The observation blob `githubReleaseCheck` writes, and re-reads next poll to
 *  decide whether anything changed. Only the two fields that decide are typed;
 *  the rest are carried through untouched. */
export const releaseObservationSchema = z
  .object({
    tag: z.string().optional(),
    assets: z.array(z.object({ name: z.string(), digest: z.string().optional() })).optional(),
  })
  .passthrough();

/**
 * Pick the release a check tracks from the API body. For `latest` the body is
 * a single release object. For `prerelease` the body is a list of the newest
 * releases; the newest prerelease is the first entry that is a prerelease and
 * not a draft. The list is short (`per_page=100`) and already newest-first.
 */
function pickRelease(body: string, channel: 'latest' | 'prerelease'): ReleasePayload {
  const parsed = parseJsonValue(body);
  if (channel === 'latest') {
    const checked = releasePayloadSchema.safeParse(parsed);
    if (!checked.success)
      throw new Error(`Forge: the ${channel} release body is not a release object`);
    return checked.data;
  }
  const list = z.array(releasePayloadSchema).safeParse(parsed);
  if (!list.success) {
    throw new Error('Forge: expected a list of releases for a prerelease check');
  }
  const release = list.data.find((r) => r.prerelease === true && r.draft !== true);
  if (!release) {
    throw new Error('Forge: no prerelease release found to track');
  }
  return release;
}

interface ObservedAsset {
  name: string;
  digest?: string | undefined;
}

/** Order-free identity of a set of assets: names and digests. */
function assetKey(assets: readonly ObservedAsset[]): string {
  return JSON.stringify(assets.map((a) => [a.name, a.digest ?? null]).sort());
}

/**
 * Watch a repo's latest release. The observation is a JSON blob of the tag,
 * publish time, matching assets, and a bounded body. It changes when the tag
 * differs (a new release), or when the matching assets do: llama.cpp tags a
 * release before CI uploads its builds, so a poll in between sees the tag
 * with no matching asset, and the upload must still count.
 */
export async function githubReleaseCheck(
  check: GithubReleaseCheck,
  lastObservation: string | null,
  ctx: CheckContext,
): Promise<CheckResult> {
  // `prerelease` targets the newest prerelease (the llama.cpp nightly `bNNNN`
  // builds); `/releases/latest` returns the newest NON-prerelease, which for
  // llama.cpp is a stub, so a prerelease job must not use it.
  // A check built directly (not through the schema) has no `channel` key; the
  // schema's default is `latest`, so treat a missing channel the same.
  const channel: 'latest' | 'prerelease' = check.channel ?? 'latest';
  const url =
    channel === 'prerelease'
      ? `https://api.github.com/repos/${check.repo}/releases?per_page=100`
      : `https://api.github.com/repos/${check.repo}/releases/latest`;
  const result = await ctx.fetch(url);

  const release = pickRelease(result.body, channel);
  if (typeof release.tag_name !== 'string') {
    throw new Error(
      `Forge: could not read the ${channel} release for ${check.repo}: ${
        typeof release.message === 'string' ? release.message : 'no tag_name in response'
      }`,
    );
  }
  const tag = release.tag_name;
  const assets = (release.assets ?? [])
    .map((a) => ({
      name: typeof a.name === 'string' ? a.name : '',
      digest: typeof a.digest === 'string' ? a.digest : undefined,
    }))
    .filter((a) => a.name.length > 0 && assetMatches(a.name, check.asset_pattern));

  const observation = JSON.stringify({
    tag,
    published_at: typeof release.published_at === 'string' ? release.published_at : null,
    assets,
    body: typeof release.body === 'string' ? release.body.slice(0, MAX_BODY_CHARS) : '',
  });

  const last = lastObservation
    ? releaseObservationSchema.parse(parseJsonValue(lastObservation))
    : null;
  // The first run only records a baseline; it never reports "changed" (B.2).
  const changed =
    last !== null && (tag !== last.tag || assetKey(assets) !== assetKey(last.assets ?? []));
  const assetNote =
    assets.length > 0 ? ` (${assets.length} matching asset${assets.length === 1 ? '' : 's'})` : '';
  return {
    observation,
    changed,
    summary: `latest release is ${tag}${assetNote}`,
  };
}

/** One issue as far as this check reads it: every field stays `unknown`, because
 *  an error body carries none of them and each is read through a `typeof` check. */
const issueSchema = z
  .object({
    state: z.unknown().optional(),
    updated_at: z.unknown().optional(),
    title: z.unknown().optional(),
    comments: z.unknown().optional(),
    message: z.unknown().optional(),
  })
  .passthrough();

/** One page of an issue's comments. The newest one is all this check reads. */
const commentListSchema = z.array(
  z
    .object({
      id: z.unknown().optional(),
      user: z.object({ login: z.unknown().optional() }).passthrough().optional(),
      body: z.unknown().optional(),
    })
    .passthrough(),
);

/**
 * Watch an issue. The observation is a JSON blob of the state, updated time,
 * comment count, and last comment. Any field moving is a change (a new comment
 * or a state change). A 304 means nothing changed since the last poll.
 */
export async function githubIssueCheck(
  check: GithubIssueCheck,
  lastObservation: string | null,
  ctx: CheckContext,
): Promise<CheckResult> {
  const url = `https://api.github.com/repos/${check.repo}/issues/${check.issue_number}`;
  const result = await ctx.fetch(url);

  const checkedIssue = issueSchema.safeParse(parseJsonValue(result.body));
  if (!checkedIssue.success)
    throw new Error(
      `Forge: could not read issue ${check.issue_number} in ${check.repo}: the response is not an issue object`,
    );
  const issue = checkedIssue.data;
  if (typeof issue.updated_at !== 'string') {
    throw new Error(
      `Forge: could not read issue ${check.issue_number} in ${check.repo}: ${
        typeof issue.message === 'string' ? issue.message : 'no updated_at in response'
      }`,
    );
  }
  const state = typeof issue.state === 'string' ? issue.state : 'unknown';
  const commentCount = typeof issue.comments === 'number' ? issue.comments : 0;
  // The issue payload changes for comments too, but retain the last-comment
  // fact requested by the job model so notifications can say what changed.
  // The per-issue comments endpoint ignores sort/direction and lists oldest
  // first, so the newest comment is the last one-item page.
  let lastComment: { id: number; author: string; excerpt: string } | null = null;
  const commentsResult =
    commentCount > 0 ? await ctx.fetch(`${url}/comments?per_page=1&page=${commentCount}`) : null;
  if (commentsResult) {
    const parsedComments = commentListSchema.safeParse(parseJsonValue(commentsResult.body));
    const firstComment = parsedComments.success ? parsedComments.data[0] : undefined;
    if (firstComment && typeof firstComment.id === 'number') {
      lastComment = {
        id: firstComment.id,
        author: typeof firstComment.user?.login === 'string' ? firstComment.user.login : 'unknown',
        excerpt: typeof firstComment.body === 'string' ? firstComment.body.slice(0, 200) : '',
      };
    }
  }
  const observation = JSON.stringify({
    state,
    updated_at: issue.updated_at,
    title: typeof issue.title === 'string' ? issue.title : '',
    comments: commentCount,
    last_comment: lastComment,
  });
  // The first run only records a baseline; it never reports "changed" (B.2).
  const changed = lastObservation !== null && observation !== lastObservation;
  return {
    observation,
    changed,
    summary: `issue #${check.issue_number} is ${state}, last updated ${issue.updated_at}`,
  };
}
